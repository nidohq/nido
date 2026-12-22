/**
 * Moving what the fee account, F, holds beyond what it needs back to the
 * account, from the Fees page. F signs and pays its own
 * `native.transfer(F, C, amount)` (`FeeChain.invokeAs`), as closing the
 * budget does: F's key is one this browser keeps, or comes from the
 * passkey's PRF output. Nothing of the account's is authorized.
 *
 * What F keeps is read live: the network's minimum balance for F's account
 * entry (`minimumBalance`) or, while its budget is live, the `target` a
 * refill would pull it back to where that is more, and a fee buffer
 * (`sweepKeeps`).
 */

import type { Keypair } from '@stellar/stellar-sdk';
import { feeAccount } from '@nidohq/passkey-sdk';
import { transferOperation, type FeeAccountLedger, type FeeChain, type SweepReads } from './chain';
import { budgetState, feeKeyHere, type BudgetState } from './enroll';
import { FEE_ACCOUNT_INCLUSION_FEE, FEE_BUDGET_CONTRACT, REFILL_HEADROOM } from './config';
import { formatXlm } from './text';

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** What F keeps above its minimum balance after a sweep (0.1 XLM): the
 *  headroom its next refill needs, and room for five more inclusion bids.
 *  The sweep's own fee comes out of it. */
export const SWEEP_FEE_BUFFER = REFILL_HEADROOM + 5n * BigInt(FEE_ACCOUNT_INCLUSION_FEE);

/** The least F's account must hold: a base reserve for each of its two
 *  base entries, subentries and sponsored entries (less those another
 *  account sponsors for it), plus what its open offers sell. */
export function minimumBalance(l: FeeAccountLedger): bigint {
  const entries = 2 + l.subentries + l.sponsoring - l.sponsored;
  return l.baseReserve * BigInt(entries) + l.sellingLiabilities;
}

/** F's budget entry, as far as a sweep cares: where it stands, and what a
 *  refill tops F up to. */
export interface SweepEntry {
  state: BudgetState;
  target: bigint;
}

/** What F keeps out of a sweep: the fee buffer above its minimum balance,
 *  or, while its budget is live, above the entry's `target` where that is
 *  more. A refill restores F's whole balance, minimum included, to `target`,
 *  so anything below it would come straight back from the account. */
export function sweepKeeps(minimum: bigint, entry: SweepEntry | null): bigint {
  const target = entry?.state === 'live' ? entry.target : 0n;
  return (target > minimum ? target : minimum) + SWEEP_FEE_BUFFER;
}

export interface SweepPlan {
  balance: bigint;
  /** The network's minimum balance for F. */
  minimum: bigint;
  /** What the refill target adds above `minimum` while the budget is live,
   *  else `0n`. */
  refill: bigint;
  buffer: bigint;
  /** What moves to the account: `0n` when F holds no more than it keeps. */
  amount: bigint;
  /** What stays in F. */
  stays: bigint;
}

export function planSweep(ledger: FeeAccountLedger, entry: SweepEntry | null): SweepPlan {
  const minimum = minimumBalance(ledger);
  const keeps = sweepKeeps(minimum, entry);
  const amount = ledger.balance > keeps ? ledger.balance - keeps : 0n;
  return {
    balance: ledger.balance,
    minimum,
    refill: keeps - minimum - SWEEP_FEE_BUFFER,
    buffer: SWEEP_FEE_BUFFER,
    amount,
    stays: ledger.balance - amount,
  };
}

/** The sweep `fee` allows now, for the account's entry at `index` (`null`
 *  before one is enrolled), or `null` when F does not exist. */
export async function readSweepPlan(
  account: string,
  fee: string,
  index: number | null,
  chain: Pick<FeeChain, 'entries' | 'latestLedger'> & SweepReads,
): Promise<SweepPlan | null> {
  const ledger = await chain.feeAccountLedger(fee);
  if (!ledger) return null;
  const status = index === null ? undefined : (await chain.entries(account))[index];
  const entry = status
    ? { state: budgetState(status, await chain.latestLedger(), ledger.balance), target: status.config.target }
    : null;
  return planSweep(ledger, entry);
}

/** F's balance changed since the person confirmed the sweep, so it no
 *  longer allows the amount they saw. Nothing was sent. */
export class SweepChanged extends Error {
  constructor() {
    super("Your fee account's balance changed, so nothing was sent. Check the new amount and try again.");
    this.name = 'SweepChanged';
  }
}

/** The transfer's network fee is more than the buffer F keeps for fees, so
 *  paying it would take F below what it keeps. Nothing was sent. */
export class SweepFeeTooHigh extends Error {
  constructor(readonly fee: bigint) {
    super(
      `Moving it would cost a ${formatXlm(fee)} XLM network fee, more than the ${formatXlm(SWEEP_FEE_BUFFER)} XLM ` +
        'your fee account keeps for fees, so nothing was sent. Try again when the network is less busy.',
    );
    this.name = 'SweepFeeTooHigh';
  }
}

/** This browser has no key for the record's F. Nothing was sent. */
export class SweepKeyUnavailable extends Error {
  constructor() {
    super(
      "This browser can't reach your fee account's key, so nothing was sent. " +
        'Try again, or move it from the device you turned the fee account on with.',
    );
    this.name = 'SweepKeyUnavailable';
  }
}

/**
 * Move `amount`, the sweep the person confirmed, from the account's fee
 * account to the account. F's key comes first (a passkey prompt for a
 * `prf-v1` F this browser keeps no key for); the plan is then read again,
 * and nothing is sent unless it still allows `amount` (`SweepChanged`) and
 * the transfer's fee fits in the buffer F keeps (`SweepFeeTooHigh`).
 * Returns the hash of F's transfer.
 */
export async function sweepFeeAccount(
  account: string,
  passkey: string,
  amount: bigint,
  deps: { chain: FeeChain & SweepReads; readPrf(): Promise<Uint8Array | null>; store?: Store },
): Promise<string> {
  const { chain, store } = deps;
  const record = feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, account, passkey, store);
  if (!record) throw new Error("This Nido's fee account is not turned on here.");
  if (amount <= 0n) throw new Error('There is nothing to move.');
  const kp: Keypair | null = await feeKeyHere(account, passkey, record, deps.readPrf, store);
  if (!kp) throw new SweepKeyUnavailable();
  const plan = await readSweepPlan(account, record.feeAccount, record.index, chain);
  if (!plan || plan.amount < amount) throw new SweepChanged();
  return chain.invokeAs(kp, transferOperation(record.feeAccount, account, amount), (fee) => {
    if (fee > SWEEP_FEE_BUFFER) throw new SweepFeeTooHigh(fee);
  });
}
