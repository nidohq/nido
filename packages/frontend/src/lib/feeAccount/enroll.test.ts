import { beforeEach, describe, expect, it } from "vitest";
import { Address, Keypair, StrKey, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { feeAccount, nidoKey } from "@nidohq/passkey-sdk";
import { FeeKeyUnavailable } from "./account";
import { allowanceLedgerKey, decodeAllowance, type FeeChain, type Payer } from "./chain";
import { readBack } from "./readBack";
import {
  budgetCallPayer,
  budgetState,
  enrollFeeAccount,
  feeAccountMoveCount,
  closeReadsPrf,
  enrollPrf,
  enrollReadsPrf,
  ledgerDate,
  markFeeAccountMove,
  moveFeeAccount,
  closeFeeBudget,
  readFeeAccountView,
  renewFeeBudget,
  reclaimable,
  replacedEntries,
  replacedFeeAccounts,
  type EnrollStep,
} from "./enroll";
import {
  BUDGET_CALL_FEE,
  FEE_ACCOUNT_KEEPS,
  FEE_ACCOUNT_RESERVE,
  FEE_BUDGET_CONTRACT,
  FEE_BUDGET_TESTNET,
  FEE_GRANT_AMOUNT,
  RECLAIM_MINIMUM,
} from "./config";
import { feeAccountToMove } from "./recovery";
import { NATIVE_SAC_ID } from "../network";
import { setBrowserTry } from "../pqKey/prf";
import { invokeContractOf } from "../testXdr";
import { feeActions, formatXlm } from "./text";

const XLM = 10_000_000n;
const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 7));
const PASSKEY = "ab".repeat(32);
/** The testnet instance pinned before the repin. */
const PREVIOUS_BUDGETS = "CAYP32PVC7JX6IAF3W7UEYQOCBQ2YVSTTPWHEU4E3YVPTVX7SHG4GZBL";
const PRF = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const F = feeAccount.deriveFeeKeypair(PRF).publicKey();

function memStore() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    size: () => m.size,
  };
}

interface Call {
  fn: string;
  payer: string;
}

/** An in-memory chain: the account's entries and allowance, G balances. */
// Read-backs retry without waiting here.
beforeEach(() => {
  readBack.delayMs = 0;
});

function fakeChain(opts: { ledger?: number; balances?: Record<string, bigint>; entries?: feeAccount.BudgetStatus[] } = {}) {
  const state = {
    ledger: opts.ledger ?? 1000,
    balances: new Map(Object.entries(opts.balances ?? {})),
    entries: [...(opts.entries ?? [])],
    allowance: 0n,
    allowanceExpires: 0,
    calls: [] as Call[],
    funded: [] as string[],
    /** F's own calls (`invokeAs`): the native transfers it signed. */
    transfers: [] as { from: string; to: string; amount: bigint; after: number }[],
    /** Corrupt what `open` stores, to test the read-back. */
    tamper: null as null | ((c: feeAccount.BudgetConfig) => feeAccount.BudgetConfig),
    /** Drop `approve`, to test its read-back. */
    dropApprove: false,
    approved: null as null | { amount: bigint; expiration: number },
    /** What a call costs a key that pays for it. */
    callCost: 0n,
    /** What a call paid by the account's fee account fails with before
     *  anything is sent, as the signer does when F's key is not available. */
    feeAccountFails: null as null | Error,
    /** This browser cannot produce F's key, so the account's fee-account
     *  submit path fails, as `feeKeypairFor` does. */
    noFeeKey: false,
    /** F's grants to the account (nido#469), by F. */
    grants: new Map<string, { amount: bigint; expires: number }>(),
    /** Drop F's `approve`, to test its read-back. */
    dropGrant: false,
    /** Reads of F's grant that miss it after it is made, as from an RPC node
     *  a ledger behind. */
    staleGrantReads: 0,
    /** The account's `transfer_from` calls: what it took back, from which F. */
    reclaimed: [] as { from: string; to: string; amount: bigint }[],
  };
  const payerName = (p: Payer) => (p instanceof Keypair ? p.publicKey() : p);
  const chain: FeeChain = {
    latestLedger: async () => state.ledger,
    balance: async (a) => state.balances.get(a) ?? null,
    fund: async (a) => {
      state.funded.push(a);
      state.balances.set(a, 10_000n * XLM);
    },
    entries: async (a) => (a === ACCOUNT ? state.entries.map((s) => ({ ...s })) : []),
    allowance: async () => ({ amount: state.allowance, expirationLedger: state.allowanceExpires }),
    feeGrant: async (fee, account) => {
      expect(account).toBe(ACCOUNT);
      const g = state.grants.get(fee);
      if (g && state.staleGrantReads > 0) {
        state.staleGrantReads--;
        return { amount: 0n, expirationLedger: 0 };
      }
      return g ? { amount: g.amount, expirationLedger: g.expires } : { amount: 0n, expirationLedger: 0 };
    },
    execute: async (account, call, payer): Promise<xdr.ScVal | undefined> => {
      expect(account).toBe(ACCOUNT);
      if (payer === "fee-account" && state.noFeeKey) throw new Error("no key for the fee account here");
      state.calls.push({ fn: call.fn, payer: payerName(payer) });
      if (payer === "fee-account" && state.feeAccountFails) throw state.feeAccountFails;
      if (payer instanceof Keypair) {
        state.balances.set(payer.publicKey(), state.balances.get(payer.publicKey())! - state.callCost);
      }
      if (call.fn === "open") {
        expect(call.target).toBe(FEE_BUDGET_CONTRACT);
        const config = feeAccount.configFromNative(scValToNative(call.fnArgs[0]!));
        state.entries.push({ config: state.tamper ? state.tamper(config) : config, spent: 0n, closed: false });
        return nativeToScVal(state.entries.length - 1, { type: "u32" });
      }
      if (call.fn === "approve") {
        expect(call.target).toBe(NATIVE_SAC_ID);
        const amount = BigInt(scValToNative(call.fnArgs[2]!) as bigint);
        state.approved = { amount, expiration: Number(scValToNative(call.fnArgs[3]!)) };
        if (!state.dropApprove) {
          state.allowance = amount;
          state.allowanceExpires = state.approved.expiration;
        }
        return undefined;
      }
      if (call.fn === "transfer_from") {
        expect(call.target).toBe(NATIVE_SAC_ID);
        const [spender, from, to, amount] = call.fnArgs.map((a) => scValToNative(a)) as [string, string, string, bigint];
        expect(spender).toBe(ACCOUNT);
        const g = state.grants.get(from);
        if (!g || g.expires < state.ledger || g.amount < amount) throw new Error("allowance exceeded");
        if (state.balances.get(from)! - amount < 10_000_000n) throw new Error("below reserve");
        g.amount -= amount;
        state.reclaimed.push({ from, to, amount });
        state.balances.set(from, state.balances.get(from)! - amount);
        state.balances.set(to, (state.balances.get(to) ?? 0n) + amount);
        return undefined;
      }
      if (call.fn === "close") {
        state.entries[Number(scValToNative(call.fnArgs[1]!))]!.closed = true;
        return undefined;
      }
      throw new Error(`unexpected ${call.fn}`);
    },
    invokeAs: async (fee, operation) => {
      const invoke = invokeContractOf(operation);
      expect(Address.fromScAddress(invoke.contractAddress).toString()).toBe(NATIVE_SAC_ID);
      if (invoke.functionName.toString() === "approve") {
        const [from, spender, amount, expires] = invoke.args.map((a) => scValToNative(a)) as [string, string, bigint, number];
        expect(from).toBe(fee.publicKey());
        expect(spender).toBe(ACCOUNT);
        if (!state.dropGrant) state.grants.set(from, { amount: BigInt(amount), expires: Number(expires) });
        return "hash";
      }
      expect(invoke.functionName.toString()).toBe("transfer");
      const [from, to, amount] = invoke.args.map((a) => scValToNative(a)) as [string, string, bigint];
      expect(from).toBe(fee.publicKey());
      state.transfers.push({ from, to, amount, after: state.calls.length });
      state.balances.set(from, state.balances.get(from)! - amount);
      state.balances.set(to, (state.balances.get(to) ?? 0n) + amount);
      return "hash";
    },
  };
  return Object.assign(state, { chain });
}

