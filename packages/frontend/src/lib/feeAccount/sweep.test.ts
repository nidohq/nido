import { describe, expect, it } from "vitest";
import { Address, Keypair, StrKey, scValToNative, xdr } from "@stellar/stellar-sdk";
import { feeAccount } from "@nidohq/passkey-sdk";
import { feeAccountLedgerOf, type FeeAccountLedger, type FeeChain, type SweepReads } from "./chain";
import { FEE_BUDGET_CONTRACT } from "./config";
import { NATIVE_SAC_ID } from "../network";
import { invokeContractOf } from "../testXdr";
import {
  SWEEP_FEE_BUFFER,
  SweepChanged,
  SweepFeeTooHigh,
  SweepKeyUnavailable,
  minimumBalance,
  planSweep,
  readSweepPlan,
  sweepFeeAccount,
  sweepKeeps,
} from "./sweep";
import type { FeeAccountView } from "./enroll";
import { sweepConfirmText, sweepDisabledText, sweepShown } from "./text";

const XLM = 10_000_000n;
const BASE_RESERVE = 5_000_000n;
const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 7));
const PASSKEY = "ab".repeat(32);
const PRF = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const F = feeAccount.deriveFeeKeypair(PRF).publicKey();

function ledger(balance: bigint, over: Partial<FeeAccountLedger> = {}): FeeAccountLedger {
  return { balance, baseReserve: BASE_RESERVE, subentries: 0, sponsoring: 0, sponsored: 0, sellingLiabilities: 0n, ...over };
}

function memStore() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

function entry(over: Partial<feeAccount.BudgetStatus> & { expires?: number } = {}): feeAccount.BudgetStatus {
  return {
    config: {
      treasury: ACCOUNT,
      token: NATIVE_SAC_ID,
      fee: F,
      executor: F,
      cap: 50n * XLM,
      low: 2n * XLM,
      target: 7n * XLM,
      expires: over.expires ?? 50_000,
    },
    spent: over.spent ?? 0n,
    closed: over.closed ?? false,
  };
}

describe("minimumBalance", () => {
  it("is two base reserves for an account with nothing else", () => {
    expect(minimumBalance(ledger(0n))).toBe(1n * XLM);
  });

  it("adds a reserve per subentry and sponsored entry, less those sponsored for it, and selling liabilities", () => {
    expect(minimumBalance(ledger(0n, { subentries: 3, sponsoring: 2, sponsored: 1, sellingLiabilities: 123n }))).toBe(
      BASE_RESERVE * 6n + 123n,
    );
  });

  it("follows the base reserve the ledger reports", () => {
    expect(minimumBalance(ledger(0n, { baseReserve: 1_000_000n, subentries: 1 }))).toBe(3_000_000n);
  });
});

describe("sweepKeeps", () => {
  it("keeps the refill target, which already holds the minimum, while the budget is live", () => {
    expect(sweepKeeps(1n * XLM, { state: "live", target: 7n * XLM })).toBe(71_000_000n);
  });

  it("keeps the minimum instead where it is more than a live budget's refill target", () => {
    expect(sweepKeeps(9n * XLM, { state: "live", target: 7n * XLM })).toBe(91_000_000n);
    expect(sweepKeeps(7n * XLM, { state: "live", target: 7n * XLM })).toBe(71_000_000n);
  });

  it.each(["closed", "expired", "cap-spent"] as const)("keeps only the minimum and the buffer once the budget is %s", (state) => {
    expect(sweepKeeps(1n * XLM, { state, target: 7n * XLM })).toBe(1n * XLM + SWEEP_FEE_BUFFER);
  });

  it("keeps only the minimum and the buffer before a budget is enrolled", () => {
    expect(sweepKeeps(1n * XLM, null)).toBe(1n * XLM + SWEEP_FEE_BUFFER);
  });

  it("leaves room for the next refill and a few more fees", () => {
    expect(SWEEP_FEE_BUFFER).toBe(1_000_000n);
  });
});

