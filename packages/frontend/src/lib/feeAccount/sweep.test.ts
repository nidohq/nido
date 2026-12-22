import { describe, expect, it } from "vitest";
import { Address, Keypair, StrKey, scValToNative, xdr } from "@stellar/stellar-sdk";
import { feeAccount } from "@nidohq/passkey-sdk";
import type { FeeChain } from "./chain";
import { FEE_BUDGET_CONTRACT } from "./config";
import { NATIVE_SAC_ID } from "../network";
import { invokeContractOf } from "../testXdr";
import {
  SWEEP_FEE_BUFFER,
  SweepChanged,
  SweepFeeTooHigh,
  SweepKeyUnavailable,
  planSweep,
  readSweepPlan,
  sweepFeeAccount,
  sweepKeeps,
} from "./sweep";
import type { FeeAccountView } from "./enroll";
import { sweepConfirmText, sweepDisabledText, sweepShown } from "./text";

const XLM = 10_000_000n;
const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 7));
const PASSKEY = "ab".repeat(32);
const PRF = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const F = feeAccount.deriveFeeKeypair(PRF).publicKey();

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

describe("sweepKeeps", () => {
  it("keeps the refill target, which already holds the minimum, while the budget is live", () => {
    expect(sweepKeeps({ state: "live", target: 7n * XLM })).toBe(71_000_000n);
  });

  it("keeps the reserve instead where it is more than a live budget's refill target", () => {
    expect(sweepKeeps({ state: "live", target: XLM / 2n })).toBe(11_000_000n);
    expect(sweepKeeps({ state: "live", target: 1n * XLM })).toBe(11_000_000n);
  });

  it.each(["closed", "expired", "cap-spent"] as const)("keeps only the reserve and the buffer once the budget is %s", (state) => {
    expect(sweepKeeps({ state, target: 7n * XLM })).toBe(1n * XLM + SWEEP_FEE_BUFFER);
  });

  it("keeps only the reserve and the buffer before a budget is enrolled", () => {
    expect(sweepKeeps(null)).toBe(1n * XLM + SWEEP_FEE_BUFFER);
  });

  it("leaves room for the next refill and a few more fees", () => {
    expect(SWEEP_FEE_BUFFER).toBe(1_000_000n);
  });
});

describe("planSweep", () => {
  const live = { state: "live" as const, target: 7n * XLM };

  it("moves everything above what F keeps, and says what stays", () => {
    const plan = planSweep(20n * XLM, live);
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
    const plan = planSweep(5n * XLM, { state: "closed", target: 7n * XLM });
    expect(plan.refill).toBe(0n);
    expect(plan.amount).toBe(4n * XLM - SWEEP_FEE_BUFFER);
  });

  it("moves nothing from a live F at or below its refill target and buffer", () => {
    expect(planSweep(7n * XLM, live).amount).toBe(0n);
    expect(planSweep(71_000_000n, live).amount).toBe(0n);
    expect(planSweep(71_000_001n, live).amount).toBe(1n);
  });

  it("keeps the reserve, with no refill part, where it is more than a live budget's target", () => {
    const plan = planSweep(20n * XLM, { state: "live", target: XLM / 2n });
    expect(plan.minimum).toBe(1n * XLM);
    expect(plan.refill).toBe(0n);
    expect(plan.stays).toBe(11_000_000n);
  });

  it("moves nothing, and keeps all of it, when F holds less than it keeps", () => {
    const plan = planSweep(XLM / 2n, null);
    expect(plan.amount).toBe(0n);
    expect(plan.stays).toBe(XLM / 2n);
  });
});