function entryFor(fee: string, over: Partial<feeAccount.BudgetStatus> & { expires?: number } = {}): feeAccount.BudgetStatus {
  return {
    config: {
      treasury: ACCOUNT,
      token: NATIVE_SAC_ID,
      fee,
      executor: fee,
      cap: 50n * XLM,
      low: 2n * XLM,
      target: 5n * XLM,
      expires: over.expires ?? 50_000,
    },
    spent: over.spent ?? 0n,
    closed: over.closed ?? false,
  };
}

describe("enrollFeeAccount", () => {
  it("is against Perch's testnet fee budget in a testnet build", () => {
    expect(FEE_BUDGET_CONTRACT).toBe(FEE_BUDGET_TESTNET);
  });

  it("derives F, creates it, opens and reads back its entry, then approves its allowance, paid by F", async () => {
    const t = fakeChain();
    const store = memStore();
    const steps: EnrollStep[] = [];
    const record = await enrollFeeAccount(ACCOUNT, PASSKEY, {
      chain: t.chain,
      readPrf: async () => PRF,
      store,
      onStep: (s) => steps.push(s),
    });
    expect(record).toEqual({ v: 1, feeAccount: F, source: "prf-v1", index: 0 });
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)).toEqual(record);
    expect(t.funded).toEqual([F]);
    expect(t.calls).toEqual([
      { fn: "open", payer: F },
      { fn: "approve", payer: F },
    ]);
    const opened = t.entries[0]!.config;
    expect(opened).toMatchObject({ treasury: ACCOUNT, fee: F, executor: F, token: NATIVE_SAC_ID, cap: 50n * XLM });
    expect(opened.expires).toBe(1000 + 3_110_399);
    expect(t.approved).toEqual({ amount: 50n * XLM, expiration: opened.expires });
    expect(steps).toEqual(["key", "fund", "open", "approve", "grant", "done"]);
  });

  it("sends the account everything Friendbot gave F above what F keeps, before opening the entry", async () => {
    const t = fakeChain();
    await enrollFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store: memStore() });
    expect(t.transfers).toEqual([{ from: F, to: ACCOUNT, amount: 10_000n * XLM - FEE_ACCOUNT_KEEPS, after: 0 }]);
    expect(t.balances.get(F)).toBe(FEE_ACCOUNT_KEEPS);
  });

  it("sends nothing when F holds no more than it keeps", async () => {
    const t = fakeChain({ balances: { [F]: FEE_ACCOUNT_KEEPS + BUDGET_CALL_FEE - 1n } });
    await enrollFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store: memStore() });
    expect(t.funded).toEqual([]);
    expect(t.transfers).toEqual([]);
  });

  it("keeps a browser key for F when the passkey gives no PRF output", async () => {
    const t = fakeChain();
    const store = memStore();
    const record = await enrollFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => null, store });
    const kept = feeAccount.localFeeKeypair(ACCOUNT, PASSKEY, store).publicKey();
    expect(record).toMatchObject({ feeAccount: kept, source: "local", index: 0 });
    expect(t.calls.map((c) => c.payer)).toEqual([kept, kept]);
  });

  it("adopts a live entry already open for the same F, approving nothing when the allowance covers it for as long", async () => {
    const other = Keypair.random().publicKey();
    const t = fakeChain({ balances: { [F]: 5n * XLM }, entries: [entryFor(other, { spent: 10n * XLM }), entryFor(F)] });
    // 40 XLM left on the other device's entry plus 50 on F's: already allowed.
    t.allowance = 90n * XLM;
    t.allowanceExpires = 50_000;
    const record = await enrollFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store: memStore() });
    expect(record.index).toBe(1);
    expect(t.funded).toEqual([]);
    expect(t.calls).toEqual([]);
  });

  it("pays each call from F only while F can afford it, and from the Friendbot-funded submitter otherwise", async () => {
    const reenroll = async (balance: bigint) => {
      const t = fakeChain({ balances: { [F]: balance }, entries: [entryFor(F, { closed: true })] });
      t.callCost = (6n * XLM) / 10n;
      const record = await enrollFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store: memStore() });
      expect(record.index).toBe(1);
      expect(t.funded).toEqual([]);
      return t.calls;
    };
    // 2.1 XLM covers one call above the reserve and headroom, not two.
    expect(await reenroll((21n * XLM) / 10n)).toEqual([
      { fn: "open", payer: F },
      { fn: "approve", payer: "classic" },
    ]);
    expect(await reenroll((15n * XLM) / 10n)).toEqual([
      { fn: "open", payer: "classic" },
      { fn: "approve", payer: "classic" },
    ]);
  });

  it("approves again when an allowance already large enough ends before the entry does", async () => {
    const t = fakeChain({ balances: { [F]: 5n * XLM }, entries: [entryFor(F, { closed: true })] });
    t.allowance = 50n * XLM;
    t.allowanceExpires = 50_000;
    await enrollFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store: memStore() });
    expect(t.calls.map((c) => c.fn)).toEqual(["open", "approve"]);
    expect(t.approved).toEqual({ amount: 50n * XLM, expiration: t.entries[1]!.config.expires });
    expect(t.entries[1]!.config.expires).toBe(1000 + 3_110_399);
  });

  it("approves with the entry's expiration when finishing after an approve that failed, though the amount is already allowed", async () => {
    const t = fakeChain({ balances: { [F]: 5n * XLM }, entries: [entryFor(F, { closed: true })] });
    t.allowance = 50n * XLM;
    t.allowanceExpires = 50_000;
    t.dropApprove = true;
    const store = memStore();
    const enroll = () => enrollFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store });
    await expect(enroll()).rejects.toThrow(/allowance did not reach the chain/);
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)?.index).toBeNull();

    t.dropApprove = false;
    t.approved = null;
    const record = await enroll();
    expect(record.index).toBe(1);
    expect(t.entries).toHaveLength(2);
    expect(t.calls.map((c) => c.fn)).toEqual(["open", "approve", "approve"]);
    expect(t.approved).toEqual({ amount: 50n * XLM, expiration: t.entries[1]!.config.expires });
    expect(t.allowanceExpires).toBe(1000 + 3_110_399);
  });

  it("approves an allowance covering every live entry of the account", async () => {
    const other = Keypair.random().publicKey();
    const t = fakeChain({ entries: [entryFor(other, { spent: 20n * XLM, expires: 90_000 })] });
    await enrollFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store: memStore() });
    expect(t.approved?.amount).toBe(30n * XLM + 50n * XLM);
    expect(t.approved?.expiration).toBe(Math.max(90_000, 1000 + 3_110_399));
  });

  it("approves nothing for an entry that does not read back as the one it opened", async () => {
    const t = fakeChain();
    t.tamper = (c) => ({ ...c, executor: Keypair.random().publicKey() });
    const store = memStore();
    await expect(
      enrollFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store }),
    ).rejects.toThrow(/not the one this wallet opened/);
    expect(t.calls.map((c) => c.fn)).toEqual(["open"]);
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)).toMatchObject({ feeAccount: F, index: null });
  });

  it("does not mark the account enrolled when the allowance does not reach the chain", async () => {
    const t = fakeChain();
    t.dropApprove = true;
    const store = memStore();
    await expect(
      enrollFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store }),
    ).rejects.toThrow(/allowance did not reach the chain/);
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)?.index).toBeNull();
  });
});

