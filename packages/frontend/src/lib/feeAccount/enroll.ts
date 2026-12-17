/**
 * Turning an account's fee account on, renewing its budget and closing it,
 * as the Fees page runs them. Every write the account makes is
 * `account.execute(...)` with one passkey approval (`FeeChain.execute`); F's
 * own transfers to the account are signed by F's key alone
 * (`FeeChain.invokeAs`). The wallet approves an allowance
 * only for an entry it opened and read back, and marks the account enrolled
 * (the record's entry index) only once the entry and the allowance are on
 * chain.
 *
 * Turning it on: F's key comes from the passkey's PRF output, or from this
 * browser where the passkey has none; Friendbot creates F, and F sends the
 * account everything above what it keeps (`FEE_ACCOUNT_KEEPS`); the account
 * opens its entry and approves the allowance. A live entry already open for
 * the same F (the passkey's other device, or an attempt that stopped after
 * its open landed) is adopted instead of opening another, on a renewal too.
 * The allowance is approved unless the one on chain already covers every
 * live entry, in amount and for as long as the last of them lasts.
 *
 * Closing it: the account closes its entry, then F sends the account all it
 * holds above its reserve and one call, where this browser has F's key.
 *
 * Every one of the account's calls is paid by F when it can afford it above its
 * reserve and refill headroom, and otherwise by this browser's
 * Friendbot-funded submitter, never the relayer. A close where this browser
 * has no key for F is paid by that submitter too.
 */

import { Keypair } from '@stellar/stellar-sdk';
import { feeAccount } from '@nidohq/passkey-sdk';
import { NATIVE_SAC_ID } from '../network';
import { transferOperation, type FeeChain, type Payer } from './chain';
import {
  BUDGET_CALL_FEE,
  BUDGET_DEFAULTS,
  FEE_ACCOUNT_KEEPS,
  FEE_ACCOUNT_RESERVE,
  FEE_BUDGET_CONTRACT,
  MAX_ENTRY_TTL,
  REFILL_HEADROOM,
} from './config';

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export type BudgetState = 'live' | 'closed' | 'expired' | 'cap-spent';

/** Where an entry stands at `ledger`, for its fee account's `balance`
 *  (`null` before F exists). */
