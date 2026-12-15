import { describe, expect, it } from "vitest";
import { Address, Keypair, StrKey, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { feeAccount } from "@nidohq/passkey-sdk";
import { allowanceLedgerKey, decodeAllowance, type FeeChain, type Payer } from "./chain";
import {
  budgetCallPayer,
  budgetState,
  enrollFeeAccount,
  feeAccountMovePending,
  ledgerDate,
  markFeeAccountMove,
  moveFeeAccount,
  pauseFeeBudget,
  readFeeAccountView,
  renewFeeBudget,
  replacedEntries,
  type EnrollStep,
} from "./enroll";
import { FEE_BUDGET_CONTRACT, FEE_BUDGET_TESTNET } from "./config";
import { NATIVE_SAC_ID } from "../network";
import { feeActions, formatXlm } from "./text";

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
      if (payer instanceof Keypair) {
        state.balances.set(payer.publicKey(), state.balances.get(payer.publicKey())! - state.callCost);
      }
      if (call.fn === "open") {
        expect(call.target).toBe(FEE_BUDGET_CONTRACT);
        const config = feeAccount.configFromNative(scValToNative(call.fnArgs[0]!));
        state.entries.push({ config: state.tamper ? state.tamper(config) : config, spent: 0n, paused: false });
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
      if (call.fn === "pause") {
        state.entries[Number(scValToNative(call.fnArgs[1]!))]!.paused = true;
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
    paused: over.paused ?? false,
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
    expect(feeAccount.loadFeeAccountRecord(ACCOUNT, PASSKEY, store)).toEqual(record);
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
      const t = fakeChain({ balances: { [F]: balance }, entries: [entryFor(F, { paused: true })] });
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
    const t = fakeChain({ balances: { [F]: 5n * XLM }, entries: [entryFor(F, { paused: true })] });
    t.allowance = 50n * XLM;
    t.allowanceExpires = 50_000;
    await enrollFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store: memStore() });
    expect(t.calls.map((c) => c.fn)).toEqual(["open", "approve"]);
    expect(t.approved).toEqual({ amount: 50n * XLM, expiration: t.entries[1]!.config.expires });
    expect(t.entries[1]!.config.expires).toBe(1000 + 3_110_399);
  });

  it("approves with the entry's expiration when finishing after an approve that failed, though the amount is already allowed", async () => {
    const t = fakeChain({ balances: { [F]: 5n * XLM }, entries: [entryFor(F, { paused: true })] });
    t.allowance = 50n * XLM;
    t.allowanceExpires = 50_000;
    t.dropApprove = true;
    const store = memStore();
    const enroll = () => enrollFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store });
    await expect(enroll()).rejects.toThrow(/allowance did not reach the chain/);
    expect(feeAccount.loadFeeAccountRecord(ACCOUNT, PASSKEY, store)?.index).toBeNull();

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
    expect(feeAccount.loadFeeAccountRecord(ACCOUNT, PASSKEY, store)).toMatchObject({ feeAccount: F, index: null });
  });

  it("does not mark the account enrolled when the allowance does not reach the chain", async () => {
    const t = fakeChain();
    t.dropApprove = true;
    const store = memStore();
    await expect(
      enrollFeeAccount(ACCOUNT, PASSKEY, { chain: t.chain, readPrf: async () => PRF, store }),
    ).rejects.toThrow(/allowance did not reach the chain/);
    expect(feeAccount.loadFeeAccountRecord(ACCOUNT, PASSKEY, store)?.index).toBeNull();
  });
});

