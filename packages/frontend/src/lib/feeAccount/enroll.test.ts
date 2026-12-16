import { describe, expect, it } from "vitest";
import { Address, Keypair, StrKey, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { feeAccount, nidoKey } from "@nidohq/passkey-sdk";
import { FeeKeyUnavailable } from "./account";
import { allowanceLedgerKey, decodeAllowance, type FeeChain, type Payer } from "./chain";
import {
  budgetCallPayer,
  budgetState,
  enrollFeeAccount,
  feeAccountMoveCount,
  enrollPrf,
  ledgerDate,
  markFeeAccountMove,
  moveFeeAccount,
  closeFeeBudget,
  readFeeAccountView,
  renewFeeBudget,
  replacedEntries,
  type EnrollStep,
} from "./enroll";
import { FEE_BUDGET_CONTRACT, FEE_BUDGET_TESTNET } from "./config";
import { feeAccountToMove } from "./recovery";
import { NATIVE_SAC_ID } from "../network";
import { setBrowserTry } from "../pqKey/prf";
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
  };
}

interface Call {
  fn: string;
  payer: string;
}

/** An in-memory chain: the account's entries and allowance, G balances. */
function fakeChain(opts: { ledger?: number; balances?: Record<string, bigint>; entries?: feeAccount.BudgetStatus[] } = {}) {
  const state = {
    ledger: opts.ledger ?? 1000,
    balances: new Map(Object.entries(opts.balances ?? {})),
    entries: [...(opts.entries ?? [])],
    allowance: 0n,
    allowanceExpires: 0,
    calls: [] as Call[],
    funded: [] as string[],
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
    execute: async (account, call, payer): Promise<xdr.ScVal | undefined> => {
      expect(account).toBe(ACCOUNT);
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
      if (call.fn === "close") {
        state.entries[Number(scValToNative(call.fnArgs[1]!))]!.closed = true;
        return undefined;
      }
      throw new Error(`unexpected ${call.fn}`);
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
    expect(steps).toEqual(["key", "fund", "open", "approve", "done"]);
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
    await closeFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store });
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
    await closeFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store });
    expect(t.calls).toEqual([]);
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)).toBeNull();
  });

  it("pays for the close from this browser's submitter when F's key cannot be produced here", async () => {
    const { t, store } = enrolled(entryFor(F), 4n * XLM);
    t.feeAccountFails = new FeeKeyUnavailable("This passkey gave no key for the fee account, so nothing was sent.");
    await closeFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store });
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
    await expect(closeFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store })).rejects.toThrow(/prompt was closed/);
    expect(t.calls).toEqual([{ fn: "close", payer: "fee-account" }]);
    expect(t.entries[0]!.closed).toBe(false);
    expect(feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, store)).not.toBeNull();
  });

  it("refuses to renew or close where the account is not enrolled here", async () => {
    const t = fakeChain();
    await expect(renewFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store: memStore() })).rejects.toThrow(/not turned on/);
    await expect(closeFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store: memStore() })).rejects.toThrow(/not turned on/);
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
    await expect(closeFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store })).rejects.toThrow(/not turned on/);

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
    expect(steps).toEqual(["key", "fund", "close", "close", "open", "approve", "done"]);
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