describe("planSweep", () => {
  const live = { state: "live" as const, target: 7n * XLM };

  it("moves everything above what F keeps, and says what stays", () => {
    const plan = planSweep(ledger(20n * XLM), live);
    expect(plan).toEqual({
      balance: 20n * XLM,
      minimum: 1n * XLM,
      refill: 6n * XLM,
      buffer: 1_000_000n,
      amount: 129_000_000n,
      stays: 71_000_000n,
    });
    expect(plan.amount + plan.stays).toBe(plan.balance);
  });

  it("moves everything above the minimum and buffer once the budget has ended", () => {
    const plan = planSweep(ledger(5n * XLM), { state: "closed", target: 7n * XLM });
    expect(plan.refill).toBe(0n);
    expect(plan.amount).toBe(4n * XLM - SWEEP_FEE_BUFFER);
  });

  it("moves nothing from a live F at or below its refill target and buffer", () => {
    expect(planSweep(ledger(7n * XLM), live).amount).toBe(0n);
    expect(planSweep(ledger(71_000_000n), live).amount).toBe(0n);
    expect(planSweep(ledger(71_000_001n), live).amount).toBe(1n);
  });

  it("keeps the minimum, with no refill part, where it is more than a live budget's target", () => {
    const plan = planSweep(ledger(20n * XLM, { subentries: 14 }), live);
    expect(plan.minimum).toBe(8n * XLM);
    expect(plan.refill).toBe(0n);
    expect(plan.stays).toBe(81_000_000n);
  });

  it("moves nothing, and keeps all of it, when F holds less than it keeps", () => {
    const plan = planSweep(ledger(XLM / 2n), null);
    expect(plan.amount).toBe(0n);
    expect(plan.stays).toBe(XLM / 2n);
  });

  it("keeps more for each subentry F has", () => {
    expect(planSweep(ledger(5n * XLM, { subentries: 2 }), null).amount).toBe(5n * XLM - 2n * XLM - SWEEP_FEE_BUFFER);
  });
});

describe("the sweep's copy and button", () => {
  it("turns the button off, with a reason, when nothing is sweepable", () => {
    expect(sweepDisabledText(planSweep(ledger(5n * XLM), { state: "live", target: 7n * XLM }))).toBe(
      "Nothing to move: your fee account holds only what it needs to keep paying fees.",
    );
    expect(sweepDisabledText(planSweep(ledger(20n * XLM), { state: "live", target: 7n * XLM }))).toBeNull();
  });

  it("says what moves and what stays, naming the refill target while the budget is live", () => {
    expect(sweepConfirmText(planSweep(ledger(20n * XLM), { state: "live", target: 7n * XLM }))).toEqual({
      moves: "12.9 XLM moves from your fee account to your Nido.",
      stays:
        "7.1 XLM stays in your fee account: 7 XLM it would top itself back up to from your Nido " +
        "while its budget is live, which includes the 1 XLM the network requires it to hold, " +
        "and 0.1 XLM to pay its next network fees, this one included.",
    });
  });

  it("leaves the refill target out once the budget has ended", () => {
    expect(sweepConfirmText(planSweep(ledger(5n * XLM), { state: "expired", target: 7n * XLM })).stays).toBe(
      "1.1 XLM stays in your fee account: 1 XLM the network requires it to hold " +
        "and 0.1 XLM to pay its next network fees, this one included.",
    );
  });

  it("is offered once F exists, and not while a recovery's move is pending", () => {
    const record = feeAccount.feeAccountRecord(F, "prf-v1", 0);
    const view: FeeAccountView = { record, balance: 5n * XLM, entry: null, ledger: 1000, toMove: 0 };
    expect(sweepShown(view)).toBe(true);
    expect(sweepShown({ ...view, balance: null })).toBe(false);
    expect(sweepShown({ ...view, record: null })).toBe(false);
    expect(sweepShown({ ...view, toMove: 1 })).toBe(false);
  });
});

