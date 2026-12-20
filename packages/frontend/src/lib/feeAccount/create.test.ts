import { describe, expect, it, vi } from "vitest";
import { Keypair, Operation, StrKey, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { feeAccount, perch } from "@nidohq/passkey-sdk";
import type { NewAccountChain, Payer } from "./chain";
import {
  attemptOnestep,
  confirmFeeKey,
  derivedFromCreate,
  expectedStartingBalance,
  feeAccountPrf,
  finalizeRefusal,
  finishNewFeeAccount,
  fundingShortfall,
  SETUP_FUNDING_MINIMUM,
  startingBalance,
} from "./create";
import type { EnrollStep } from "./enroll";
import { firstReadFrom } from "../newAccount/hybridSetup";
import { DERIVATION_V1, deriveMainKey, loadMainKeyRecord, mainKeyRecord, NoPrf, PrfMismatch, saveMainKeyRecord } from "../pqKey/derive";
import { feeKeypairFor } from "./account";
import { createFeeAccount, FeeAccountNotFunded } from "./enroll";
import { BUDGET_CALL_FEE, FEE_ACCOUNT_KEEPS, FEE_ACCOUNT_RESERVE, FEE_BUDGET_CONTRACT } from "./config";
import { NATIVE_SAC_ID } from "../network";
import type { MainKeyPlan } from "../newAccount/hybridSetup";
import { invokeContractOf } from "../testXdr";
import { onestepEnrollment, TRANSFER_FEE } from "./onestep";

const XLM = 10_000_000n;
const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 9));
const PASSKEY = "cd".repeat(32);
const PRF = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
const F = feeAccount.deriveFeeKeypair(PRF).publicKey();

function memStore() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

/** An in-memory chain that records who sent what: account calls (`execute`)
 *  and F's own calls (`invokeAs`). Each call costs its payer `callCost`. */
function fakeChain(opts: { balances?: Record<string, bigint> } = {}) {
  const state = {
    ledger: 2000,
    balances: new Map(Object.entries(opts.balances ?? {})),
    entries: [] as feeAccount.BudgetStatus[],
    allowance: 0n,
    allowanceExpires: 0,
    funded: [] as string[],
    sent: [] as { by: string; fn: string }[],
    callCost: 6_000_000n,
    /** F's grants to the account (nido#469), by F. */
    grants: new Map<string, { amount: bigint; expirationLedger: number }>(),
  };
  const charge = (who: string) => state.balances.set(who, state.balances.get(who)! - state.callCost);
  const payerName = (p: Payer) => (p instanceof Keypair ? p.publicKey() : p);
  const chain: NewAccountChain = {
    latestLedger: async () => state.ledger,
    balance: async (a) => state.balances.get(a) ?? null,
    fund: async (a) => {
      state.funded.push(a);
      state.balances.set(a, 10_000n * XLM);
    },
    entries: async (a) => (a === ACCOUNT ? state.entries.map((s) => ({ ...s })) : []),
    allowance: async () => ({ amount: state.allowance, expirationLedger: state.allowanceExpires }),
    feeGrant: async (fee) => state.grants.get(fee) ?? { amount: 0n, expirationLedger: 0 },
    execute: async (account, call, payer): Promise<xdr.ScVal | undefined> => {
      expect(account).toBe(ACCOUNT);
      state.sent.push({ by: payerName(payer), fn: call.fn });
      if (payer instanceof Keypair) charge(payer.publicKey());
      if (call.fn === "open") {
        expect(call.target).toBe(FEE_BUDGET_CONTRACT);
        state.entries.push({ config: feeAccount.configFromNative(scValToNative(call.fnArgs[0]!)), spent: 0n, closed: false });
        return nativeToScVal(state.entries.length - 1, { type: "u32" });
      }
      if (call.fn === "approve") {
        state.allowance = BigInt(scValToNative(call.fnArgs[2]!) as bigint);
        state.allowanceExpires = Number(scValToNative(call.fnArgs[3]!));
        return undefined;
      }
      throw new Error(`unexpected ${call.fn}`);
    },
    invokeAs: async (fee, operation) => {
      const args = invokeContractOf(operation);
      const fn = args.functionName.toString();
      // F's own `approve` is its grant to the account (nido#469).
      state.sent.push({ by: fee.publicKey(), fn: fn === "approve" ? "grant" : fn });
      charge(fee.publicKey());
      if (fn === "transfer") {
        const [from, to, amount] = args.args.map((a) => scValToNative(a));
        expect(from).toBe(fee.publicKey());
        state.balances.set(from as string, state.balances.get(from as string)! - (amount as bigint));
        state.balances.set(to as string, (state.balances.get(to as string) ?? 0n) + (amount as bigint));
      }
      if (fn === "approve") {
        const [from, , amount, expirationLedger] = args.args.map((a) => scValToNative(a));
        state.grants.set(from as string, { amount: BigInt(amount as bigint), expirationLedger: Number(expirationLedger) });
      }
      return "hash";
    },
  };
  return Object.assign(state, { chain });
}

