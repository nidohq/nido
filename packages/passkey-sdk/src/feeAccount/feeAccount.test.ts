import { beforeAll, describe, expect, it } from 'vitest';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { Buffer } from 'buffer';
import { Address, Keypair, StrKey, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';
import { setStorageNetwork } from '../storage.js';
import {
  FEE_DERIVATION_V1,
  TESTNET_BUDGET_DEFAULTS,
  allowanceFor,
  approveCall,
  budgetExpires,
  buildBudgetConfig,
  configFromNative,
  configToScVal,
  countArgs,
  decodeCount,
  decodeStatus,
  deriveFeeKeypair,
  feeAccountRecord,
  feeSeed,
  forgetFeeAccountRecord,
  forgetKeptFeeKeypair,
  keepFeeKeypair,
  keptFeeKeypair,
  invalidConfigReason,
  isLive,
  feeBudgetError,
  isUsedUp,
  loadFeeAccountRecord,
  localFeeKeypair,
  openCall,
  closeCall,
  planRefill,
  refillOperation,
  refillRefusal,
  sameConfig,
  saveFeeAccountRecord,
  statusArgs,
  type BudgetConfig,
  type BudgetStatus,
} from './index.js';

const XLM = 10_000_000n;
const C = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const BUDGETS = StrKey.encodeContract(Buffer.alloc(32, 7));
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 9));
const prf = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const F = deriveFeeKeypair(prf).publicKey();

function config(over: Partial<BudgetConfig> = {}): BudgetConfig {
  return {
    treasury: C,
    token: TOKEN,
    fee: F,
    executor: F,
    cap: 50n * XLM,
    low: 2n * XLM,
    target: 5n * XLM,
    expires: 1_000,
    ...over,
  };
}

function status(over: Partial<BudgetStatus> = {}, cfg: Partial<BudgetConfig> = {}): BudgetStatus {
  return { config: config(cfg), spent: 0n, closed: false, ...over };
}