describe("feeAccountLedgerOf", () => {
  const base = {
    accountId: Keypair.fromPublicKey(F).xdrPublicKey(),
    balance: 9n * XLM,
    seqNum: 1n,
    numSubEntries: 2,
    inflationDest: null,
    flags: 0,
    homeDomain: "",
    thresholds: Uint8Array.from([1, 0, 0, 0]),
    signers: [],
  };

  it("reads balance and subentries from an entry with no extension", () => {
    const e = new xdr.AccountEntry({ ...base, ext: xdr.AccountEntryExt.v0() });
    expect(feeAccountLedgerOf(e, BASE_RESERVE)).toEqual(ledger(9n * XLM, { subentries: 2 }));
  });

  it("reads selling liabilities and sponsorships from its extensions", () => {
    const v2 = new xdr.AccountEntryExtensionV2({
      numSponsored: 1,
      numSponsoring: 3,
      signerSponsoringIDs: [],
      ext: xdr.AccountEntryExtensionV2Ext.v0(),
    });
    const v1 = new xdr.AccountEntryExtensionV1({
      liabilities: new xdr.Liabilities({ buying: 5n, selling: 42n }),
      ext: xdr.AccountEntryExtensionV1Ext.v2(v2),
    });
    const e = new xdr.AccountEntry({ ...base, ext: xdr.AccountEntryExt.v1(v1) });
    expect(feeAccountLedgerOf(e, BASE_RESERVE)).toEqual(
      ledger(9n * XLM, { subentries: 2, sponsoring: 3, sponsored: 1, sellingLiabilities: 42n }),
    );
  });

  it("reads selling liabilities from an entry with no sponsorships", () => {
    const v1 = new xdr.AccountEntryExtensionV1({
      liabilities: new xdr.Liabilities({ buying: 0n, selling: 7n }),
      ext: xdr.AccountEntryExtensionV1Ext.v0(),
    });
    const e = new xdr.AccountEntry({ ...base, ext: xdr.AccountEntryExt.v1(v1) });
    expect(feeAccountLedgerOf(e, BASE_RESERVE)).toEqual(ledger(9n * XLM, { subentries: 2, sellingLiabilities: 7n }));
  });
});

/** F's ledger state, the account's entries and F's own transfers. */
function fakeChain(opts: { balance: bigint; entries?: feeAccount.BudgetStatus[] }) {
  const state = {
    balance: opts.balance,
    entries: [...(opts.entries ?? [])],
    transfers: [] as { signer: string; from: string; to: string; amount: bigint }[],
    /** The final fee F's transfer would pay. */
    fee: 120_000n,
  };
  const chain = {
    latestLedger: async () => 1000,
    entries: async () => state.entries.map((s) => ({ ...s })),
    feeAccountLedger: async (a: string) => (a === F ? ledger(state.balance) : null),
    invokeAs: async (kp: Keypair, operation: xdr.Operation, checkFee?: (fee: bigint) => void) => {
      checkFee?.(state.fee);
      const invoke = invokeContractOf(operation);
      expect(Address.fromScAddress(invoke.contractAddress).toString()).toBe(NATIVE_SAC_ID);
      expect(invoke.functionName.toString()).toBe("transfer");
      const [from, to, amount] = invoke.args.map((a) => scValToNative(a)) as [string, string, bigint];
      state.transfers.push({ signer: kp.publicKey(), from, to, amount });
      return "hash";
    },
  } as unknown as FeeChain & SweepReads;
  return Object.assign(state, { chain });
}

describe("readSweepPlan", () => {
  it("plans from F's live ledger state and the enrolled entry's state", async () => {
    const t = fakeChain({ balance: 20n * XLM, entries: [entry()] });
    expect((await readSweepPlan(ACCOUNT, F, 0, t.chain))?.refill).toBe(6n * XLM);
    t.entries[0] = entry({ closed: true });
    expect((await readSweepPlan(ACCOUNT, F, 0, t.chain))?.refill).toBe(0n);
  });

  it("is null before F exists", async () => {
    const t = fakeChain({ balance: 0n });
    expect(await readSweepPlan(ACCOUNT, Keypair.random().publicKey(), null, t.chain)).toBeNull();
  });
});