describe("closeReadsPrf, against the PRF reads a Fees page close makes", () => {
  const FIREFOX_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0";
  const CHROME_MAC =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

  /** A close as the Fees page runs it (its PRF read through `enrollPrf`):
   *  what `closeReadsPrf` said beforehand, and how often the passkey was
   *  then asked for the PRF output. */
  async function close(source: feeAccount.FeeKeySource, userAgent: string, kept?: Keypair) {
    const t = fakeChain({ balances: { [F]: 4n * XLM }, entries: [entryFor(F)] });
    const store = memStore();
    const record = feeAccount.feeAccountRecord(F, source, 0);
    feeAccount.saveFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, record, store);
    if (kept) feeAccount.keepFeeKeypair(ACCOUNT, PASSKEY, kept, store);
    const said = closeReadsPrf(ACCOUNT, PASSKEY, record, userAgent, store);
    let asked = 0;
    const read = async () => {
      asked++;
      return PRF;
    };
    await closeFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: () => enrollPrf(record, read, userAgent, store), store });
    return { said, asked };
  }

  it("says a passkey-derived F whose key is not kept here is read from the passkey", async () => {
    expect(await close("prf-v1", CHROME_MAC)).toEqual({ said: true, asked: 1 });
  });

  it("says no read where this browser keeps the passkey-derived F's key", async () => {
    expect(await close("prf-v1", CHROME_MAC, feeAccount.deriveFeeKeypair(PRF))).toEqual({ said: false, asked: 0 });
  });

  it("says a read where the key kept here is another F's", async () => {
    expect(await close("prf-v1", CHROME_MAC, Keypair.random())).toEqual({ said: true, asked: 1 });
  });

  it("says no read in Firefox on a Mac, which would ask security keys alone", async () => {
    expect(await close("prf-v1", FIREFOX_MAC)).toEqual({ said: false, asked: 0 });
  });

  it("says no read for an F recorded as kept in this browser", async () => {
    expect(await close("local", CHROME_MAC)).toEqual({ said: false, asked: 0 });
  });
});

describe("enrollReadsPrf, against the PRF reads turning on from the Fees page makes", () => {
  const FIREFOX_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0";
  const CHROME_MAC =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

  /** Turning on as the Fees page runs it (its PRF read through
   *  `enrollPrf`), from the record `store` holds: what `enrollReadsPrf` said
   *  beforehand, and how often the passkey was then asked for the PRF
   *  output. */
  async function turnOn(userAgent: string, t = fakeChain(), store = memStore()) {
    const record = feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store);
    const said = enrollReadsPrf(record, userAgent, store);
    let asked = 0;
    const read = async () => {
      asked++;
      return PRF;
    };
    await enrollFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: () => enrollPrf(record, read, userAgent, store), store });
    return { said, asked };
  }

  it("says a fresh account's key is read from the passkey", async () => {
    expect(await turnOn(CHROME_MAC)).toEqual({ said: true, asked: 1 });
  });

  it("says no read in Firefox on a Mac, which would ask security keys alone", async () => {
    expect(await turnOn(FIREFOX_MAC)).toEqual({ said: false, asked: 0 });
  });

  it("says no read where the record already names an F kept in this browser", async () => {
    const t = fakeChain();
    const store = memStore();
    await enrollFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => null, store });
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)?.source).toBe("local");
    expect(await turnOn(CHROME_MAC, t, store)).toEqual({ said: false, asked: 0 });
  });
});

describe("enrollPrf", () => {
  const FIREFOX_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0";
  const CHROME_MAC =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  const read = async () => PRF;
  const failRead = async (): Promise<Uint8Array | null> => {
    throw new Error("no PRF prompt expected");
  };
  const record = (source: feeAccount.FeeKeySource) => feeAccount.feeAccountRecord(F, source, null);

  it("gives none, with no prompt, in Firefox on a Mac, which would ask security keys alone", async () => {
    expect(await enrollPrf(null, failRead, FIREFOX_MAC, memStore())).toBeNull();
    expect(await enrollPrf(record("prf-v1"), failRead, FIREFOX_MAC, memStore())).toBeNull();
  });

  it("gives none, with no prompt, for an F already kept in this browser, so finishing keeps that F", async () => {
    expect(await enrollPrf(record("local"), failRead, CHROME_MAC, memStore())).toBeNull();
  });

  it("reads where the browser can be asked and no F is kept in this browser", async () => {
    expect(await enrollPrf(null, read, CHROME_MAC, memStore())).toBe(PRF);
    expect(await enrollPrf(record("prf-v1"), read, CHROME_MAC, memStore())).toBe(PRF);
  });

  it("reads in Firefox on a Mac once the person chose to try here", async () => {
    const store = memStore();
    setBrowserTry("on", store);
    expect(await enrollPrf(null, read, FIREFOX_MAC, store)).toBe(PRF);
  });

  it("finishes turning on with the browser-kept F a setup recorded, not a PRF-derived one", async () => {
    const t = fakeChain();
    const store = memStore();
    const local = (await enrollFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => null, store })).feeAccount;
    const again = await enrollFeeAccount(ACCOUNT, PASSKEY, {
      chain: t.chain,
      readPrf: () => enrollPrf(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store), read, CHROME_MAC, memStore()),
      store,
    });
    expect(again.feeAccount).toBe(local);
    expect(again.feeAccount).not.toBe(F);
    expect(again.source).toBe("local");
  });
});