describe("renewFeeBudget and pauseFeeBudget", () => {
  function enrolled(entry: feeAccount.BudgetStatus, balance: bigint) {
    const t = fakeChain({ balances: { [F]: balance }, entries: [entry] });
    const store = memStore();
    feeAccount.saveFeeAccountRecord(ACCOUNT, PASSKEY, feeAccount.feeAccountRecord(F, "prf-v1", 0), store);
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
    const { t, store } = enrolled(entryFor(F, { paused: true }), 4n * XLM);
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
    expect(feeAccount.loadFeeAccountRecord(ACCOUNT, PASSKEY, store)?.index).toBe(0);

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
    expect(feeActions(view)).toEqual(["renew", "pause"]);
    const record = await renewFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store });
    expect(record.index).toBe(1);
    expect(t.calls.map((c) => c.fn)).toEqual(["open", "approve"]);
    expect(t.approved?.amount).toBe(50n * XLM);
  });

  it("keeps an entry live while F is at or above low, whatever refill it would need below it", async () => {
    const { t, store } = enrolled(entryFor(F, { spent: 4695n * (XLM / 100n) }), 25n * (XLM / 10n));
    const view = await readFeeAccountView(ACCOUNT, PASSKEY, t.chain, store);
    expect(view.entry?.state).toBe("live");
    expect(feeActions(view)).toEqual(["pause"]);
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

  it("pauses the entry on chain, then forgets the record so the account uses the build's path", async () => {
    const { t, store } = enrolled(entryFor(F), 4n * XLM);
    await pauseFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store });
    expect(t.calls).toEqual([{ fn: "pause", payer: "fee-account" }]);
    expect(t.entries[0]!.paused).toBe(true);
    expect(feeAccount.loadFeeAccountRecord(ACCOUNT, PASSKEY, store)).toBeNull();
  });

  it("refuses to renew or pause where the account is not enrolled here", async () => {
    const t = fakeChain();
    await expect(renewFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store: memStore() })).rejects.toThrow(/not turned on/);
    await expect(pauseFeeBudget(ACCOUNT, PASSKEY, { chain: t.chain, store: memStore() })).rejects.toThrow(/not turned on/);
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
    feeAccount.saveFeeAccountRecord(ACCOUNT, PASSKEY, feeAccount.feeAccountRecord(F, "prf-v1", null), store);
    expect(feeActions(await readFeeAccountView(ACCOUNT, PASSKEY, t.chain, store))).toEqual(["finish"]);
    feeAccount.saveFeeAccountRecord(ACCOUNT, PASSKEY, feeAccount.feeAccountRecord(F, "prf-v1", 0), store);
    const view = await readFeeAccountView(ACCOUNT, PASSKEY, t.chain, store);
    expect(view).toMatchObject({ balance: 3n * XLM, entry: { index: 0, state: "live" }, ledger: 1000 });
    expect(feeActions(view)).toEqual(["pause"]);
  });

  it("offers renewal for an entry no refill fits in, though its cap is not spent to the last stroop", async () => {
    const t = fakeChain({ balances: { [F]: 3n * XLM }, entries: [entryFor(F, { spent: 48n * XLM })] });
    const store = memStore();
    feeAccount.saveFeeAccountRecord(ACCOUNT, PASSKEY, feeAccount.feeAccountRecord(F, "prf-v1", 0), store);
    const view = await readFeeAccountView(ACCOUNT, PASSKEY, t.chain, store);
    expect(view.entry?.state).toBe("cap-spent");
    expect(feeActions(view)).toEqual(["renew", "pause"]);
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
    expect(budgetState(entryFor(F, { paused: true }), 1000, null)).toBe("paused");
    expect(budgetState(entryFor(F, { expires: 999 }), 1000, null)).toBe("expired");
    expect(budgetState(entryFor(F, { spent: 50n * XLM }), 1000, null)).toBe("cap-spent");
    const view = (state: "paused" | "expired") => ({
      record: feeAccount.feeAccountRecord(F, "prf-v1", 0),
      balance: XLM,
      entry: { index: 0, status: entryFor(F), state },
      ledger: 1000,
      toMove: 0,
    });
    expect(feeActions(view("paused"))).toEqual(["renew"]);
    expect(feeActions(view("expired"))).toEqual(["renew", "pause"]);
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
      entryFor(OLD, { paused: true }),
      entryFor(OLD, { expires: 999 }),
      entryFor(F),
    ];
    expect(replacedEntries(entries, F, 1000)).toEqual([0, 1]);
    // Before the new fee account is known, every live entry is the old one's.
    expect(replacedEntries(entries, null, 1000)).toEqual([0, 1, 4]);
  });

  it("pauses the replaced passkey's entries first, then opens and approves one for the new fee account", async () => {
    const c = fakeChain({ entries: [entryFor(OLD, { spent: 3n * XLM }), entryFor(OLD, { paused: true }), entryFor(OTHER)] });
    const store = memStore();
    markFeeAccountMove(ACCOUNT, store);
    const steps: EnrollStep[] = [];
    const record = await moveFeeAccount(ACCOUNT, PASSKEY, {
      chain: c.chain,
      readPrf: async () => PRF,
      store,
      onStep: (s) => steps.push(s),
    });

    expect(c.calls.map((x) => x.fn)).toEqual(["pause", "pause", "open", "approve"]);
    expect(c.entries.map((e) => e.paused)).toEqual([true, true, true, false]);
    expect(record).toMatchObject({ feeAccount: F, index: 3 });
    // Only the new entry stays live, so the allowance covers its cap alone.
    expect(c.allowance).toBe(50n * XLM);
    expect(steps).toEqual(["key", "fund", "pause", "pause", "open", "approve", "done"]);
    expect(feeAccount.loadFeeAccountRecord(ACCOUNT, PASSKEY, store)?.index).toBe(3);
    expect(feeAccountMovePending(ACCOUNT, store)).toBe(false);
  });

  it("finishes a move that stopped after its open landed without opening another", async () => {
    const c = fakeChain({ entries: [entryFor(OLD), entryFor(F)], balances: { [F]: 10_000n * XLM } });
    const store = memStore();
    markFeeAccountMove(ACCOUNT, store);
    const record = await moveFeeAccount(ACCOUNT, PASSKEY, { chain: c.chain, readPrf: async () => PRF, store });
    expect(c.calls.map((x) => x.fn)).toEqual(["pause", "approve"]);
    expect(c.calls.every((x) => x.payer === F)).toBe(true);
    expect(record.index).toBe(1);
  });

  it("opens nothing and keeps the move pending when a pause does not reach the chain", async () => {
    const c = fakeChain({ entries: [entryFor(OLD)] });
    const execute = c.chain.execute;
    c.chain.execute = async (account, call, payer) => (call.fn === "pause" ? undefined : execute(account, call, payer));
    const store = memStore();
    markFeeAccountMove(ACCOUNT, store);
    await expect(
      moveFeeAccount(ACCOUNT, PASSKEY, { chain: c.chain, readPrf: async () => PRF, store }),
    ).rejects.toThrow(/not paused/);
    expect(c.calls.map((x) => x.fn)).toEqual([]);
    expect(c.entries).toHaveLength(1);
    expect(feeAccount.loadFeeAccountRecord(ACCOUNT, PASSKEY, store)?.index).toBeNull();
    expect(feeAccountMovePending(ACCOUNT, store)).toBe(true);
  });

  it("offers the move on the Fees page only while a recovered account has entries to move", async () => {
    const store = memStore();
    const c = fakeChain({ entries: [entryFor(OLD)] });
    expect((await readFeeAccountView(ACCOUNT, PASSKEY, c.chain, store)).toMove).toBe(0);
    markFeeAccountMove(ACCOUNT, store);
    const pending = await readFeeAccountView(ACCOUNT, PASSKEY, c.chain, store);
    expect(pending.toMove).toBe(1);
    expect(feeActions(pending)).toEqual(["move"]);
    c.entries[0]!.paused = true;
    const moved = await readFeeAccountView(ACCOUNT, PASSKEY, c.chain, store);
    expect(moved.toMove).toBe(0);
    expect(feeActions(moved)).toEqual(["turn-on"]);
  });
});