describe("feeAccountPrf", () => {
  const read = async () => PRF;
  const failRead = async (): Promise<Uint8Array | null> => {
    throw new Error("no second prompt expected");
  };

  it("reuses the post-quantum plan's PRF read: one prompt serves both keys", async () => {
    const plan = { kind: "hybrid", firstPrf: PRF } as unknown as MainKeyPlan;
    expect(await feeAccountPrf(plan, true, failRead)).toBe(PRF);
  });

  it("reads once more where no plan read it (no ML-DSA verifier on this network)", async () => {
    expect(await feeAccountPrf({ kind: "passkey-only", reason: "unavailable" }, undefined, read)).toBe(PRF);
    expect(await feeAccountPrf(null, true, read)).toBe(PRF);
  });

  it("gives none, with no prompt, for a passkey without PRF or a browser that was not asked", async () => {
    expect(await feeAccountPrf(null, false, failRead)).toBeNull();
    expect(await feeAccountPrf({ kind: "passkey-only", reason: "no-prf" }, undefined, failRead)).toBeNull();
    expect(await feeAccountPrf({ kind: "passkey-only", reason: "browser" }, undefined, failRead)).toBeNull();
  });

  it("gives none, with no prompt, on a browser that must not be asked, whatever the plan's reason", async () => {
    const FIREFOX_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0";
    const unavailable: MainKeyPlan = { kind: "passkey-only", reason: "unavailable" };
    expect(await feeAccountPrf(unavailable, undefined, failRead, FIREFOX_MAC, memStore())).toBeNull();
    expect(await feeAccountPrf(null, true, failRead, FIREFOX_MAC, memStore())).toBeNull();
  });
});

describe("startingBalance", () => {
  it("hands the account everything above F's reserve, target and one call's fee", () => {
    expect(FEE_ACCOUNT_KEEPS).toBe(FEE_ACCOUNT_RESERVE + 7n * XLM + BUDGET_CALL_FEE);
    expect(startingBalance(10_000n * XLM)).toBe(10_000n * XLM - FEE_ACCOUNT_KEEPS);
  });

  it("sends nothing once F is down to what it keeps, so a landed transfer is not repeated", () => {
    expect(startingBalance(FEE_ACCOUNT_KEEPS + BUDGET_CALL_FEE - 1n)).toBe(0n);
    expect(startingBalance(FEE_ACCOUNT_KEEPS)).toBe(0n);
    expect(startingBalance(null)).toBe(0n);
  });
});

describe("fundingShortfall", () => {
  it("asks for what F keeps plus what setup costs before anything is sent", () => {
    expect(SETUP_FUNDING_MINIMUM).toBe(FEE_ACCOUNT_KEEPS + 3n * XLM);
    expect(fundingShortfall(null)).toBe(SETUP_FUNDING_MINIMUM);
    expect(fundingShortfall(4n * XLM)).toBe(SETUP_FUNDING_MINIMUM - 4n * XLM);
  });

  it("asks for nothing more once F holds the minimum or above", () => {
    expect(fundingShortfall(SETUP_FUNDING_MINIMUM)).toBe(0n);
    expect(fundingShortfall(10_000n * XLM)).toBe(0n);
  });
});

describe("expectedStartingBalance", () => {
  it("expects an empty Nido when F holds only the minimum, or less", () => {
    expect(expectedStartingBalance(null)).toBe(0n);
    expect(expectedStartingBalance(4n * XLM)).toBe(0n);
    expect(expectedStartingBalance(SETUP_FUNDING_MINIMUM)).toBe(0n);
  });

  it("expects everything above the minimum to go into the Nido", () => {
    expect(expectedStartingBalance(SETUP_FUNDING_MINIMUM + 15n * XLM)).toBe(15n * XLM);
  });
});