function memStore() {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

beforeAll(() => setStorageNetwork('testnet'));

describe('deriveFeeKeypair', () => {
  it('is a function of the PRF output', () => {
    expect(deriveFeeKeypair(prf).publicKey()).toBe(F);
    const other = prf.slice();
    other[0] ^= 1;
    expect(deriveFeeKeypair(other).publicKey()).not.toBe(F);
  });

  it('pins its vector', () => {
    expect(F).toMatchInlineSnapshot(`"GBT63X3NNF4B5LNA2R3I5REOYAXCO4GDR6PKEN3EVDB4DSWWKPV2BWSB"`);
  });

  it("shares the main key's PRF salt and not its HKDF label", () => {
    expect(new TextDecoder().decode(FEE_DERIVATION_V1.prfSalt)).toBe('nido/mldsa/main/prf/v1');
    const mainSeed = hkdf(sha256, prf, undefined, new TextEncoder().encode('nido/mldsa/main/v1'), 32);
    expect(feeSeed(prf)).not.toEqual(mainSeed);
  });

  it('refuses a PRF output of the wrong length', () => {
    expect(() => deriveFeeKeypair(new Uint8Array(31))).toThrow(/32 bytes/);
  });
});

describe('budget config', () => {
  it('clamps expiry to what an allowance can promise', () => {
    expect(budgetExpires(100, 3_110_399, 3_110_400)).toBe(100 + 3_110_399);
    expect(budgetExpires(100, 5_000_000, 3_110_400)).toBe(100 + 3_110_399);
    expect(budgetExpires(100, 50, 3_110_400)).toBe(150);
  });

  it('makes F the fee account and the executor', () => {
    const c = buildBudgetConfig({
      account: C,
      fee: F,
      nativeToken: TOKEN,
      ledger: 10,
      maxEntryTtl: 3_110_400,
      defaults: TESTNET_BUDGET_DEFAULTS,
    });
    expect(c).toEqual(config({ target: 7n * XLM, expires: 10 + 3_110_399 }));
  });

  it("refuses what the contract's open refuses", () => {
    expect(invalidConfigReason(config(), 10)).toBeNull();
    expect(invalidConfigReason(config({ low: 0n }), 10)).toMatch(/low/);
    expect(invalidConfigReason(config({ low: 6n * XLM }), 10)).toMatch(/target/);
    expect(invalidConfigReason(config({ cap: 0n }), 10)).toMatch(/cap/);
    expect(invalidConfigReason(config({ expires: 10 }), 10)).toMatch(/future/);
    expect(invalidConfigReason(config({ fee: C }), 10)).toMatch(/treasury/);
    expect(() =>
      buildBudgetConfig({
        account: C,
        fee: C,
        nativeToken: TOKEN,
        ledger: 10,
        maxEntryTtl: 3_110_400,
        defaults: TESTNET_BUDGET_DEFAULTS,
      }),
    ).toThrow(/treasury/);
  });

  it('encodes as a struct with sorted keys and reads back', () => {
    const v = configToScVal(config());
    const entries = xdr.expectUnionVariant(v, 'scvMap').map ?? [];
    const keys = entries.map((e) => xdr.expectUnionVariant(e.key, 'scvSymbol').sym.toString());
    expect(keys).toEqual([...keys].sort());
    expect(keys).toEqual(['cap', 'executor', 'expires', 'fee', 'low', 'target', 'token', 'treasury']);
    expect(entries[0]!.val.type).toBe('scvI128');
    expect(entries[4]!.val.type).toBe('scvI128');
    expect(entries[5]!.val.type).toBe('scvI128');
    expect(entries[2]!.val.type).toBe('scvU32');
    expect(configFromNative(scValToNative(v))).toEqual(config());
  });

  it('compares every term', () => {
    expect(sameConfig(config(), config())).toBe(true);
    expect(sameConfig(config(), config({ fee: Keypair.random().publicKey() }))).toBe(false);
    expect(sameConfig(config(), config({ cap: 49n * XLM }))).toBe(false);
    expect(sameConfig(config(), config({ expires: 1_001 }))).toBe(false);
  });

  it('refuses a malformed config read', () => {
    expect(() => configFromNative({ ...config(), cap: 5 })).toThrow(/cap/);
    expect(() => configFromNative({ ...config(), fee: 'nope' })).toThrow(/fee/);
    expect(() => configFromNative({ ...config(), expires: -1 })).toThrow(/expires/);
    expect(() => configFromNative({ ...config(), cap: -1n })).toThrow(/cap/);
  });
});

describe('planRefill (perch-fee-budget-core plan)', () => {
  const b = { cap: 50n * XLM, spent: 0n, low: 2n * XLM, target: 5n * XLM, expires: 1_000 };

  it('tops F up to target', () => {
    expect(planRefill(b, 1n * XLM, 500)).toEqual({ amount: 4n * XLM, total: 4n * XLM });
    expect(planRefill({ ...b, spent: 10n * XLM }, 0n, 1_000)).toEqual({ amount: 5n * XLM, total: 15n * XLM });
  });

  it('refuses at or above low, after expiry, past the cap, and on a bad budget', () => {
    expect(planRefill(b, 2n * XLM, 500)).toBeNull();
    expect(planRefill(b, 1n * XLM, 1_001)).toBeNull();
    expect(planRefill({ ...b, spent: 47n * XLM }, 1n * XLM, 500)).toBeNull();
    expect(planRefill({ ...b, spent: 46n * XLM }, 1n * XLM, 500)).toEqual({ amount: 4n * XLM, total: 50n * XLM });
    expect(planRefill({ ...b, spent: 51n * XLM }, 1n * XLM, 500)).toBeNull();
    expect(planRefill({ ...b, low: 6n * XLM }, 1n * XLM, 500)).toBeNull();
  });
});

describe('refillRefusal', () => {
  it('names why an entry ended', () => {
    expect(refillRefusal(status(), 1n * XLM, 500)).toBeNull();
    expect(refillRefusal(status({ closed: true }), 1n * XLM, 500)).toBe('closed');
    expect(refillRefusal(status(), 1n * XLM, 1_001)).toBe('expired');
    expect(refillRefusal(status({ spent: 48n * XLM }), 1n * XLM, 500)).toBe('cap-spent');
    expect(refillRefusal(status(), 3n * XLM, 500)).toBe('not-needed');
  });

  it('counts only live entries in the allowance', () => {
    expect(isLive(status(), 1_000)).toBe(true);
    expect(isLive(status({ spent: 50n * XLM }), 500)).toBe(false);
    expect(allowanceFor([status({ spent: 48n * XLM })], 500)).toBeNull();
  });

  it('ends an entry once no refill fits what is left of its cap', () => {
    expect(isUsedUp(status({ spent: 46n * XLM }))).toBe(false);
    expect(isLive(status({ spent: 46n * XLM }), 500)).toBe(true);
    expect(refillRefusal(status({ spent: 46n * XLM }), 1n * XLM, 500)).toBeNull();
    for (const spent of [47n * XLM, 48n * XLM, 50n * XLM]) {
      expect(isUsedUp(status({ spent }))).toBe(true);
      expect(isLive(status({ spent }), 500)).toBe(false);
      expect(refillRefusal(status({ spent }), 2n * XLM - 1n, 500)).toBe('cap-spent');
    }
  });

  it('ends an entry once the refill F needs at its balance no longer fits', () => {
    const s = status({ spent: 4695n * (XLM / 100n) });
    expect(isUsedUp(s)).toBe(false);
    expect(isUsedUp(s, null)).toBe(false);
    expect(isUsedUp(s, 19n * (XLM / 10n))).toBe(true);
    expect(isLive(s, 500, 19n * (XLM / 10n))).toBe(false);
    expect(refillRefusal(s, 19n * (XLM / 10n), 500)).toBe('cap-spent');
    expect(isLive(s, 500, 195n * (XLM / 100n))).toBe(true);
    expect(refillRefusal(s, 195n * (XLM / 100n), 500)).toBeNull();
    expect(isLive(s, 500, 25n * (XLM / 10n))).toBe(true);
  });

  it('sums what live entries may still move', () => {
    const entries = [
      status({ spent: 10n * XLM }),
      status({}, { expires: 2_000 }),
      status({ closed: true }, { expires: 9_000 }),
      status({}, { expires: 400 }),
    ];
    expect(allowanceFor(entries, 500)).toEqual({ amount: 90n * XLM, expirationLedger: 2_000 });
    expect(allowanceFor([status({ closed: true })], 500)).toBeNull();
  });
});

describe('budget calls', () => {
  it('opens and closes through the account', () => {
    const open = openCall(BUDGETS, config());
    expect(open.target).toBe(BUDGETS);
    expect(open.fn).toBe('open');
    expect(open.fnArgs).toHaveLength(1);
    expect(configFromNative(scValToNative(open.fnArgs[0]!))).toEqual(config());

    const close = closeCall(BUDGETS, C, 3);
    expect(close).toMatchObject({ target: BUDGETS, fn: 'close' });
    expect(close.fnArgs.map((a) => scValToNative(a))).toEqual([C, 3]);
    expect(close.fnArgs[1]!.type).toBe('scvU32');
  });

  it('approves the budgets contract as spender', () => {
    const call = approveCall({ token: TOKEN, account: C, budgets: BUDGETS, amount: 50n * XLM, expirationLedger: 77 });
    expect(call).toMatchObject({ target: TOKEN, fn: 'approve' });
    expect(call.fnArgs.map((a) => scValToNative(a))).toEqual([C, BUDGETS, 50n * XLM, 77]);
    expect(call.fnArgs[2]!.type).toBe('scvI128');
    expect(() => approveCall({ token: TOKEN, account: C, budgets: BUDGETS, amount: 1n, expirationLedger: -1 })).toThrow(
      /u32/,
    );
  });

  it('builds the refill F submits', () => {
    const op = refillOperation(BUDGETS, C, 0);
    const invoke = xdr.expectUnionVariant(op.body, 'invokeHostFunction').invokeHostFunctionOp;
    const ic = xdr.expectUnionVariant(invoke.hostFunction, 'hostFunctionTypeInvokeContract').invokeContract;
    expect(Address.fromScAddress(ic.contractAddress).toString()).toBe(BUDGETS);
    expect(ic.functionName.toString()).toBe('refill');
    expect(ic.args.map((a) => scValToNative(a))).toEqual([C, 0]);
    expect(invoke.auth).toEqual([]);
    expect(statusArgs(C, 2).map((a) => scValToNative(a))).toEqual([C, 2]);
    expect(countArgs(C).map((a) => scValToNative(a))).toEqual([C]);
  });

  it('decodes status and count, ignoring fields it does not read', () => {
    const v = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('checks'), val: nativeToScVal(4n, { type: 'u64' }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('config'), val: configToScVal(config()) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('closed'), val: xdr.ScVal.scvBool(false) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('spent'), val: nativeToScVal(12n * XLM, { type: 'i128' }) }),
    ]);
    expect(decodeStatus(v)).toEqual({ config: config(), spent: 12n * XLM, closed: false });
    expect(decodeCount(nativeToScVal(2, { type: 'u32' }))).toBe(2);
    expect(() => decodeStatus(xdr.ScVal.scvBool(true))).toThrow(/struct/);
    const negative = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('closed'), val: xdr.ScVal.scvBool(false) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('config'), val: configToScVal(config()) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('spent'), val: nativeToScVal(-1n, { type: 'i128' }) }),
    ]);
    expect(() => decodeStatus(negative)).toThrow(/spent/);
  });
});

