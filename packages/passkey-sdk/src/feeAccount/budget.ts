/**
 * The wallet's side of Perch's shared fee-budget contract
 * (stellar-registry/perch#225): the calls it makes, the status it reads, and
 * the refill rule it predicts from that status.
 *
 * One contract holds every account's entries, keyed by `(treasury, index)`:
 *
 * - `open(config) -> u32`, authorized by the treasury: C calls it through
 *   `C.execute(budgets, open, [config])`.
 * - `refill(treasury, index) -> i128`, authorized by the entry's executor: F
 *   submits it as the transaction source, so no passkey prompt.
 * - `close(treasury, index)`, authorized by the treasury. Ends the entry for
 *   good: every later refill fails and nothing reopens it.
 * - `status(treasury, index)` and `count(treasury)`, so a wallet lists an
 *   account's entries from its address alone (after a recovery, when the old
 *   F can no longer be derived).
 *
 * The contract is the spender of C's native-token allowance, approved with
 * `C.execute(token, approve, [C, budgets, amount, expiration_ledger])`.
 *
 * These builders return the `(target, fn, args)` an account `execute` takes
 * (`perch.buildExecute`), or a plain operation for calls F makes itself.
 */

import { Address, Operation, nativeToScVal, scValToNative, type xdr } from '@stellar/stellar-sdk';
import { configFromNative, configToScVal, amountField, type BudgetConfig } from './config.js';

/**
 * The fee-budget contract's errors, by the code its `Result`s carry
 * (`perch-fee-budget` `Error`, stellar-registry/perch#227):
 *
 * - `InvalidConfig` (1): `open` refused the configuration.
 * - `Closed` (2): the entry was closed; it never refills again.
 * - `NoRefill` (3): the planner declined: F not below `low`, the entry
 *   expired, or what is left of the cap does not cover the top-up.
 * - `InvalidBalance` (4): the token reported a negative balance for F.
 * - `NotFound` (5): no entry at `(treasury, index)`.
 * - `InvalidAmount` (6): an amount did not convert between the token's
 *   `i128` and the contract's arithmetic.
 */
export const FEE_BUDGET_ERRORS = {
  1: 'InvalidConfig',
  2: 'Closed',
  3: 'NoRefill',
  4: 'InvalidBalance',
  5: 'NotFound',
  6: 'InvalidAmount',
} as const;

export type FeeBudgetError = (typeof FEE_BUDGET_ERRORS)[keyof typeof FEE_BUDGET_ERRORS];

/**
 * The fee-budget error a failed call reports, from the host's
 * `Error(Contract, #n)` in a simulation or submission error, or `null` when
 * there is none or its code is not one of the contract's.
 *
 * The map covers only errors the fee-budget contract raises itself: a `status`
 * read, or the budget's own refusal. Two kinds of call can fail with the same
 * shape in another contract, and such an error must not be read through it:
 *
 * - A call through the account's `execute` can fail in whichever contract it
 *   reaches.
 * - `refill` makes a nested token `transfer_from`, which can fail with the
 *   token's own `Error(Contract, #n)`, in the token's numbering. Codes 1 to 6
 *   from a `refill` are therefore ambiguous.
 *
 * A caller that needs certainty checks which contract failed, for example in
 * the diagnostic events.
 */
export function feeBudgetError(err: unknown): FeeBudgetError | null {
  const text = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const m = /Error\(Contract, #(\d+)\)/.exec(text);
  if (!m) return null;
  return (FEE_BUDGET_ERRORS as Record<number, FeeBudgetError | undefined>)[Number(m[1])] ?? null;
}

/** A call the account makes through `execute`. */
export interface AccountCall {
  target: string;
  fn: string;
  fnArgs: xdr.ScVal[];
}

const addr = (s: string) => new Address(s).toScVal();
const u32 = (n: number) => nativeToScVal(n, { type: 'u32' });

function checkU32(n: number, what: string): void {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff_ffff) throw new Error(`fee budget: ${what} is not a u32`);
}

/** `C.execute(budgets, open, [config])`. */
export function openCall(budgets: string, config: BudgetConfig): AccountCall {
  return { target: budgets, fn: 'open', fnArgs: [configToScVal(config)] };
}

/** `C.execute(token, approve, [C, budgets, amount, expirationLedger])`.
 *  `approve` replaces the allowance, so `amount` is what every live entry
 *  still needs ({@link allowanceFor}). */
export function approveCall(args: {
  token: string;
  account: string;
  budgets: string;
  amount: bigint;
  expirationLedger: number;
}): AccountCall {
  checkU32(args.expirationLedger, 'expirationLedger');
  return {
    target: args.token,
    fn: 'approve',
    fnArgs: [
      addr(args.account),
      addr(args.budgets),
      nativeToScVal(args.amount, { type: 'i128' }),
      u32(args.expirationLedger),
    ],
  };
}