describe("renewFeeBudget and closeFeeBudget", () => {
  function enrolled(entry: feeAccount.BudgetStatus, balance: bigint) {
    const t = fakeChain({ balances: { [F]: balance }, entries: [entry] });
    const store = memStore();
    feeAccount.saveFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, feeAccount.feeAccountRecord(F, "prf-v1", 0), store);
    return { t, store };
  }

  it("opens the next entry for the same F once the cap is spent, paid by F while it can afford it", async () => {
    const { t, store } = enrolled(entryFor(F, { spent: 50n * XLM }), 4n * XLM);
    const record = await renewFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store });
    expect(record).toEqual({ v: 1, feeAccount: F, source: "prf-v1", index: 1 });
    expect(t.entries[1]!.config.fee).toBe(F);
    expect(t.calls).toEqual([
      { fn: "open", payer: "fee-account" },
      { fn: "approve", payer: "fee-account" },
    ]);
    expect(t.approved?.amount).toBe(50n * XLM);
  });

  it("has the Friendbot-funded submitter pay for a renewal F cannot afford, never the relayer", async () => {
    const { t, store } = enrolled(entryFor(F, { expires: 900 }), XLM + XLM / 2n);
    await renewFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store });
    expect(t.calls.map((c) => c.payer)).toEqual(["classic", "classic"]);
  });

  it("approves again on a renewal when an allowance already large enough ends before the new entry does", async () => {
    const { t, store } = enrolled(entryFor(F, { closed: true }), 4n * XLM);
    t.allowance = 50n * XLM;
    t.allowanceExpires = 50_000;
    await renewFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store });
    expect(t.calls.map((c) => c.fn)).toEqual(["open", "approve"]);
    expect(t.approved).toEqual({ amount: 50n * XLM, expiration: t.entries[1]!.config.expires });
  });

  it("adopts the entry a renewal already opened when it is retried, opening nothing more", async () => {
    const { t, store } = enrolled(entryFor(F, { spent: 50n * XLM }), 4n * XLM);
    t.dropApprove = true;
    await expect(renewFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store })).rejects.toThrow(/allowance did not reach/);
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)?.index).toBe(0);

    t.dropApprove = false;
    const record = await renewFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store });
    expect(record.index).toBe(1);
    expect(t.entries).toHaveLength(2);
    expect(t.calls.map((c) => c.fn)).toEqual(["open", "approve", "approve"]);
    expect(t.approved?.amount).toBe(50n * XLM);
    expect(t.allowance).toBe(50n * XLM);
  });

  it("opens the next entry once what is left of the cap is too little for any refill", async () => {
    const { t, store } = enrolled(entryFor(F, { spent: 48n * XLM }), 4n * XLM);
    const record = await renewFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store });
    expect(record.index).toBe(1);
    expect(t.calls.map((c) => c.fn)).toEqual(["open", "approve"]);
    expect(t.approved?.amount).toBe(50n * XLM);
  });

  it("refuses to renew an entry a refill still fits in", async () => {
    const { t, store } = enrolled(entryFor(F, { spent: 46n * XLM }), 4n * XLM);
    await expect(renewFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store })).rejects.toThrow(/still live/);
    expect(t.calls).toEqual([]);
  });

  it("opens the next entry once the refill F needs no longer fits what is left of the cap", async () => {
    const { t, store } = enrolled(entryFor(F, { spent: 4695n * (XLM / 100n) }), 19n * (XLM / 10n));
    const view = await readFeeAccountView(ACCOUNT, PASSKEY, t.chain, store);
    expect(view.entry?.state).toBe("cap-spent");
    expect(feeActions(view)).toEqual(["renew", "close"]);
    const record = await renewFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store });
    expect(record.index).toBe(1);
    expect(t.calls.map((c) => c.fn)).toEqual(["open", "approve"]);
    expect(t.approved?.amount).toBe(50n * XLM);
  });

  it("keeps an entry live while F is at or above low, whatever refill it would need below it", async () => {
    const { t, store } = enrolled(entryFor(F, { spent: 4695n * (XLM / 100n) }), 25n * (XLM / 10n));
    const view = await readFeeAccountView(ACCOUNT, PASSKEY, t.chain, store);
    expect(view.entry?.state).toBe("live");
    expect(feeActions(view)).toEqual(["close"]);
    await expect(renewFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store })).rejects.toThrow(/still live/);
  });

  it("keeps an entry live while the refill F needs still fits what is left of the cap", async () => {
    const { t, store } = enrolled(entryFor(F, { spent: 4695n * (XLM / 100n) }), 195n * (XLM / 100n));
    const view = await readFeeAccountView(ACCOUNT, PASSKEY, t.chain, store);
    expect(view.entry?.state).toBe("live");
    await expect(renewFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store })).rejects.toThrow(/still live/);
    expect(t.calls).toEqual([]);
  });

  it("refuses to renew a live entry", async () => {
    const { t, store } = enrolled(entryFor(F), 4n * XLM);
    await expect(renewFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store })).rejects.toThrow(/still live/);
    expect(t.calls).toEqual([]);
  });

  it("closes the entry on chain, then forgets the record so the account uses the build's path", async () => {
    const { t, store } = enrolled(entryFor(F), 4n * XLM);
    await closeFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store });
    expect(t.calls).toEqual([{ fn: "close", payer: "fee-account" }]);
    expect(t.entries[0]!.closed).toBe(true);
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)).toBeNull();
  });

  it("sends nothing for an entry that already reads closed, and forgets the record", async () => {
    const { t, store } = enrolled(entryFor(F, { closed: true }), 4n * XLM);
    t.feeAccountFails = new FeeKeyUnavailable("This passkey gave no key for the fee account, so nothing was sent.");
    const view = await readFeeAccountView(ACCOUNT, PASSKEY, t.chain, store);
    expect(view.entry?.state).toBe("closed");
    expect(feeActions(view)).toEqual(["renew", "close"]);
    await closeFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store });
    expect(t.calls).toEqual([]);
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)).toBeNull();
  });

  it("pays for the close from this browser's submitter when F's key cannot be produced here", async () => {
    const { t, store } = enrolled(entryFor(F), 4n * XLM);
    t.feeAccountFails = new FeeKeyUnavailable("This passkey gave no key for the fee account, so nothing was sent.");
    await closeFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store });
    expect(t.calls).toEqual([
      { fn: "close", payer: "fee-account" },
      { fn: "close", payer: "classic" },
    ]);
    expect(t.entries[0]!.closed).toBe(true);
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)).toBeNull();
  });

  it("does not close a second time, and stays enrolled, when the close fails for another reason", async () => {
    const { t, store } = enrolled(entryFor(F), 4n * XLM);
    t.feeAccountFails = new Error("The passkey prompt was closed.");
    await expect(closeFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store })).rejects.toThrow(/prompt was closed/);
    expect(t.calls).toEqual([{ fn: "close", payer: "fee-account" }]);
    expect(t.entries[0]!.closed).toBe(false);
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)).not.toBeNull();
  });

  it("sends the account what F holds above its reserve and one call once the entry is closed", async () => {
    const { t, store } = enrolled(entryFor(F), 4n * XLM);
    const result = await closeFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store });
    const swept = 4n * XLM - FEE_ACCOUNT_RESERVE - BUDGET_CALL_FEE;
    expect(result).toEqual({ swept });
    expect(t.transfers).toEqual([{ from: F, to: ACCOUNT, amount: swept, after: 1 }]);
    expect(t.calls).toEqual([{ fn: "close", payer: "fee-account" }]);
  });

  it("sweeps F for an entry that already reads closed, without closing it again", async () => {
    const { t, store } = enrolled(entryFor(F, { closed: true }), 3n * XLM);
    const result = await closeFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store });
    expect(t.calls).toEqual([]);
    expect(result.swept).toBe(3n * XLM - FEE_ACCOUNT_RESERVE - BUDGET_CALL_FEE);
  });

  it("sweeps with the key this browser keeps for a derived F, without asking the passkey", async () => {
    const { t, store } = enrolled(entryFor(F), 4n * XLM);
    feeAccount.keepFeeKeypair(ACCOUNT, PASSKEY, feeAccount.deriveFeeKeypair(PRF), store);
    let asked = 0;
    const result = await closeFeeBudget(ACCOUNT, PASSKEY, {
      chain: t.chain,
      readPrf: async () => {
        asked++;
        return null;
      },
      store,
    });
    expect(asked).toBe(0);
    expect(result.swept).toBe(4n * XLM - FEE_ACCOUNT_RESERVE - BUDGET_CALL_FEE);
    expect(t.calls).toEqual([{ fn: "close", payer: "fee-account" }]);
  });

  it("closes and forgets without sweeping where this browser has no key for F", async () => {
    const { t, store } = enrolled(entryFor(F), 4n * XLM);
    t.noFeeKey = true;
    const result = await closeFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => null, store });
    expect(result).toEqual({ swept: null });
    expect(t.calls).toEqual([{ fn: "close", payer: "classic" }]);
    expect(t.transfers).toEqual([]);
    expect(t.entries[0]!.closed).toBe(true);
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)).toBeNull();
  });

  it("changes nothing on chain or here when the passkey prompt for F's key is cancelled", async () => {
    const { t, store } = enrolled(entryFor(F), 4n * XLM);
    const readPrf = async (): Promise<Uint8Array | null> => {
      throw new Error("The passkey prompt was cancelled.");
    };
    await expect(closeFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, readPrf, store })).rejects.toThrow(/cancelled/);
    expect(t.calls).toEqual([]);
    expect(t.transfers).toEqual([]);
    expect(t.entries[0]!.closed).toBe(false);
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)).toEqual(
      feeAccount.feeAccountRecord(F, "prf-v1", 0),
    );
  });

  it("does not sweep with, or keep, a browser key that is not F's", async () => {
    const t = fakeChain({ balances: { [F]: 4n * XLM }, entries: [entryFor(F)] });
    const store = memStore();
    feeAccount.saveFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, feeAccount.feeAccountRecord(F, "local", 0), store);
    const before = store.size();
    t.noFeeKey = true;
    const result = await closeFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store });
    expect(result).toEqual({ swept: null });
    expect(t.calls).toEqual([{ fn: "close", payer: "classic" }]);
    expect(t.transfers).toEqual([]);
    expect(store.size()).toBe(before - 1);
  });

  it("refuses to renew or close where the account is not enrolled here", async () => {
    const t = fakeChain();
    await expect(renewFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store: memStore() })).rejects.toThrow(/not turned on/);
    await expect(closeFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store: memStore() })).rejects.toThrow(/not turned on/);
  });
});