describe('fee account record', () => {
  const pk = 'AB'.repeat(32);

  it('round-trips per account and passkey', () => {
    const s = memStore();
    const r = feeAccountRecord(F, 'prf-v1', 0);
    saveFeeAccountRecord(BUDGETS, C, pk, r, s);
    expect(loadFeeAccountRecord(BUDGETS, C, pk, s)).toEqual(r);
    expect(loadFeeAccountRecord(BUDGETS, C, pk.toLowerCase(), s)).toEqual(r);
    expect(loadFeeAccountRecord(BUDGETS, C, 'CD'.repeat(32), s)).toBeNull();
  });

  it('keeps a record to the fee-budget contract it was saved for', () => {
    const s = memStore();
    const other = StrKey.encodeContract(Buffer.alloc(32, 8));
    saveFeeAccountRecord(BUDGETS, C, pk, feeAccountRecord(F, 'prf-v1', 0), s);
    expect(loadFeeAccountRecord(other, C, pk, s)).toBeNull();
    forgetFeeAccountRecord(other, C, pk, s);
    expect(loadFeeAccountRecord(BUDGETS, C, pk, s)).toEqual(feeAccountRecord(F, 'prf-v1', 0));
  });

  it('refuses a malformed record', () => {
    const s = memStore();
    saveFeeAccountRecord(BUDGETS, C, pk, { v: 1, feeAccount: 'nope', source: 'prf-v1', index: null }, s);
    expect(loadFeeAccountRecord(BUDGETS, C, pk, s)).toBeNull();
    saveFeeAccountRecord(BUDGETS, C, pk, { v: 1, feeAccount: F, source: 'other' as 'local', index: null }, s);
    expect(loadFeeAccountRecord(BUDGETS, C, pk, s)).toBeNull();
    saveFeeAccountRecord(BUDGETS, C, pk, { v: 1, feeAccount: F, source: 'local', index: -1 }, s);
    expect(loadFeeAccountRecord(BUDGETS, C, pk, s)).toBeNull();
    expect(() => feeAccountRecord(C, 'prf-v1', null)).toThrow(/G address/);
  });

  it("keeps a derived F's key until a later read confirms it, never over another kept key", () => {
    const s = memStore();
    const derived = deriveFeeKeypair(prf);
    expect(keptFeeKeypair(C, pk, s)).toBeNull();
    expect(keepFeeKeypair(C, pk, derived, s)).toBe(true);
    expect(keptFeeKeypair(C, pk, s)?.publicKey()).toBe(F);
    // A local F (no PRF) reads the same slot, so the kept key is the one it gets.
    expect(localFeeKeypair(C, pk, s).publicKey()).toBe(F);
    // Only F's own key is dropped.
    forgetKeptFeeKeypair(C, pk, Keypair.random().publicKey(), s);
    expect(keptFeeKeypair(C, pk, s)?.publicKey()).toBe(F);
    forgetKeptFeeKeypair(C, pk, F, s);
    expect(keptFeeKeypair(C, pk, s)).toBeNull();

    const local = localFeeKeypair(C, pk, s);
    expect(keepFeeKeypair(C, pk, derived, s)).toBe(false);
    expect(keptFeeKeypair(C, pk, s)?.publicKey()).toBe(local.publicKey());
  });

  it("keeps a passkey-without-PRF's F in this browser, past forgetting the record", () => {
    const s = memStore();
    const a = localFeeKeypair(C, pk, s);
    expect(localFeeKeypair(C, pk, s).publicKey()).toBe(a.publicKey());
    saveFeeAccountRecord(BUDGETS, C, pk, feeAccountRecord(a.publicKey(), 'local', null), s);
    forgetFeeAccountRecord(BUDGETS, C, pk, s);
    expect(loadFeeAccountRecord(BUDGETS, C, pk, s)).toBeNull();
    expect(localFeeKeypair(C, pk, s).publicKey()).toBe(a.publicKey());
  });
});

describe('feeBudgetError', () => {
  it("names each of the contract's error codes", () => {
    expect(feeBudgetError(new Error('HostError: Error(Contract, #1)'))).toBe('InvalidConfig');
    expect(feeBudgetError('simulation failed: Error(Contract, #2)')).toBe('Closed');
    expect(feeBudgetError(new Error('Error(Contract, #3)'))).toBe('NoRefill');
    expect(feeBudgetError(new Error('Error(Contract, #4)'))).toBe('InvalidBalance');
    expect(feeBudgetError(new Error('Error(Contract, #5)'))).toBe('NotFound');
    expect(feeBudgetError(new Error('Error(Contract, #6)'))).toBe('InvalidAmount');
  });

  it('returns null for an unknown code or an error that is not a contract error', () => {
    expect(feeBudgetError(new Error('Error(Contract, #7)'))).toBeNull();
    expect(feeBudgetError(new Error('Error(WasmVm, MissingValue)'))).toBeNull();
    expect(feeBudgetError(new Error('timeout'))).toBeNull();
    expect(feeBudgetError(undefined)).toBeNull();
  });
});