describe("an F the person funds (\"Fund your Nido\")", () => {
  it("records F but never calls testnet's Friendbot, and says F needs XLM while it does not exist", async () => {
    const t = fakeChain();
    const store = memStore();
    const err = await createFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: PRF, fund: false, store }).catch((e) => e);
    expect(err).toBeInstanceOf(FeeAccountNotFunded);
    expect(err.feeAccount).toBe(F);
    expect(t.funded).toEqual([]);
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)).toEqual({ v: 1, feeAccount: F, source: "prf-v1", index: null });
  });

  it("goes on with an F the person already funded, still without testnet's Friendbot", async () => {
    const t = fakeChain({ balances: { [F]: SETUP_FUNDING_MINIMUM } });
    const { kp } = await createFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: PRF, fund: false, store: memStore() });
    expect(kp.publicKey()).toBe(F);
    expect(t.funded).toEqual([]);
  });
});

describe("creating an account with a fee account", () => {
  it("creates F before the account, then F funds the account and pays its budget calls: never the relayer", async () => {
    const t = fakeChain();
    const store = memStore();

    // Before deploy: F is recorded, not enrolled, and created by Friendbot.
    const { kp } = await createFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: PRF, store });
    expect(kp.publicKey()).toBe(F);
    expect(t.funded).toEqual([F]);
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)).toEqual({ v: 1, feeAccount: F, source: "prf-v1", index: null });

    // F submits create_account (the page does, through invokeAs).
    await t.chain.invokeAs(kp, nullCreateAccount());

    const record = await finishNewFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: PRF, store });

    expect(t.funded).toEqual([F]);
    expect(record).toEqual({ v: 1, feeAccount: F, source: "prf-v1", index: 0 });
    expect(t.sent).toEqual([
      { by: F, fn: "create_account" },
      { by: F, fn: "transfer" },
      { by: F, fn: "open" },
      { by: F, fn: "approve" },
      { by: F, fn: "grant" },
    ]);
    // The account got everything above what F keeps; F paid the budget
    // calls out of that and still sits above `low`.
    expect(t.balances.get(ACCOUNT)).toBe(10_000n * XLM - 6_000_000n - FEE_ACCOUNT_KEEPS);
    expect(t.balances.get(F)!).toBeGreaterThan(2n * XLM);
    expect(t.entries[0]!.config).toMatchObject({ treasury: ACCOUNT, fee: F, executor: F, token: NATIVE_SAC_ID });
    expect(t.allowance).toBe(50n * XLM);
  });

  it("finishes again after an interruption without sending the balance twice or opening a second entry", async () => {
    const t = fakeChain();
    const store = memStore();
    await createFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: PRF, store });
    const first = await finishNewFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: PRF, store });
    const accountBalance = t.balances.get(ACCOUNT);

    const again = await finishNewFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: PRF, store });
    expect(again).toEqual(first);
    expect(t.balances.get(ACCOUNT)).toBe(accountBalance);
    expect(t.entries).toHaveLength(1);
    expect(t.sent.filter((c) => c.fn === "transfer")).toHaveLength(1);
    expect(t.sent.filter((c) => c.fn === "open")).toHaveLength(1);
  });

  it("gives a passkey without PRF an F kept in this browser, the same one at every step", async () => {
    const t = fakeChain();
    const store = memStore();
    const { kp } = await createFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: null, store });
    const record = await finishNewFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: null, store });
    expect(record).toMatchObject({ feeAccount: kp.publicKey(), source: "local", index: 0 });
    expect(t.funded).toEqual([kp.publicKey()]);
    expect(new Set(t.sent.map((c) => c.by))).toEqual(new Set([kp.publicKey()]));
  });

  it("ends with an F kept in this browser when the PRF that made the first F turned out unusable", async () => {
    const t = fakeChain();
    const store = memStore();
    const { kp } = await createFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: PRF, store });
    await t.chain.invokeAs(kp, nullCreateAccount());

    const record = await finishNewFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: null, store });

    const local = record.feeAccount;
    expect(local).not.toBe(F);
    expect(record).toEqual({ v: 1, feeAccount: local, source: "local", index: 0 });
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)).toEqual(record);
    expect(t.funded).toEqual([F, local]);
    expect(t.sent).toEqual([
      { by: F, fn: "create_account" },
      { by: local, fn: "transfer" },
      { by: local, fn: "open" },
      { by: local, fn: "approve" },
      { by: local, fn: "grant" },
    ]);
    expect(t.entries).toHaveLength(1);
    expect(t.entries[0]!.config).toMatchObject({ treasury: ACCOUNT, fee: local, executor: local });
    expect(t.balances.get(ACCOUNT)).toBe(10_000n * XLM - FEE_ACCOUNT_KEEPS);
  });

  it("leaves a setup that went on without its post-quantum key an F whose key needs no PRF read", async () => {
    const t = fakeChain();
    const store = memStore();
    // The hybrid plan's one PRF read made the first F; "Continue without it" drops that read.
    await createFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: PRF, store });
    const record = await finishNewFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: null, store });

    const enrolled = { account: ACCOUNT, passkey: PASSKEY, record };
    expect(feeKeypairFor(enrolled, null, store).publicKey()).toBe(record.feeAccount);
    expect(t.entries[0]!.config.fee).toBe(record.feeAccount);
  });
});