describe("the allowance's ledger entry", () => {
  it("is keyed as the stellar-asset contract's temporary Allowance(from, spender) on the native token", () => {
    const key = xdr.expectUnionVariant(allowanceLedgerKey(ACCOUNT), "contractData").contractData;
    expect(Address.fromScAddress(key.contract).toString()).toBe(NATIVE_SAC_ID);
    expect(key.durability).toBe(xdr.ContractDataDurability.temporary);
    expect(scValToNative(key.key)).toEqual(["Allowance", { from: ACCOUNT, spender: FEE_BUDGET_CONTRACT }]);
  });

  it("reads its amount and the last ledger it lasts", () => {
    const val = nativeToScVal(
      { amount: 50n * XLM, live_until_ledger: 3_111_399 },
      { type: { amount: ["symbol", "i128"], live_until_ledger: ["symbol", "u32"] } },
    );
    expect(decodeAllowance(val)).toEqual({ amount: 50n * XLM, expirationLedger: 3_111_399 });
  });
});

describe("the Fees page's view", () => {
  it("reads the record, F's balance and the entry's state", async () => {
    const t = fakeChain({ balances: { [F]: 3n * XLM }, entries: [entryFor(F, { spent: 12n * XLM })] });
    const store = memStore();
    expect(feeActions(await readFeeAccountView(ACCOUNT, PASSKEY, t.chain, store))).toEqual(["turn-on"]);
    feeAccount.saveFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, feeAccount.feeAccountRecord(F, "prf-v1", null), store);
    expect(feeActions(await readFeeAccountView(ACCOUNT, PASSKEY, t.chain, store))).toEqual(["finish"]);
    feeAccount.saveFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, feeAccount.feeAccountRecord(F, "prf-v1", 0), store);
    const view = await readFeeAccountView(ACCOUNT, PASSKEY, t.chain, store);
    expect(view).toMatchObject({ balance: 3n * XLM, entry: { index: 0, state: "live" }, ledger: 1000 });
    expect(feeActions(view)).toEqual(["close"]);
  });

  it("offers turning on, as not enrolled, where the record is the one kept for the previous fee-budget instance", async () => {
    const t = fakeChain({ balances: { [F]: 3n * XLM } });
    const store = memStore();
    store.setItem(
      nidoKey(`fee-account:${ACCOUNT}:${PASSKEY}`),
      JSON.stringify({ v: 1, feeAccount: F, source: "prf-v1", index: 0 }),
    );
    const view = await readFeeAccountView(ACCOUNT, PASSKEY, t.chain, store);
    expect(view).toMatchObject({ record: null, entry: null });
    expect(feeActions(view)).toEqual(["turn-on"]);
    await expect(closeFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store })).rejects.toThrow(/not turned on/);

    const record = await enrollFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store });
    expect(record).toMatchObject({ feeAccount: F, index: 0 });
    expect(t.calls.map((c) => c.fn)).toEqual(["open", "approve"]);
    expect(feeActions(await readFeeAccountView(ACCOUNT, PASSKEY, t.chain, store))).toEqual(["close"]);
  });

  it("offers renewal for an entry no refill fits in, though its cap is not spent to the last stroop", async () => {
    const t = fakeChain({ balances: { [F]: 3n * XLM }, entries: [entryFor(F, { spent: 48n * XLM })] });
    const store = memStore();
    feeAccount.saveFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, feeAccount.feeAccountRecord(F, "prf-v1", 0), store);
    const view = await readFeeAccountView(ACCOUNT, PASSKEY, t.chain, store);
    expect(view.entry?.state).toBe("cap-spent");
    expect(feeActions(view)).toEqual(["renew", "close"]);
    expect(budgetState(entryFor(F, { spent: 46n * XLM }), 1000, null)).toBe("live");
  });

  it("does not adopt an entry no refill fits in when turning on", async () => {
    const t = fakeChain({ balances: { [F]: 4n * XLM }, entries: [entryFor(F, { spent: 48n * XLM })] });
    const record = await enrollFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store: memStore() });
    expect(record.index).toBe(1);
    expect(t.approved?.amount).toBe(50n * XLM);
  });

  it("names each entry state and what the page offers for it", () => {
    expect(budgetState(entryFor(F), 1000, null)).toBe("live");
    expect(budgetState(entryFor(F, { closed: true }), 1000, null)).toBe("closed");
    expect(budgetState(entryFor(F, { expires: 999 }), 1000, null)).toBe("expired");
    expect(budgetState(entryFor(F, { spent: 50n * XLM }), 1000, null)).toBe("cap-spent");
    const view = (state: "closed" | "expired") => ({
      record: feeAccount.feeAccountRecord(F, "prf-v1", 0),
      balance: XLM,
      entry: { index: 0, status: entryFor(F), state },
      ledger: 1000,
      toMove: 0,
    });
    expect(feeActions(view("closed"))).toEqual(["renew", "close"]);
    expect(feeActions(view("expired"))).toEqual(["renew", "close"]);
  });

  it("chooses F to pay for a budget call only above its reserve, headroom and the call's fee", () => {
    expect(budgetCallPayer(null)).toBe("classic");
    expect(budgetCallPayer(XLM + XLM / 20n + XLM)).toBe("fee-account");
    expect(budgetCallPayer(XLM + XLM / 20n + XLM - 1n)).toBe("classic");
  });

  it("formats XLM and dates a ledger", () => {
    expect(formatXlm(12_500_000n)).toBe("1.25");
    expect(formatXlm(50n * XLM)).toBe("50");
    expect(formatXlm(1n)).toBe("0.0000001");
    expect(ledgerDate(1720, 1000, 0).getTime()).toBe(720 * 5_000);
  });
});

