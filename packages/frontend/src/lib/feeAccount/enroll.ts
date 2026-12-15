/**
 * Turning an account's fee account on, renewing its budget and pausing it,
 * as the Fees page runs them. Every write is `account.execute(...)` with one
 * passkey approval (`FeeChain.execute`); the wallet approves an allowance
 * only for an entry it opened and read back, and marks the account enrolled
 * (the record's entry index) only once the entry and the allowance are on
 * chain.
 *
 * Turning it on: F's key comes from the passkey's PRF output, or from this
 * browser where the passkey has none; Friendbot creates F; the account
 * opens its entry and approves the allowance. A live entry already open for
 * the same F (the passkey's other device, or an attempt that stopped after
 * its open landed) is adopted instead of opening another, on a renewal too.
 * An entry this call opened always gets its allowance approved, so the
 * allowance lasts as long as the entry; an adopted one only when the
 * allowance is short.
 *
 * Every one of these calls is paid by F when it can afford it above its
 * reserve and refill headroom, and otherwise by this browser's
 * Friendbot-funded submitter, never the relayer.
 */

import type { Keypair } from '@stellar/stellar-sdk';
import { feeAccount } from '@nidohq/passkey-sdk';
import { NATIVE_SAC_ID } from '../network';
import type { FeeChain, Payer } from './chain';
import {
  BUDGET_CALL_FEE,
  BUDGET_DEFAULTS,
  FEE_ACCOUNT_RESERVE,
  FEE_BUDGET_CONTRACT,
  MAX_ENTRY_TTL,
  REFILL_HEADROOM,
} from './config';

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export type BudgetState = 'live' | 'paused' | 'expired' | 'cap-spent';

/** Where an entry stands at `ledger`. */
export function budgetState(s: feeAccount.BudgetStatus, ledger: number): BudgetState {
  if (s.paused) return 'paused';
  if (ledger > s.config.expires) return 'expired';
  if (s.spent >= s.config.cap) return 'cap-spent';
  return 'live';
}

/** Who pays for a budget call: F, when it can spend `BUDGET_CALL_FEE`
 *  above its reserve and refill headroom; this browser's Friendbot-funded
 *  submitter otherwise. */
export function budgetCallPayer(feeBalance: bigint | null): Payer {
  if (feeBalance !== null && feeBalance - FEE_ACCOUNT_RESERVE - REFILL_HEADROOM >= BUDGET_CALL_FEE) {
    return 'fee-account';
  }
  return 'classic';
}

/** The account's fee account as the Fees page shows it. */
export interface FeeAccountView {
  record: feeAccount.FeeAccountRecord | null;
  /** F's balance, its reserve included; `null` before F exists. */
  balance: bigint | null;
  entry: { index: number; status: feeAccount.BudgetStatus; state: BudgetState } | null;
  ledger: number;
}

export async function readFeeAccountView(
  account: string,
  passkey: string,
  chain: FeeChain,
  store?: Store,
): Promise<FeeAccountView> {
  const record = feeAccount.loadFeeAccountRecord(account, passkey, store);
  const ledger = await chain.latestLedger();
  if (!record) return { record, balance: null, entry: null, ledger };
  const balance = await chain.balance(record.feeAccount);
  if (record.index === null) return { record, balance, entry: null, ledger };
  const status = (await chain.entries(account))[record.index];
  return {
    record,
    balance,
    entry: status ? { index: record.index, status, state: budgetState(status, ledger) } : null,
    ledger,
  };
}

export type EnrollStep = 'key' | 'fund' | 'open' | 'approve' | 'done';

/** Open an entry for `fee` and read it back: its index, once the contract
 *  reports exactly the config the wallet asked for. */
async function openEntry(account: string, fee: string, payer: Payer, chain: FeeChain): Promise<number> {
  const config = feeAccount.buildBudgetConfig({
    account,
    fee,
    nativeToken: NATIVE_SAC_ID,
    ledger: await chain.latestLedger(),
    maxEntryTtl: MAX_ENTRY_TTL,
    defaults: BUDGET_DEFAULTS,
  });
  const ret = await chain.execute(account, feeAccount.openCall(FEE_BUDGET_CONTRACT, config), payer);
  if (!ret) throw new Error('Opening the fee budget returned no entry, so nothing was approved.');
  const index = feeAccount.decodeCount(ret);
  const read = (await chain.entries(account))[index];
  if (!read || !feeAccount.sameConfig(read.config, config) || read.paused || read.spent !== 0n) {
    throw new Error('The fee budget on chain is not the one this wallet opened, so nothing was approved.');
  }
  return index;
}

/** The index of `account`'s live entry whose fee account and executor are
 *  both `fee`, or -1. */
async function liveEntryFor(account: string, fee: string, chain: FeeChain): Promise<number> {
  const ledger = await chain.latestLedger();
  return (await chain.entries(account)).findIndex(
    (s) => s.config.fee === fee && s.config.executor === fee && feeAccount.isLive(s, ledger),
  );
}

/** Approve the allowance every live entry needs and read it back. After
 *  this call `opened` an entry it always approves, so the allowance lasts as
 *  long as that entry; for an adopted entry only when the account allows
 *  less than that. */