describe("a refused or closed passkey prompt at Finalizing", () => {
  // Firefox refuses get() at once when the page is not the active tab;
  // a closed prompt rejects the same way.
  const refused = () => new DOMException("CredentialsContainer request is not allowed.", "NotAllowedError");

  /** `fakeChain` whose account calls (one passkey prompt each) are refused
   *  while `refuse` names their function; `prompts` counts the ones made. */
  function refusingChain() {
    const t = fakeChain();
    const ctl = { refuse: null as string | null, prompts: 0 };
    const execute = t.chain.execute;
    t.chain.execute = async (account, call, payer) => {
      if (call.fn === ctl.refuse) throw refused();
      ctl.prompts++;
      return execute(account, call, payer);
    };
    return Object.assign(t, { ctl });
  }

  async function finish(t: ReturnType<typeof refusingChain>, store: ReturnType<typeof memStore>) {
    let step: EnrollStep | null = null;
    const err = await finishNewFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: null, store, onStep: (s) => (step = s) }).then(
      () => null,
      (e: unknown) => e,
    );
    return { err, step: step as EnrollStep | null };
  }

  it("leaves two confirmations when the first prompt is refused, and Continue finishes with exactly two prompts", async () => {
    const t = refusingChain();
    const store = memStore();
    await createFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: null, store });

    t.ctl.refuse = "open";
    const first = await finish(t, store);
    expect(finalizeRefusal(first.err, first.step)).toEqual({ left: 2 });
    // The account already holds its starting balance; no entry is open.
    expect(t.balances.get(ACCOUNT)).toBe(10_000n * XLM - FEE_ACCOUNT_KEEPS);
    expect(t.entries).toHaveLength(0);
    expect(t.ctl.prompts).toBe(0);

    t.ctl.refuse = null;
    const again = await finish(t, store);
    expect(again.err).toBeNull();
    expect(t.ctl.prompts).toBe(2);
    expect(t.sent.filter((c) => c.fn === "transfer")).toHaveLength(1);
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)?.index).toBe(0);
  });

  it("leaves one confirmation when only the approval is refused, and Continue takes one prompt", async () => {
    const t = refusingChain();
    const store = memStore();
    await createFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: null, store });

    t.ctl.refuse = "approve";
    const first = await finish(t, store);
    expect(finalizeRefusal(first.err, first.step)).toEqual({ left: 1 });
    expect(t.ctl.prompts).toBe(1);

    t.ctl.refuse = null;
    expect((await finish(t, store)).err).toBeNull();
    expect(t.ctl.prompts).toBe(2);
    expect(t.entries).toHaveLength(1);
  });

  it("counts an aborted prompt as refused, and nothing else", () => {
    expect(finalizeRefusal(new DOMException("aborted", "AbortError"), "open")).toEqual({ left: 2 });
    expect(finalizeRefusal(new Error("Simulation failed: HostError"), "open")).toBeNull();
    expect(finalizeRefusal("NotAllowedError", "open")).toBeNull();
    expect(finalizeRefusal(null, null)).toBeNull();
  });

  it("does not count a prompt refused outside open and approve", () => {
    const refused = new DOMException("The request is not allowed.", "NotAllowedError");
    expect(finalizeRefusal(refused, null)).toBeNull();
    expect(finalizeRefusal(refused, "key")).toBeNull();
    expect(finalizeRefusal(refused, "fund")).toBeNull();
    expect(finalizeRefusal(refused, "done")).toBeNull();
    expect(finalizeRefusal(refused, "open")).toEqual({ left: 2 });
    expect(finalizeRefusal(refused, "approve")).toEqual({ left: 1 });
  });
});