describe("moving the fee account after a recovery", () => {
  const OLD = Keypair.random().publicKey();
  const OTHER = Keypair.random().publicKey();

  it("counts every entry of another fee account that can still be refilled, used up or not", () => {
    const entries = [
      entryFor(OLD),
      entryFor(OLD, { spent: 49n * XLM }),
      entryFor(OLD, { closed: true }),
      entryFor(OLD, { expires: 999 }),
      entryFor(F),
    ];
    expect(replacedEntries(entries, F, 1000, 5)).toEqual([0, 1]);
    // Before the new fee account is known, every live entry is the old one's.
    expect(replacedEntries(entries, null, 1000, 5)).toEqual([0, 1, 4]);
  });

  it("leaves out an entry opened after the account had the marked number of entries", () => {
    const entries = [entryFor(OLD), entryFor(OTHER)];
    expect(replacedEntries(entries, F, 1000, 1)).toEqual([0]);
    expect(replacedEntries(entries, F, 1000, 2)).toEqual([0, 1]);
  });

  it("counts and closes an entry opened before the recovery however late it expires", async () => {
    const store = memStore();
    const c = fakeChain({ entries: [entryFor(OLD, { expires: 1000 + 2 * 3_110_399 })] });
    expect(await feeAccountToMove(ACCOUNT, c.chain, store)).toBe(true);
    expect((await readFeeAccountView(ACCOUNT, PASSKEY, c.chain, store)).toMove).toBe(1);
    await moveFeeAccount(ACCOUNT, PASSKEY, { chain: c.chain, readPrf: async () => PRF, store });
    expect(c.entries.map((e) => e.closed)).toEqual([true, false]);
  });

  it("has the new passkey's F send the account its surplus before closing the replaced entries", async () => {
    const store = memStore();
    const c = fakeChain({ entries: [entryFor(OLD)] });
    expect(await feeAccountToMove(ACCOUNT, c.chain, store)).toBe(true);
    await moveFeeAccount(ACCOUNT, PASSKEY, { chain: c.chain, readPrf: async () => PRF, store });
    expect(c.funded).toEqual([F]);
    expect(c.transfers).toEqual([{ from: F, to: ACCOUNT, amount: 10_000n * XLM - FEE_ACCOUNT_KEEPS, after: 0 }]);
    expect(c.calls.map((x) => x.fn)).toEqual(["close", "open", "approve"]);
    expect(c.calls.every((x) => x.payer === F)).toBe(true);
  });

  it("marks the move with the account's entry count only when the recovered account has an entry to move", async () => {
    const store = memStore();
    const c = fakeChain({ ledger: 1234, entries: [entryFor(OLD, { closed: true }), entryFor(OLD, { expires: 999 })] });
    expect(await feeAccountToMove(ACCOUNT, c.chain, store)).toBe(false);
    expect(feeAccountMoveCount(ACCOUNT, store)).toBeNull();

    c.entries.push(entryFor(OLD));
    expect(await feeAccountToMove(ACCOUNT, c.chain, store)).toBe(true);
    expect(feeAccountMoveCount(ACCOUNT, store)).toBe(3);

    c.entries[2]!.closed = true;
    expect(await feeAccountToMove(ACCOUNT, c.chain, store)).toBe(false);
    expect(feeAccountMoveCount(ACCOUNT, store)).toBeNull();
  });

  it("has the move pending while the read at completion has not returned", async () => {
    const store = memStore();
    const c = fakeChain({ entries: [entryFor(OLD)] });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const entries = c.chain.entries;
    const slow: FeeChain = { ...c.chain, entries: async (a) => (await held, entries(a)) };
    const reading = feeAccountToMove(ACCOUNT, slow, store);
    // The page is left here: the Fees page still offers the move.
    expect(feeActions(await readFeeAccountView(ACCOUNT, PASSKEY, c.chain, store))).toEqual(["move"]);
    release();
    expect(await reading).toBe(true);
    expect(feeAccountMoveCount(ACCOUNT, store)).toBe(1);
  });

  it("still offers the move on the Fees page when the read at completion fails", async () => {
    const store = memStore();
    const c = fakeChain({ entries: [entryFor(OLD)] });
    const down: FeeChain = { ...c.chain, latestLedger: async () => Promise.reject(new Error("rpc down")) };
    expect(await feeAccountToMove(ACCOUNT, down, store)).toBe(true);
    expect(feeActions(await readFeeAccountView(ACCOUNT, PASSKEY, c.chain, store))).toEqual(["move"]);
  });

  it("neither counts nor closes an entry another passkey's fee account opened after the recovery", async () => {
    const store = memStore();
    const c = fakeChain({ entries: [entryFor(OLD)] });
    await feeAccountToMove(ACCOUNT, c.chain, store);
    // Later, another device's passkey without PRF turns on its own fee account.
    const other = await enrollFeeAccount(ACCOUNT, "cd".repeat(32), { chain: c.chain, readPrf: async () => null, store: memStore() });
    expect(other.index).toBe(1);
    c.calls.length = 0;

    expect((await readFeeAccountView(ACCOUNT, PASSKEY, c.chain, store)).toMove).toBe(1);
    await moveFeeAccount(ACCOUNT, PASSKEY, { chain: c.chain, readPrf: async () => PRF, store });
    expect(c.calls.filter((x) => x.fn === "close")).toHaveLength(1);
    expect(c.entries.map((e) => e.closed)).toEqual([true, false, false]);

    // Once the old entry is closed, the other device's entry is never offered.
    markFeeAccountMove(ACCOUNT, 1, store);
    const view = await readFeeAccountView(ACCOUNT, PASSKEY, c.chain, store);
    expect(view.toMove).toBe(0);
    expect(feeActions(view)).toEqual(["close"]);
  });

  it("ends the pending move once turning on completes", async () => {
    const store = memStore();
    const c = fakeChain({ entries: [entryFor(OLD, { closed: true })] });
    markFeeAccountMove(ACCOUNT, 1, store);
    await enrollFeeAccount(ACCOUNT, PASSKEY, { chain: c.chain, readPrf: async () => PRF, store });
    expect(feeAccountMoveCount(ACCOUNT, store)).toBeNull();
  });

  it("refuses to move where no move is pending", async () => {
    const c = fakeChain({ entries: [entryFor(OLD)] });
    await expect(
      moveFeeAccount(ACCOUNT, PASSKEY, { chain: c.chain, readPrf: async () => PRF, store: memStore() }),
    ).rejects.toThrow(/no move pending/);
    expect(c.calls).toEqual([]);
  });

  it("keeps an enrolled passkey enrolled when a close of its move does not reach the chain", async () => {
    const c = fakeChain({ entries: [entryFor(OLD), entryFor(F)], balances: { [F]: 10_000n * XLM } });
    const execute = c.chain.execute;
    c.chain.execute = async (account, call, payer) => (call.fn === "close" ? undefined : execute(account, call, payer));
    const store = memStore();
    feeAccount.saveFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, feeAccount.feeAccountRecord(F, "prf-v1", 1), store);
    markFeeAccountMove(ACCOUNT, 2, store);
    await expect(
      moveFeeAccount(ACCOUNT, PASSKEY, { chain: c.chain, readPrf: async () => PRF, store }),
    ).rejects.toThrow(/not closed/);
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)?.index).toBe(1);
  });

  it("closes the replaced passkey's entries first, then opens and approves one for the new fee account", async () => {
    const c = fakeChain({ entries: [entryFor(OLD, { spent: 3n * XLM }), entryFor(OLD, { closed: true }), entryFor(OTHER)] });
    const store = memStore();
    markFeeAccountMove(ACCOUNT, 3, store);
    const steps: EnrollStep[] = [];
    const record = await moveFeeAccount(ACCOUNT, PASSKEY, {
      chain: c.chain,
      readPrf: async () => PRF,
      store,
      onStep: (s) => steps.push(s),
    });

    expect(c.calls.map((x) => x.fn)).toEqual(["close", "close", "open", "approve"]);
    expect(c.entries.map((e) => e.closed)).toEqual([true, true, true, false]);
    expect(record).toMatchObject({ feeAccount: F, index: 3 });
    // Only the new entry stays live, so the allowance covers its cap alone.
    expect(c.allowance).toBe(50n * XLM);
    expect(steps).toEqual(["key", "fund", "close", "close", "open", "approve", "grant", "done"]);
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)?.index).toBe(3);
    expect(feeAccountMoveCount(ACCOUNT, store)).toBeNull();
  });

  it("finishes a move that stopped after its open landed without opening another", async () => {
    const c = fakeChain({ entries: [entryFor(OLD), entryFor(F)], balances: { [F]: 10_000n * XLM } });
    const store = memStore();
    markFeeAccountMove(ACCOUNT, 1, store);
    const record = await moveFeeAccount(ACCOUNT, PASSKEY, { chain: c.chain, readPrf: async () => PRF, store });
    expect(c.calls.map((x) => x.fn)).toEqual(["close", "approve"]);
    expect(c.calls.every((x) => x.payer === F)).toBe(true);
    expect(record.index).toBe(1);
  });

  it("opens nothing and keeps the move pending when a close does not reach the chain", async () => {
    const c = fakeChain({ entries: [entryFor(OLD)] });
    const execute = c.chain.execute;
    c.chain.execute = async (account, call, payer) => (call.fn === "close" ? undefined : execute(account, call, payer));
    const store = memStore();
    markFeeAccountMove(ACCOUNT, 1, store);
    await expect(
      moveFeeAccount(ACCOUNT, PASSKEY, { chain: c.chain, readPrf: async () => PRF, store }),
    ).rejects.toThrow(/not closed/);
    expect(c.calls.map((x) => x.fn)).toEqual([]);
    expect(c.entries).toHaveLength(1);
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)?.index).toBeNull();
    expect(feeAccountMoveCount(ACCOUNT, store)).toBe(1);
  });

  it("offers the move on the Fees page only while a recovered account has entries to move", async () => {
    const store = memStore();
    const c = fakeChain({ entries: [entryFor(OLD)] });
    expect((await readFeeAccountView(ACCOUNT, PASSKEY, c.chain, store)).toMove).toBe(0);
    markFeeAccountMove(ACCOUNT, 1, store);
    const pending = await readFeeAccountView(ACCOUNT, PASSKEY, c.chain, store);
    expect(pending.toMove).toBe(1);
    expect(feeActions(pending)).toEqual(["move"]);
    c.entries[0]!.closed = true;
    const moved = await readFeeAccountView(ACCOUNT, PASSKEY, c.chain, store);
    expect(moved.toMove).toBe(0);
    expect(feeActions(moved)).toEqual(["turn-on"]);
    // A read that finds nothing left ends the move: a later entry is not offered.
    expect(feeAccountMoveCount(ACCOUNT, store)).toBeNull();
    c.entries.push(entryFor(OTHER));
    expect((await readFeeAccountView(ACCOUNT, PASSKEY, c.chain, store)).toMove).toBe(0);
  });

  it.each([
    ["the previous instance", `fee-account-move:${PREVIOUS_BUDGETS}:${ACCOUNT}`],
    ["the account alone", `fee-account-move:${ACCOUNT}`],
  ])("leaves the pinned instance's entries alone when a move was marked under %s", async (_name, rest) => {
    for (const mark of ["1", "Infinity"]) {
      const store = memStore();
      store.setItem(nidoKey(rest), mark);
      const c = fakeChain({ entries: [entryFor(OTHER)] });

      expect(feeAccountMoveCount(ACCOUNT, store)).toBeNull();
      const view = await readFeeAccountView(ACCOUNT, PASSKEY, c.chain, store);
      expect(view.toMove).toBe(0);
      expect(feeActions(view)).toEqual(["turn-on"]);
      await expect(
        moveFeeAccount(ACCOUNT, PASSKEY, { chain: c.chain, readPrf: async () => PRF, store }),
      ).rejects.toThrow(/no move pending/);
      expect(c.calls).toEqual([]);
      expect(c.entries.map((e) => e.closed)).toEqual([false]);
    }
  });
});