/** `C.execute(budgets, close, [C, index])`. */
export function closeCall(budgets: string, account: string, index: number): AccountCall {
  checkU32(index, 'index');
  return { target: budgets, fn: 'close', fnArgs: [addr(account), u32(index)] };
}

/** `budgets.refill(C, index)`, for F to submit as the transaction source. */
export function refillOperation(budgets: string, account: string, index: number): xdr.Operation {
  checkU32(index, 'index');
  return Operation.invokeContractFunction({
    contract: budgets,
    function: 'refill',
    args: [addr(account), u32(index)],
  });
}

/** The arguments of `status(treasury, index)`. */
export function statusArgs(account: string, index: number): xdr.ScVal[] {
  checkU32(index, 'index');
  return [addr(account), u32(index)];
}

/** The arguments of `count(treasury)`. */
export function countArgs(account: string): xdr.ScVal[] {
  return [addr(account)];
}

/** What `status` reports about an entry. */
export interface BudgetStatus {
  config: BudgetConfig;
  /** What refills have moved so far, in stroops. */
  spent: bigint;
  /** Set once by `close`; never cleared. */
  closed: boolean;
}

/** `status`'s return value, decoded. Fields the wallet does not read are
 *  ignored. */
export function decodeStatus(v: xdr.ScVal): BudgetStatus {
  const n = scValToNative(v) as unknown;
  if (typeof n !== 'object' || n === null) throw new Error('fee budget: status is not a struct');
  const o = n as Record<string, unknown>;
  if (typeof o.closed !== 'boolean') throw new Error('fee budget: closed is not a bool');
  return { config: configFromNative(o.config), spent: amountField(o, 'spent'), closed: o.closed };
}

/** `count`'s return value, decoded. */
export function decodeCount(v: xdr.ScVal): number {
  const n = scValToNative(v) as unknown;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) throw new Error('fee budget: count is not a u32');
  return n;
}

/** The refill `plan` in `perch-fee-budget-core` (the contract runs it and a
 *  Lean proof covers it), ported unchanged: what a refill would move and the
 *  new `spent`, or `null` when the contract would refuse. */
export function planRefill(
  b: { cap: bigint; spent: bigint; low: bigint; target: bigint; expires: number },
  balance: bigint,
  ledger: number,
): { amount: bigint; total: bigint } | null {
  if (b.spent > b.cap || b.low > b.target || balance >= b.low || ledger > b.expires) return null;
  const amount = b.target - balance;
  if (amount === 0n || amount > b.cap - b.spent) return null;
  return { amount, total: b.spent + amount };
}

/** Why a refill would be refused, from the wallet's point of view:
 *  `not-needed` while F is at or above `low`; the others end the entry, and
 *  the wallet offers renewal. `null` when a refill would go through. */
export type RefillRefusal = 'closed' | 'expired' | 'cap-spent' | 'not-needed';

export function refillRefusal(s: BudgetStatus, balance: bigint, ledger: number): RefillRefusal | null {
  if (s.closed) return 'closed';
  if (ledger > s.config.expires) return 'expired';
  if (balance >= s.config.low) return 'not-needed';
  const plan = planRefill({ ...s.config, spent: s.spent }, balance, ledger);
  return plan ? null : 'cap-spent';
}

/** Whether what is left of an entry's cap is too little for any refill: one
 *  runs only while F is below `low`, so it moves more than `target - low`.
 *  With F's `balance` known and below `low`, also whether the refill it needs
 *  (`target - balance`, as {@link planRefill} sizes it) no longer fits. */
export function isUsedUp(s: BudgetStatus, balance?: bigint | null): boolean {
  const left = s.config.cap - s.spent;
  if (left <= s.config.target - s.config.low) return true;
  return balance != null && balance < s.config.low && s.config.target - balance > left;
}

/** Whether an entry can still refill at `ledger`: not closed, not expired,
 *  and with room left in its cap for a refill, the one F needs at `balance`
 *  when that is known. */
export function isLive(s: BudgetStatus, ledger: number, balance?: bigint | null): boolean {
  return !s.closed && ledger <= s.config.expires && !isUsedUp(s, balance);
}

/**
 * The allowance C approves the contract for, given its entries: the sum of
 * what every live entry may still move, lasting until the latest live entry
 * expires. `approve` replaces the allowance, so it must cover them all, and
 * each entry's own cap still limits its fee account. `null` when no entry is
 * live.
 */
export function allowanceFor(
  entries: readonly BudgetStatus[],
  ledger: number,
): { amount: bigint; expirationLedger: number } | null {
  const live = entries.filter((s) => isLive(s, ledger));
  if (live.length === 0) return null;
  return {
    amount: live.reduce((sum, s) => sum + (s.config.cap - s.spent), 0n),
    expirationLedger: Math.max(...live.map((s) => s.config.expires)),
  };
}