describe("an F derived from create()'s PRF output", () => {
  const OTHER = PRF.map((b) => b ^ 0x55);
  const noGet = async (): Promise<Uint8Array | null> => {
    throw new Error("no get() expected");
  };

  it("uses create()'s output with no prompt, and keeps F's key here until a get() gives it again", async () => {
    const plan = { kind: "passkey-only", reason: "unavailable" } as MainKeyPlan;
    const prf = await feeAccountPrf(plan, true, firstReadFrom(PRF, noGet));
    expect(prf).toBe(PRF);
    expect(derivedFromCreate(prf, PRF)).toBe(true);

    const t = fakeChain();
    const store = memStore();
    const { kp } = await createFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf, keep: true, store });
    expect(kp.publicKey()).toBe(F);
    expect(feeAccount.keptFeeKeypair(ACCOUNT, PASSKEY, store)?.publicKey()).toBe(F);

    // Match: the first document's get() gave the same output.
    confirmFeeKey(ACCOUNT, PASSKEY, PRF, store);
    expect(feeAccount.keptFeeKeypair(ACCOUNT, PASSKEY, store)).toBeNull();
    const record = await finishNewFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf, store });
    expect(record).toMatchObject({ feeAccount: F, source: "prf-v1", index: 0 });
    const enrolled = { account: ACCOUNT, passkey: PASSKEY, record };
    expect(feeKeypairFor(enrolled, PRF, store).publicKey()).toBe(F);
    expect(() => feeKeypairFor(enrolled, OTHER, store)).toThrow(/different fee account/);
  });

  it("keeps the same F usable, its key from this browser, when the get() gives another output", async () => {
    const t = fakeChain();
    const store = memStore();
    const { kp } = await createFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: PRF, keep: true, store });
    await t.chain.invokeAs(kp, nullCreateAccount());

    // Mismatch: setup goes on without that PRF output (the page's feePrf = null).
    const record = await finishNewFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: null, store });

    expect(record).toEqual({ v: 1, feeAccount: F, source: "local", index: 0 });
    expect(t.funded).toEqual([F]);
    expect(new Set(t.sent.map((c) => c.by))).toEqual(new Set([F]));
    expect(t.entries[0]!.config).toMatchObject({ fee: F, executor: F });
    expect(feeKeypairFor({ account: ACCOUNT, passkey: PASSKEY, record }, null, store).publicKey()).toBe(F);
  });

  it("leaves the kept key of an F already recorded as local when a later get() gives its output again", async () => {
    const t = fakeChain();
    const store = memStore();
    await createFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: PRF, keep: true, store });
    const record = await finishNewFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: null, store });
    expect(record).toMatchObject({ feeAccount: F, source: "local" });

    confirmFeeKey(ACCOUNT, PASSKEY, PRF, store);

    expect(feeAccount.keptFeeKeypair(ACCOUNT, PASSKEY, store)?.publicKey()).toBe(F);
    expect(feeKeypairFor({ account: ACCOUNT, passkey: PASSKEY, record }, null, store).publicKey()).toBe(F);
  });

  it("signs a prf-v1 F with its kept key where a later get() gives another output or none", async () => {
    const t = fakeChain();
    const store = memStore();
    await createFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: PRF, keep: true, store });
    const enrolled = { account: ACCOUNT, passkey: PASSKEY, record: { ...feeAccount.feeAccountRecord(F, "prf-v1", 0), index: 0 } };
    expect(feeKeypairFor(enrolled, OTHER, store).publicKey()).toBe(F);
    expect(feeKeypairFor(enrolled, null, store).publicKey()).toBe(F);
  });

  it("keeps no key where create() gave no PRF output: the first read is a get(), as before", async () => {
    const get = vi.fn(async () => PRF);
    const prf = await feeAccountPrf(null, true, firstReadFrom(null, get));
    expect(get).toHaveBeenCalledOnce();
    expect(derivedFromCreate(prf, null)).toBe(false);

    const t = fakeChain();
    const store = memStore();
    await createFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf, keep: derivedFromCreate(prf, null), store });
    expect(feeAccount.keptFeeKeypair(ACCOUNT, PASSKEY, store)).toBeNull();
    const enrolled = { account: ACCOUNT, passkey: PASSKEY, record: { ...feeAccount.feeAccountRecord(F, "prf-v1", 0), index: 0 } };
    expect(() => feeKeypairFor(enrolled, OTHER, store)).toThrow(/different fee account/);
  });

  it("never replaces a key this browser already keeps for another F", async () => {
    const t = fakeChain();
    const store = memStore();
    const local = feeAccount.localFeeKeypair(ACCOUNT, PASSKEY, store);
    await createFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, prf: PRF, keep: true, store });
    expect(feeAccount.keptFeeKeypair(ACCOUNT, PASSKEY, store)?.publicKey()).toBe(local.publicKey());
    confirmFeeKey(ACCOUNT, PASSKEY, PRF, store);
    expect(feeAccount.keptFeeKeypair(ACCOUNT, PASSKEY, store)?.publicKey()).toBe(local.publicKey());
  });
});