describe("the fee account's grant to the account (nido#469)", () => {
  const OLD = Keypair.random().publicKey();
  const OLD2 = Keypair.random().publicKey();
  const enroll = (c: ReturnType<typeof fakeChain>, store = memStore()) =>
    enrollFeeAccount(ACCOUNT, PASSKEY, { chain: c.chain, readPrf: async () => PRF, store });
  const move = (c: ReturnType<typeof fakeChain>, count: number, steps: EnrollStep[] = []) => {
    const store = memStore();
    markFeeAccountMove(ACCOUNT, count, store);
    return moveFeeAccount(ACCOUNT, PASSKEY, { chain: c.chain, readPrf: async () => PRF, store, onStep: (s) => steps.push(s) });
  };

  it("has F grant the account all of its XLM for as long as the network allows, once the entry is approved", async () => {
    const c = fakeChain();
    await enroll(c);
    expect(c.grants.get(F)).toEqual({ amount: FEE_GRANT_AMOUNT, expires: 1000 + 3_110_399 });
  });

  it("grants nothing again where F's grant already lasts as long as its entry", async () => {
    const c = fakeChain({ entries: [entryFor(F)], balances: { [F]: 10_000n * XLM } });
    c.grants.set(F, { amount: FEE_GRANT_AMOUNT, expires: 50_000 });
    c.allowance = 50n * XLM;
    c.allowanceExpires = 50_000;
    await enroll(c);
    expect(c.grants.get(F)).toEqual({ amount: FEE_GRANT_AMOUNT, expires: 50_000 });
  });

  it("waits for F's grant when the first reads after it miss it", async () => {
    const c = fakeChain();
    c.staleGrantReads = 3;
    await enroll(c);
    expect(c.grants.get(F)?.amount).toBe(FEE_GRANT_AMOUNT);
    expect(c.staleGrantReads).toBe(0);
  });

  it("does not mark the account enrolled when F's grant does not reach the chain", async () => {
    const c = fakeChain();
    c.dropGrant = true;
    const store = memStore();
    await expect(enroll(c, store)).rejects.toThrow(/grant to your Nido did not reach the chain/);
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)?.index).toBeNull();
  });

  it("takes back a replaced F's XLM above its reserve into the new F, which sends the account what it does not keep", async () => {
    const c = fakeChain({ entries: [entryFor(OLD)], balances: { [OLD]: 6n * XLM } });
    c.grants.set(OLD, { amount: FEE_GRANT_AMOUNT, expires: 50_000 });
    const steps: EnrollStep[] = [];
    await move(c, 1, steps);
    expect(c.reclaimed).toEqual([{ from: OLD, to: F, amount: 6n * XLM - FEE_ACCOUNT_RESERVE }]);
    expect(c.balances.get(OLD)).toBe(FEE_ACCOUNT_RESERVE);
    expect(c.calls.map((x) => x.fn)).toEqual(["close", "transfer_from", "open", "approve"]);
    expect(steps).toEqual(["key", "fund", "close", "reclaim", "open", "approve", "grant", "done"]);
    // What was taken back goes on to the account; the new F keeps what it always does.
    expect(c.transfers.at(-1)).toMatchObject({ from: F, to: ACCOUNT, amount: 5n * XLM });
    expect(c.balances.get(F)).toBe(FEE_ACCOUNT_KEEPS);
    // The new F grants the account its own.
    expect(c.grants.get(F)?.amount).toBe(FEE_GRANT_AMOUNT);
  });

  it("takes back every replaced F's XLM, an F whose entry an earlier attempt already closed among them", async () => {
    const c = fakeChain({
      entries: [entryFor(OLD, { closed: true }), entryFor(OLD2)],
      balances: { [OLD]: 3n * XLM, [OLD2]: 4n * XLM },
    });
    c.grants.set(OLD, { amount: FEE_GRANT_AMOUNT, expires: 50_000 });
    c.grants.set(OLD2, { amount: FEE_GRANT_AMOUNT, expires: 50_000 });
    await move(c, 2);
    expect(c.reclaimed.map((r) => [r.from, r.amount])).toEqual([
      [OLD, 2n * XLM],
      [OLD2, 3n * XLM],
    ]);
  });

  it("leaves a replaced F that never granted the account anything, or whose grant ended, as it is", async () => {
    const c = fakeChain({ entries: [entryFor(OLD), entryFor(OLD2)], balances: { [OLD]: 6n * XLM, [OLD2]: 6n * XLM } });
    c.grants.set(OLD2, { amount: FEE_GRANT_AMOUNT, expires: 999 });
    const steps: EnrollStep[] = [];
    await move(c, 2, steps);
    expect(c.reclaimed).toEqual([]);
    expect(steps).not.toContain("reclaim");
    expect(c.balances.get(OLD)).toBe(6n * XLM);
  });

  it("reclaims nothing below RECLAIM_MINIMUM, from an F that does not exist, or past what the grant still allows", async () => {
    const c = fakeChain({ balances: { [OLD]: FEE_ACCOUNT_RESERVE + RECLAIM_MINIMUM - 1n, [OLD2]: 9n * XLM } });
    c.grants.set(OLD, { amount: FEE_GRANT_AMOUNT, expires: 50_000 });
    c.grants.set(OLD2, { amount: 2n * XLM, expires: 50_000 });
    expect(await reclaimable(ACCOUNT, OLD, c.chain)).toBe(0n);
    expect(await reclaimable(ACCOUNT, Keypair.random().publicKey(), c.chain)).toBe(0n);
    expect(await reclaimable(ACCOUNT, OLD2, c.chain)).toBe(2n * XLM);
  });

  it("names each replaced F once, among the entries open when the recovery completed, never the new F", () => {
    const entries = [entryFor(OLD), entryFor(OLD, { closed: true }), entryFor(F), entryFor(OLD2)];
    expect(replacedFeeAccounts(entries, F, 4)).toEqual([OLD, OLD2]);
    expect(replacedFeeAccounts(entries, F, 3)).toEqual([OLD]);
  });
});