describe("the sweep's copy and button", () => {
  it("turns the button off, with a reason, when nothing is sweepable", () => {
    expect(sweepDisabledText(planSweep(5n * XLM, { state: "live", target: 7n * XLM }))).toBe(
      "Nothing to move: your fee account holds only what it needs to keep paying fees.",
    );
    expect(sweepDisabledText(planSweep(20n * XLM, { state: "live", target: 7n * XLM }))).toBeNull();
  });

  it("says what moves and what stays, naming the refill target while the budget is live", () => {
    expect(sweepConfirmText(planSweep(20n * XLM, { state: "live", target: 7n * XLM }))).toEqual({
      moves: "12.9 XLM moves from your fee account to your Nido.",
      stays:
        "7.1 XLM stays in your fee account: 7 XLM it would top itself back up to from your Nido " +
        "while its budget is live, which includes the 1 XLM the network requires it to hold, " +
        "and 0.1 XLM to pay its next network fees, this one included.",
    });
  });

  it("leaves the refill target out once the budget has ended", () => {
    expect(sweepConfirmText(planSweep(5n * XLM, { state: "expired", target: 7n * XLM })).stays).toBe(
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

/** F's balance, the account's entries and F's own transfers. */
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
    balance: async (a: string) => (a === F ? state.balance : null),
    invokeAs: async (kp: Keypair, operation: xdr.Operation, checkFee?: (fee: bigint) => void) => {
      checkFee?.(state.fee);
      const invoke = invokeContractOf(operation);
      expect(Address.fromScAddress(invoke.contractAddress).toString()).toBe(NATIVE_SAC_ID);
      expect(invoke.functionName.toString()).toBe("transfer");
      const [from, to, amount] = invoke.args.map((a) => scValToNative(a)) as [string, string, bigint];
      state.transfers.push({ signer: kp.publicKey(), from, to, amount });
      // F pays what it sends and the transfer's fee, as on chain.
      if (from === F) state.balance -= amount + state.fee;
      return "hash";
    },
  } as unknown as FeeChain;
  return Object.assign(state, { chain });
}

describe("readSweepPlan", () => {
  it("plans from F's balance and the enrolled entry's state", async () => {
    const t = fakeChain({ balance: 20n * XLM, entries: [entry()] });
    expect((await readSweepPlan(ACCOUNT, F, 0, t.chain))?.refill).toBe(6n * XLM);
    t.entries[0] = entry({ closed: true });
    expect((await readSweepPlan(ACCOUNT, F, 0, t.chain))?.refill).toBe(0n);
  });

  it.each([
    ["closed", entry({ closed: true })],
    ["expired", entry({ expires: 999 })],
    ["cap-spent", entry({ spent: 46n * XLM })],
  ] as const)("keeps only the reserve and the buffer of a %s entry read from the chain", async (_state, status) => {
    const t = fakeChain({ balance: 20n * XLM, entries: [status] });
    const plan = await readSweepPlan(ACCOUNT, F, 0, t.chain);
    expect(plan).toMatchObject({ amount: 189_000_000n, stays: 11_000_000n, refill: 0n });
    expect(sweepConfirmText(plan!)).toEqual({
      moves: "18.9 XLM moves from your fee account to your Nido.",
      stays:
        "1.1 XLM stays in your fee account: 1 XLM the network requires it to hold " +
        "and 0.1 XLM to pay its next network fees, this one included.",
    });
  });

  it("keeps a live entry's 7 XLM refill target and the buffer, and moves only what is above them", async () => {
    const t = fakeChain({ balance: 20n * XLM, entries: [entry()] });
    const plan = await readSweepPlan(ACCOUNT, F, 0, t.chain);
    expect(plan).toMatchObject({ amount: 129_000_000n, stays: 71_000_000n });
    expect(sweepConfirmText(plan!).stays).toMatch(/^7\.1 XLM stays in your fee account: 7 XLM it would top itself back up to/);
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
    const amount = planSweep(20n * XLM, { state: "live", target: 7n * XLM }).amount;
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

  it("leaves nothing more to move once the confirmed amount has landed", async () => {
    const t = fakeChain({ balance: 20n * XLM, entries: [entry()] });
    await sweepFeeAccount(ACCOUNT, PASSKEY, 129_000_000n, { chain: t.chain, readPrf: async () => PRF, store: enrolled() });
    expect(t.transfers).toEqual([{ signer: F, from: F, to: ACCOUNT, amount: 129_000_000n }]);
    // 20 XLM less the 12.9 XLM moved and the 0.012 XLM fee F paid.
    expect(t.balance).toBe(70_880_000n);
    const after = await readSweepPlan(ACCOUNT, F, 0, t.chain);
    expect(after?.amount).toBe(0n);
    expect(sweepDisabledText(after!)).toBe(
      "Nothing to move: your fee account holds only what it needs to keep paying fees.",
    );
  });

  it("sends nothing for a second confirmation of an amount another tab already moved", async () => {
    const t = fakeChain({ balance: 20n * XLM, entries: [entry()] });
    const store = enrolled();
    // Both tabs showed the same plan before either confirmed.
    const amount = (await readSweepPlan(ACCOUNT, F, 0, t.chain))!.amount;
    const confirm = () => sweepFeeAccount(ACCOUNT, PASSKEY, amount, { chain: t.chain, readPrf: async () => PRF, store });
    await confirm();
    const afterFirst = t.balance;
    await expect(confirm()).rejects.toBeInstanceOf(SweepChanged);
    expect(t.transfers).toEqual([{ signer: F, from: F, to: ACCOUNT, amount: 129_000_000n }]);
    expect(t.balance).toBe(afterFirst);
  });

  it("reads no passkey output for a passkey-derived F whose key this browser keeps", async () => {
    const t = fakeChain({ balance: 20n * XLM, entries: [entry()] });
    const store = enrolled();
    feeAccount.keepFeeKeypair(ACCOUNT, PASSKEY, feeAccount.deriveFeeKeypair(PRF), store);
    let prompts = 0;
    await sweepFeeAccount(ACCOUNT, PASSKEY, 1n * XLM, { chain: t.chain, readPrf: async () => (prompts++, PRF), store });
    expect(prompts).toBe(0);
    expect(t.transfers).toEqual([{ signer: F, from: F, to: ACCOUNT, amount: 1n * XLM }]);
  });

  it("reads no passkey output for an F whose key was made in this browser", async () => {
    const store = memStore();
    const local = feeAccount.localFeeKeypair(ACCOUNT, PASSKEY, store).publicKey();
    feeAccount.saveFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, feeAccount.feeAccountRecord(local, "local", null), store);
    const state = { balance: 5n * XLM, transfers: [] as { signer: string; to: string; amount: bigint }[] };
    const chain = {
      latestLedger: async () => 1000,
      entries: async () => [],
      balance: async (a: string) => (a === local ? state.balance : null),
      invokeAs: async (kp: Keypair, operation: xdr.Operation) => {
        const [, to, amount] = invokeContractOf(operation).args.map((a) => scValToNative(a)) as [string, string, bigint];
        state.transfers.push({ signer: kp.publicKey(), to, amount });
        return "hash";
      },
    } as unknown as FeeChain;
    let prompts = 0;
    // 5 XLM less the 1 XLM reserve and the 0.1 XLM buffer.
    await sweepFeeAccount(ACCOUNT, PASSKEY, 39_000_000n, { chain, readPrf: async () => (prompts++, PRF), store });
    expect(prompts).toBe(0);
    expect(state.transfers).toEqual([{ signer: local, to: ACCOUNT, amount: 39_000_000n }]);
  });

  it("sends nothing when F's balance no longer allows the confirmed amount", async () => {
    const t = fakeChain({ balance: 20n * XLM, entries: [entry()] });
    const amount = planSweep(20n * XLM, { state: "live", target: 7n * XLM }).amount;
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
    const amount = planSweep(20n * XLM, { state: "live", target: 7n * XLM }).amount;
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