/** A stand-in for the factory's create_account: its name is all the fake
 *  chain looks at. */
function nullCreateAccount(): xdr.Operation {
  return Operation.invokeContractFunction({
    contract: StrKey.encodeContract(Buffer.alloc(32, 1)),
    function: "create_account",
    args: [],
  });
}

describe("finishNewFeeAccount after one-step setup", () => {
  // The factory opened the entry and approved its allowance in the setup
  // call (onestep.ts): nothing more asks the passkey, F grants the account
  // its allowance, then sends it all F holds above its keep, net of the
  // transfer's fee, so F never ends below its keep (nido#489).
  it("asks no prompt and leaves F at its keep", async () => {
    const c = fakeChain({ balances: { [F]: 20n * XLM } });
    c.callCost = 500_000n;
    const terms = onestepEnrollment(ACCOUNT, F, c.ledger);
    c.entries.push({
      config: perch.enrollmentBudgetConfig(ACCOUNT, NATIVE_SAC_ID, terms),
      spent: 0n,
      closed: false,
    });
    c.allowance = terms.cap;
    c.allowanceExpires = terms.expires;
    const steps: EnrollStep[] = [];
    const record = await finishNewFeeAccount(ACCOUNT, PASSKEY, {
      chain: c.chain,
      prf: PRF,
      fund: false,
      store: memStore(),
      onStep: (s) => steps.push(s),
    });
    expect(record.index).toBe(0);
    expect(c.sent).toEqual([
      { by: F, fn: "grant" },
      { by: F, fn: "transfer" },
    ]);
    expect(steps).not.toContain("open");
    const left = c.balances.get(F)!;
    expect(left).toBeGreaterThanOrEqual(FEE_ACCOUNT_KEEPS);
    expect(left).toBe(FEE_ACCOUNT_KEEPS + TRANSFER_FEE - c.callCost);
    expect(c.balances.get(ACCOUNT)).toBe(20n * XLM - c.callCost - FEE_ACCOUNT_KEEPS - TRANSFER_FEE);
  });
});