export function budgetState(s: feeAccount.BudgetStatus, ledger: number, balance: bigint | null): BudgetState {
  if (s.closed) return 'closed';
  if (ledger > s.config.expires) return 'expired';
  if (feeAccount.isUsedUp(s, balance)) return 'cap-spent';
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

/** What F sends the account out of `feeBalance`: everything above `keeps`,
 *  when that is at least a budget call's worth; nothing otherwise. */
export function surplusAbove(feeBalance: bigint | null, keeps: bigint): bigint {
  const amount = (feeBalance ?? 0n) - keeps;
  return amount >= BUDGET_CALL_FEE ? amount : 0n;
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
  const record = feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, account, passkey, store);
  const ledger = await chain.latestLedger();
  if (!record) return { record, balance: null, entry: null, ledger };
  const balance = await chain.balance(record.feeAccount);
  if (record.index === null) return { record, balance, entry: null, ledger };
  const status = (await chain.entries(account))[record.index];
  return {
    record,
    balance,
    entry: status ? { index: record.index, status, state: budgetState(status, ledger, balance) } : null,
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
  if (!read || !feeAccount.sameConfig(read.config, config) || read.closed || read.spent !== 0n) {
    throw new Error('The fee budget on chain is not the one this wallet opened, so nothing was approved.');
  }
  return index;
}

/** The index of `account`'s live entry whose fee account and executor are
 *  both `fee`, or -1. */
async function liveEntryFor(account: string, fee: string, chain: FeeChain): Promise<number> {
  const ledger = await chain.latestLedger();
  const balance = await chain.balance(fee);
  return (await chain.entries(account)).findIndex(
    (s) => s.config.fee === fee && s.config.executor === fee && feeAccount.isLive(s, ledger, balance),
  );
}

/** Approve the allowance every live entry needs and read it back, unless
 *  the account already allows that much for that long. An entry of `fee`
 *  that its balance has used up is left out. */
async function approveAllowance(account: string, fee: string, payer: () => Promise<Payer>, chain: FeeChain): Promise<void> {
  const balance = await chain.balance(fee);
  const entries = (await chain.entries(account)).filter(
    (s) => !(s.config.fee === fee && feeAccount.isUsedUp(s, balance)),
  );
  const need = feeAccount.allowanceFor(entries, await chain.latestLedger());
  if (!need) throw new Error('No live fee budget to approve.');
  const covers = async () => {
    const has = await chain.allowance(account);
    return has.amount >= need.amount && has.expirationLedger >= need.expirationLedger;
  };
  if (await covers()) return;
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
  if (!(await covers())) {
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
  feeAccount.saveFeeAccountRecord(
    FEE_BUDGET_CONTRACT,
    account,
    passkey,
    feeAccount.feeAccountRecord(fee, source, null),
    store,
  );

  if ((await chain.balance(fee)) === null) {
    deps.onStep?.('fund');
    await chain.fund(fee);
    if ((await chain.balance(fee)) === null) throw new Error('The fee account was not created.');
  }
  // Friendbot funds F with far more than it spends: the rest goes to the
  // account, which refills F through its budget as F pays.
  const surplus = surplusAbove(await chain.balance(fee), FEE_ACCOUNT_KEEPS);
  if (surplus > 0n) await chain.invokeAs(kp, transferOperation(fee, account, surplus));

  const payer = async (): Promise<Payer> =>
    budgetCallPayer(await chain.balance(fee)) === 'fee-account' ? kp : 'classic';
  let index = await liveEntryFor(account, fee, chain);
  if (index < 0) {
    deps.onStep?.('open');
    index = await openEntry(account, fee, await payer(), chain);
  }
  deps.onStep?.('approve');
  await approveAllowance(account, fee, payer, chain);

  const record = { ...feeAccount.feeAccountRecord(fee, source, index), index };
  feeAccount.saveFeeAccountRecord(FEE_BUDGET_CONTRACT, account, passkey, record, store);
  deps.onStep?.('done');
  return record;
}

function enrolledRecord(account: string, passkey: string, store?: Store) {
  const record = feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, account, passkey, store);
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
  if (current && feeAccount.isLive(current, await chain.latestLedger(), await chain.balance(record.feeAccount))) {
    throw new Error("This Nido's fee budget is still live.");
  }
  const payer = async () => budgetCallPayer(await chain.balance(record.feeAccount));
  let index = await liveEntryFor(account, record.feeAccount, chain);
  if (index < 0) index = await openEntry(account, record.feeAccount, await payer(), chain);
  await approveAllowance(account, record.feeAccount, payer, chain);
  const next = { ...feeAccount.feeAccountRecord(record.feeAccount, record.source, index), index };
  feeAccount.saveFeeAccountRecord(FEE_BUDGET_CONTRACT, account, passkey, next, store);
  return next;
}

/** F's key where this browser has it, for the record's F: from the
 *  passkey's PRF output, or the key this browser keeps. Reads, never makes,
 *  a kept key. */
async function feeKeyHere(
  account: string,
  passkey: string,
  record: feeAccount.FeeAccountRecord,
  readPrf: () => Promise<Uint8Array | null>,
  store?: Store,
): Promise<Keypair | null> {
  let kp: Keypair | null;
  if (record.source === 'prf-v1') {
    const prf = await readPrf();
    kp = prf ? feeAccount.deriveFeeKeypair(prf) : null;
  } else {
    const s = store ?? localStorage;
    kp = feeAccount.localFeeKeypair(account, passkey, { getItem: (k) => s.getItem(k), setItem: () => undefined });
  }
  return kp && kp.publicKey() === record.feeAccount ? kp : null;
}

/** Close the account's entry, unless it already reads closed, send the
 *  account what F holds above its reserve and one call, and stop paying
 *  from F here: the account submits through the build's path again.
 *  `swept` is what F sent, or `null` where this browser has no key for F
 *  (F then keeps its balance). */
export async function closeFeeBudget(
  account: string,
  passkey: string,
  deps: { chain: FeeChain; readPrf(): Promise<Uint8Array | null>; store?: Store },
): Promise<{ swept: bigint | null }> {
  const { chain, store } = deps;
  const record = enrolledRecord(account, passkey, store);
  const kp = await feeKeyHere(account, passkey, record, deps.readPrf, store);
  const closed = async () => (await chain.entries(account))[record.index]?.closed === true;
  if (!(await closed())) {
    await chain.execute(
      account,
      feeAccount.closeCall(FEE_BUDGET_CONTRACT, account, record.index),
      kp ? budgetCallPayer(await chain.balance(record.feeAccount)) : 'classic',
    );
    if (!(await closed())) throw new Error("Closing the fee budget did not reach the chain.");
  }
  let swept: bigint | null = null;
  if (kp) {
    swept = surplusAbove(await chain.balance(record.feeAccount), FEE_ACCOUNT_RESERVE + BUDGET_CALL_FEE);
    if (swept > 0n) await chain.invokeAs(kp, transferOperation(record.feeAccount, account, swept));
  }
  feeAccount.forgetFeeAccountRecord(FEE_BUDGET_CONTRACT, account, passkey, store);
  return { swept };
}

/** Roughly when ledger `target` closes, from `now` and the latest ledger, at
 *  testnet's 5 seconds a ledger. */
export function ledgerDate(target: number, latest: number, now = Date.now()): Date {
  return new Date(now + (target - latest) * 5_000);
}