async function approveAllowance(
  account: string,
  payer: () => Promise<Payer>,
  chain: FeeChain,
  opened: boolean,
): Promise<void> {
  const need = feeAccount.allowanceFor(await chain.entries(account), await chain.latestLedger());
  if (!need) throw new Error('No live fee budget to approve.');
  if (!opened && (await chain.allowance(account)) >= need.amount) return;
  await chain.execute(
    account,
    feeAccount.approveCall({
      token: NATIVE_SAC_ID,
      account,
      budgets: FEE_BUDGET_CONTRACT,
      amount: need.amount,
      expirationLedger: need.expirationLedger,
    }),
    await payer(),
  );
  if ((await chain.allowance(account)) < need.amount) {
    throw new Error("The fee budget's allowance did not reach the chain.");
  }
}

/**
 * Turn the fee account on for `account` and this browser's passkey
 * (`passkey`, hex). `readPrf` runs the passkey ceremony that returns the
 * PRF output for the fee account's salt, or `null` where it gives none.
 */
export async function enrollFeeAccount(
  account: string,
  passkey: string,
  deps: {
    chain: FeeChain;
    readPrf(): Promise<Uint8Array | null>;
    store?: Store;
    onStep?(step: EnrollStep): void;
  },
): Promise<feeAccount.FeeAccountRecord & { index: number }> {
  const { chain, store } = deps;
  deps.onStep?.('key');
  const prf = await deps.readPrf();
  const source: feeAccount.FeeKeySource = prf ? 'prf-v1' : 'local';
  const kp: Keypair = prf ? feeAccount.deriveFeeKeypair(prf) : feeAccount.localFeeKeypair(account, passkey, store);
  const fee = kp.publicKey();
  // Known before anything is on chain, so a reload finds the same F.
  feeAccount.saveFeeAccountRecord(account, passkey, feeAccount.feeAccountRecord(fee, source, null), store);

  if ((await chain.balance(fee)) === null) {
    deps.onStep?.('fund');
    await chain.fund(fee);
    if ((await chain.balance(fee)) === null) throw new Error('The fee account was not created.');
  }

  const payer = async (): Promise<Payer> =>
    budgetCallPayer(await chain.balance(fee)) === 'fee-account' ? kp : 'classic';
  let index = await liveEntryFor(account, fee, chain);
  const opened = index < 0;
  if (opened) {
    deps.onStep?.('open');
    index = await openEntry(account, fee, await payer(), chain);
  }
  deps.onStep?.('approve');
  await approveAllowance(account, payer, chain, opened);

  const record = { ...feeAccount.feeAccountRecord(fee, source, index), index };
  feeAccount.saveFeeAccountRecord(account, passkey, record, store);
  deps.onStep?.('done');
  return record;
}

function enrolledRecord(account: string, passkey: string, store?: Store) {
  const record = feeAccount.loadFeeAccountRecord(account, passkey, store);
  if (!record || record.index === null) throw new Error("This Nido's fee account is not turned on here.");
  return { ...record, index: record.index };
}

/** Open the next entry for the same F once the current one has ended, or
 *  adopt the live one an earlier attempt opened, and approve its allowance. */
export async function renewFeeBudget(
  account: string,
  passkey: string,
  deps: { chain: FeeChain; store?: Store },
): Promise<feeAccount.FeeAccountRecord & { index: number }> {
  const { chain, store } = deps;
  const record = enrolledRecord(account, passkey, store);
  const current = (await chain.entries(account))[record.index];
  if (current && feeAccount.isLive(current, await chain.latestLedger())) {
    throw new Error("This Nido's fee budget is still live.");
  }
  const payer = async () => budgetCallPayer(await chain.balance(record.feeAccount));
  let index = await liveEntryFor(account, record.feeAccount, chain);
  const opened = index < 0;
  if (opened) index = await openEntry(account, record.feeAccount, await payer(), chain);
  await approveAllowance(account, payer, chain, opened);
  const next = { ...feeAccount.feeAccountRecord(record.feeAccount, record.source, index), index };
  feeAccount.saveFeeAccountRecord(account, passkey, next, store);
  return next;
}

/** Pause the account's entry and stop paying from F here: the account
 *  submits through the build's path again. */
export async function pauseFeeBudget(
  account: string,
  passkey: string,
  deps: { chain: FeeChain; store?: Store },
): Promise<void> {
  const { chain, store } = deps;
  const record = enrolledRecord(account, passkey, store);
  await chain.execute(
    account,
    feeAccount.pauseCall(FEE_BUDGET_CONTRACT, account, record.index),
    budgetCallPayer(await chain.balance(record.feeAccount)),
  );
  if (!(await chain.entries(account))[record.index]?.paused) {
    throw new Error("The fee budget's pause did not reach the chain.");
  }
  feeAccount.forgetFeeAccountRecord(account, passkey, store);
}

/** Roughly when `ledger` closes, from `now` and the latest ledger, at
 *  testnet's 5 seconds a ledger. */
export function ledgerDate(target: number, latest: number, now = Date.now()): Date {
  return new Date(now + (target - latest) * 5_000);
}