describe("sweepFeeAccount", () => {
  const enrolled = () => {
    const store = memStore();
    feeAccount.saveFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, feeAccount.feeAccountRecord(F, "prf-v1", 0), store);
    return store;
  };

  it("has F sign and send the confirmed amount to the account, with F's key from the passkey", async () => {
    const t = fakeChain({ balance: 20n * XLM, entries: [entry()] });
    const amount = planSweep(ledger(20n * XLM), { state: "live", target: 7n * XLM }).amount;
    let prompts = 0;
    const hash = await sweepFeeAccount(ACCOUNT, PASSKEY, amount, {
      chain: t.chain,
      readPrf: async () => (prompts++, PRF),
      store: enrolled(),
    });
    expect(hash).toBe("hash");
    expect(prompts).toBe(1);
    expect(t.transfers).toEqual([{ signer: F, from: F, to: ACCOUNT, amount }]);
  });

  it("sends nothing when F's balance no longer allows the confirmed amount", async () => {
    const t = fakeChain({ balance: 20n * XLM, entries: [entry()] });
    const amount = planSweep(ledger(20n * XLM), { state: "live", target: 7n * XLM }).amount;
    await expect(
      sweepFeeAccount(ACCOUNT, PASSKEY, amount, {
        chain: t.chain,
        readPrf: async () => {
          t.balance = 19n * XLM;
          return PRF;
        },
        store: enrolled(),
      }),
    ).rejects.toBeInstanceOf(SweepChanged);
    expect(t.transfers).toEqual([]);
  });

  it("sends nothing when the transfer's fee is more than the buffer F keeps for fees", async () => {
    const t = fakeChain({ balance: 20n * XLM, entries: [entry()] });
    const amount = planSweep(ledger(20n * XLM), { state: "live", target: 7n * XLM }).amount;
    const sweep = () => sweepFeeAccount(ACCOUNT, PASSKEY, amount, { chain: t.chain, readPrf: async () => PRF, store: enrolled() });
    t.fee = SWEEP_FEE_BUFFER + 1n;
    await expect(sweep()).rejects.toBeInstanceOf(SweepFeeTooHigh);
    await expect(sweep()).rejects.toThrow(/0\.1000001 XLM network fee, more than the 0\.1 XLM/);
    expect(t.transfers).toEqual([]);
    t.fee = SWEEP_FEE_BUFFER;
    await sweep();
    expect(t.transfers).toHaveLength(1);
  });

  it("sends nothing when the passkey gives no key for F", async () => {
    const t = fakeChain({ balance: 20n * XLM, entries: [entry()] });
    await expect(
      sweepFeeAccount(ACCOUNT, PASSKEY, 1n * XLM, { chain: t.chain, readPrf: async () => null, store: enrolled() }),
    ).rejects.toBeInstanceOf(SweepKeyUnavailable);
    await expect(
      sweepFeeAccount(ACCOUNT, PASSKEY, 1n * XLM, {
        chain: t.chain,
        readPrf: async () => Uint8Array.from({ length: 32 }, () => 9),
        store: enrolled(),
      }),
    ).rejects.toBeInstanceOf(SweepKeyUnavailable);
    expect(t.transfers).toEqual([]);
  });

  it("asks for nothing and sends nothing when there is nothing to move or no fee account here", async () => {
    const t = fakeChain({ balance: 20n * XLM, entries: [entry()] });
    let prompts = 0;
    const readPrf = async () => (prompts++, PRF);
    await expect(sweepFeeAccount(ACCOUNT, PASSKEY, 0n, { chain: t.chain, readPrf, store: enrolled() })).rejects.toThrow(
      /nothing to move/,
    );
    await expect(sweepFeeAccount(ACCOUNT, PASSKEY, 1n, { chain: t.chain, readPrf, store: memStore() })).rejects.toThrow(
      /not turned on here/,
    );
    expect(prompts).toBe(0);
    expect(t.transfers).toEqual([]);
  });
});