describe("one attempt at one-step setup for a hybrid plan", () => {
  const OTHER = PRF.map((b) => b ^ 0x55);
  const VERIFIER = { verifier: StrKey.encodeContract(Buffer.alloc(32, 4)), verifierName: "mldsa-verifier" };
  const plan: Extract<MainKeyPlan, { kind: "hybrid" }> = {
    kind: "hybrid",
    verifier: VERIFIER,
    firstPrf: PRF,
    key: deriveMainKey(PRF, DERIVATION_V1),
  };
  const planRecord = mainKeyRecord(DERIVATION_V1, plan.key, VERIFIER);
  const enrolled = { account: ACCOUNT, passkey: PASSKEY, record: { ...feeAccount.feeAccountRecord(F, "prf-v1", 0), index: 0 } };

  /** F as setup makes it where create() gave no PRF output: derived from a
   *  get(), its key not kept in this browser. */
  async function feeFromGet(store: ReturnType<typeof memStore>): Promise<Keypair> {
    const { kp } = await createFeeAccount(ACCOUNT, PASSKEY, { chain: fakeChain({ balances: { [F]: 50n * XLM } }).chain, prf: PRF, keep: false, fund: false, store });
    expect(feeAccount.keptFeeKeypair(ACCOUNT, PASSKEY, store)).toBeNull();
    return kp;
  }

  it.each([
    ["another output", OTHER, PrfMismatch],
    ["no output", null, NoPrf],
  ] as const)("keeps F usable in a later session when the prompt's second read gives %s", async (_name, second, refusal) => {
    const store = memStore();
    const fee = await feeFromGet(store);
    let sent = false;
    const refused = await attemptOnestep({
      account: ACCOUNT,
      passkey: PASSKEY,
      fee,
      plan,
      store,
      send: async (prf) => {
        prf!.use(second);
        sent = true;
      },
    });
    expect(refused).toBeInstanceOf(refusal);
    expect(sent).toBe(false);
    expect(loadMainKeyRecord(ACCOUNT, store)).toBeNull();
    // A later session: this passkey's read gives another output, or none.
    expect(feeKeypairFor(enrolled, OTHER, store).publicKey()).toBe(F);
    expect(feeKeypairFor(enrolled, null, store).publicKey()).toBe(F);
  });

  it("leaves no key record, and keeps no fee key, after an attempt that failed before the second read", async () => {
    const store = memStore();
    const fee = await feeFromGet(store);
    const closed = Object.assign(new Error("closed"), { name: "NotAllowedError" });
    const send = vi.fn(async () => {
      expect(loadMainKeyRecord(ACCOUNT, store)).toEqual(planRecord);
      throw closed;
    });
    await expect(attemptOnestep({ account: ACCOUNT, passkey: PASSKEY, fee, plan, store, send })).rejects.toBe(closed);
    expect(send).toHaveBeenCalledOnce();
    expect(loadMainKeyRecord(ACCOUNT, store)).toBeNull();
    expect(feeAccount.keptFeeKeypair(ACCOUNT, PASSKEY, store)).toBeNull();
  });

  it("puts back the record an earlier attempt kept when this one sent nothing", async () => {
    const store = memStore();
    const fee = await feeFromGet(store);
    const earlier = { ...planRecord, commitment: "ab".repeat(32) };
    saveMainKeyRecord(ACCOUNT, earlier, store);
    const refused = await attemptOnestep({ account: ACCOUNT, passkey: PASSKEY, fee, plan, store, send: async (prf) => prf!.use(OTHER) });
    expect(refused).toBeInstanceOf(PrfMismatch);
    expect(loadMainKeyRecord(ACCOUNT, store)).toEqual(earlier);
  });

  it("keeps the record once the second read passed, whether the call lands or its submit fails", async () => {
    const store = memStore();
    const fee = await feeFromGet(store);
    const timeout = new Error("timed out");
    const failing = attemptOnestep({
      account: ACCOUNT,
      passkey: PASSKEY,
      fee,
      plan,
      store,
      send: async (prf) => {
        prf!.use(PRF);
        throw timeout;
      },
    });
    await expect(failing).rejects.toBe(timeout);
    expect(loadMainKeyRecord(ACCOUNT, store)).toEqual(planRecord);

    expect(await attemptOnestep({ account: ACCOUNT, passkey: PASSKEY, fee, plan, store, send: async (prf) => prf!.use(PRF) })).toBeNull();
    expect(loadMainKeyRecord(ACCOUNT, store)).toEqual(planRecord);
  });

  it("stops keeping a create()-derived F's key once the prompt gives its output again", async () => {
    const store = memStore();
    const { kp } = await createFeeAccount(ACCOUNT, PASSKEY, { chain: fakeChain({ balances: { [F]: 50n * XLM } }).chain, prf: PRF, keep: true, fund: false, store });
    expect(feeAccount.keptFeeKeypair(ACCOUNT, PASSKEY, store)?.publicKey()).toBe(F);
    expect(await attemptOnestep({ account: ACCOUNT, passkey: PASSKEY, fee: kp, plan, store, send: async (prf) => prf!.use(PRF) })).toBeNull();
    expect(feeAccount.keptFeeKeypair(ACCOUNT, PASSKEY, store)).toBeNull();
  });

  it("asks for no second read and keeps no record for a passkey-only account", async () => {
    const store = memStore();
    const fee = await feeFromGet(store);
    const send = vi.fn(async (prf: unknown) => expect(prf).toBeUndefined());
    expect(await attemptOnestep({ account: ACCOUNT, passkey: PASSKEY, fee, plan: null, store, send })).toBeNull();
    expect(send).toHaveBeenCalledOnce();
    expect(loadMainKeyRecord(ACCOUNT, store)).toBeNull();
  });
});
