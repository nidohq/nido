/**
 * A fee-budget entry's configuration (Perch's shared fee-budget contract,
 * stellar-registry/perch#225), its testnet defaults, and its contract
 * encoding.
 *
 * An entry lets `executor` move native XLM from `treasury` (the smart account,
 * C) to `fee` (the fee account, F) whenever F's balance is below `low`,
 * topping it up to `target`, until `spent` reaches the lifetime `cap` or the
 * ledger passes `expires`. Nothing in an entry changes after `open` except
 * `spent` and `closed`. Amounts are stroops (`i128`, never negative);
 * `expires` is a ledger sequence (`u32`).
 */

import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';

export interface BudgetConfig {
  /** The smart account, C, that pays refills and opened the entry. */
  treasury: string;
  /** The token refills move: the native asset contract. */
  token: string;
  /** The fee account, F, refills pay. */
  fee: string;
  /** The account whose authorization `refill` requires: F itself. */
  executor: string;
  /** Lifetime total refills may move, in stroops. */
  cap: bigint;
  /** A refill is allowed only while F's balance is below this. */
  low: bigint;
  /** A refill tops F up to this balance. */
  target: bigint;
  /** The last ledger a refill is accepted at. */
  expires: number;
}

/** How a wallet sizes the entries it opens. */
export interface BudgetDefaults {
  low: bigint;
  target: bigint;
  cap: bigint;
  /** How many ledgers after `open` an entry expires, before the clamp to
   *  what a token allowance can promise (see {@link budgetExpires}). */
  expiresAfterLedgers: number;
}

const XLM = 10_000_000n;

/**
 * Testnet defaults: refill below 2 XLM, up to 7 XLM, 50 XLM over the entry's
 * life, for about six months. A 7 XLM target lets F pay a recovery setup
 * (about 5.4 XLM on testnet for a passkey-only account) after a refill
 * (nido#473).
 *
 * The native asset contract's `balance` of a G account is its whole balance,
 * the base reserve included (checked on testnet), and F cannot spend that
 * reserve. With no subentries it is 1 XLM, so `low` = 2 XLM leaves at least
 * 1 XLM spendable when a refill is due.
 */
export const TESTNET_BUDGET_DEFAULTS: BudgetDefaults = Object.freeze({
  low: 2n * XLM,
  target: 7n * XLM,
  cap: 50n * XLM,
  expiresAfterLedgers: 3_110_399,
});

/**
 * The `expires` ledger for an entry opened at `ledger`: `expiresAfterLedgers`
 * on, but never past the last ledger a token allowance approved at `ledger`
 * may name (`ledger + maxEntryTtl - 1`), because the entry can refill only
 * while the allowance lasts. `maxEntryTtl` is the network's state-archival
 * setting (3,110,400 ledgers on testnet).
 */
export function budgetExpires(ledger: number, expiresAfterLedgers: number, maxEntryTtl: number): number {
  return ledger + Math.min(expiresAfterLedgers, maxEntryTtl - 1);
}

/** Why the contract's `open` would refuse a config, or `null`. Mirrors the
 *  contract's checks so the wallet asks for no approval it would refuse. */
export function invalidConfigReason(c: BudgetConfig, ledger: number): string | null {
  if (c.low <= 0n) return 'low must be above zero';
  if (c.low > c.target) return 'low must not exceed target';
  if (c.cap <= 0n) return 'cap must be above zero';
  if (c.expires <= ledger) return 'expires must be a future ledger';
  if (c.fee === c.treasury) return 'the fee account must not be the treasury';
  return null;
}

/** The entry a wallet opens for fee account `fee` on account `account`: F is
 *  both the fee account and the executor. Throws on a config `open` would
 *  refuse. */
export function buildBudgetConfig(args: {
  account: string;
  fee: string;
  nativeToken: string;
  ledger: number;
  maxEntryTtl: number;
  defaults: BudgetDefaults;
}): BudgetConfig {
  const config: BudgetConfig = {
    treasury: args.account,
    token: args.nativeToken,
    fee: args.fee,
    executor: args.fee,
    cap: args.defaults.cap,
    low: args.defaults.low,
    target: args.defaults.target,
    expires: budgetExpires(args.ledger, args.defaults.expiresAfterLedgers, args.maxEntryTtl),
  };
  const bad = invalidConfigReason(config, args.ledger);
  if (bad) throw new Error(`Invalid fee budget: ${bad}.`);
  return config;
}

/** Whether two configs name the same entry terms. */
export function sameConfig(a: BudgetConfig, b: BudgetConfig): boolean {
  return (
    a.treasury === b.treasury &&
    a.token === b.token &&
    a.fee === b.fee &&
    a.executor === b.executor &&
    a.cap === b.cap &&
    a.low === b.low &&
    a.target === b.target &&
    a.expires === b.expires
  );
}

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const addr = (s: string) => new Address(s).toScVal();
const i128 = (n: bigint) => nativeToScVal(n, { type: 'i128' });
const u32 = (n: number) => nativeToScVal(n, { type: 'u32' });

/** The config as the contract's `Config` struct: a map whose keys are sorted
 *  by symbol, as a `#[contracttype]` struct is encoded. */
export function configToScVal(c: BudgetConfig): xdr.ScVal {
  const fields: [string, xdr.ScVal][] = [
    ['cap', i128(c.cap)],
    ['executor', addr(c.executor)],
    ['expires', u32(c.expires)],
    ['fee', addr(c.fee)],
    ['low', i128(c.low)],
    ['target', i128(c.target)],
    ['token', addr(c.token)],
    ['treasury', addr(c.treasury)],
  ];
  return xdr.ScVal.scvMap(fields.map(([k, v]) => new xdr.ScMapEntry({ key: sym(k), val: v })));
}

/** `o[k]` as an amount: an `i128` the contract never lets go negative, or
 *  throws. */
export function amountField(o: Record<string, unknown>, k: string): bigint {
  const v = o[k];
  if (typeof v !== 'bigint' || v < 0n || v >= 1n << 127n) throw new Error(`fee budget: ${k} is not an amount`);
  return v;
}

function addressField(o: Record<string, unknown>, k: string): string {
  const v = o[k];
  if (typeof v !== 'string' || !/^[GC][A-Z2-7]{55}$/.test(v)) throw new Error(`fee budget: ${k} is not an address`);
  return v;
}

/** A config read back from `scValToNative` of the contract's `Config`. */
export function configFromNative(v: unknown): BudgetConfig {
  if (typeof v !== 'object' || v === null) throw new Error('fee budget: config is not a struct');
  const o = v as Record<string, unknown>;
  const expires = o.expires;
  if (typeof expires !== 'number' || !Number.isInteger(expires) || expires < 0 || expires > 0xffff_ffff) {
    throw new Error('fee budget: expires is not a u32');
  }
  return {
    treasury: addressField(o, 'treasury'),
    token: addressField(o, 'token'),
    fee: addressField(o, 'fee'),
    executor: addressField(o, 'executor'),
    cap: amountField(o, 'cap'),
    low: amountField(o, 'low'),
    target: amountField(o, 'target'),
    expires,
  };
}
