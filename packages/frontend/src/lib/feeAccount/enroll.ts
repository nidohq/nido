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
 * browser where there is none to use (`enrollPrf`); Friendbot creates F,
 * and F sends the account everything above what it keeps
 * (`FEE_ACCOUNT_KEEPS`); the account opens its entry and approves the
 * allowance. A live entry already open for
 * the same F (the passkey's other device, or an attempt that stopped after
 * its open landed) is adopted instead of opening another, on a renewal too.
 * The allowance is approved unless the one on chain already covers every
 * live entry, in amount and for as long as the last of them lasts. F then
 * grants the account an allowance of its own (`approve(F, C, ...)`, signed
 * and paid by F, no passkey prompt), so that after a recovery the account
 * can take back what F holds (nido#469).
 *
 * After a recovery the account has a new passkey, so a new F: moving the
 * fee account creates the new F and sends the account its surplus as above,
 * closes every entry of another F that was opened before the recovery
 * completed and could still refill it, takes back each replaced F's XLM
 * through its grant (`transfer_from`, one passkey prompt per F) into the new
 * F, which sends the account what it does not keep, then opens and approves
 * the new F's entry. The recovery page marks the move pending here
 * with how many entries the account had when it completed, and the Fees
 * page offers the move until a read finds no such entry left or the fee
 * account is turned on.
 *
 * Closing it: the account closes its entry, then F sends the account all it
 * holds above its reserve and one call, where this browser has F's key.
 *
 * Every one of the account's calls is paid by F when it can afford it above its
 * reserve and refill headroom, and otherwise by this browser's
 * Friendbot-funded submitter, never the relayer. A close is also paid by
 * that submitter when F's key cannot be produced here.
 */

import { Keypair } from '@stellar/stellar-sdk';
import { feeAccount, nidoKey } from '@nidohq/passkey-sdk';
import { NATIVE_SAC_ID } from '../network';
import { currentUserAgent, prfBlockedHere } from '../pqKey/prf';
import { FeeKeyUnavailable } from './account';
import { approveOperation, transferFromCall, transferOperation, type FeeChain, type Payer } from './chain';
import { settled } from './readBack';
import {
  BUDGET_CALL_FEE,
  BUDGET_DEFAULTS,
  FEE_ACCOUNT_KEEPS,
  FEE_ACCOUNT_RESERVE,
  FEE_BUDGET_CONTRACT,
  FEE_GRANT_AMOUNT,
  MAX_ENTRY_TTL,
  RECLAIM_MINIMUM,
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
  /** How many entries a pending move after a recovery still has to close. */
  toMove: number;
}

export async function readFeeAccountView(
  account: string,
  passkey: string,
  chain: FeeChain,
  store?: Store,
): Promise<FeeAccountView> {
  const record = feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, account, passkey, store);
  const ledger = await chain.latestLedger();
  const marked = feeAccountMoveCount(account, store);
  const index = record?.index ?? null;
  const entries = marked !== null || index !== null ? await chain.entries(account) : [];
  let toMove = 0;
  if (marked !== null) {
    toMove = replacedEntries(entries, record?.feeAccount ?? null, ledger, marked).length;
    if (toMove === 0) clearFeeAccountMove(account, store);
  }
  if (!record) return { record, balance: null, entry: null, ledger, toMove };
  const balance = await chain.balance(record.feeAccount);
  if (index === null) return { record, balance, entry: null, ledger, toMove };
  const status = entries[index];
  return {
    record,
    balance,
    entry: status ? { index, status, state: budgetState(status, ledger, balance) } : null,
    ledger,
    toMove,
  };
}

export type EnrollStep = 'key' | 'fund' | 'close' | 'reclaim' | 'open' | 'approve' | 'grant' | 'done';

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
  const readEntry = async () => (await chain.entries(account))[index];
  await settled(async () => (await readEntry()) !== undefined);
  const read = await readEntry();
  if (!read || !feeAccount.sameConfig(read.config, config) || read.closed || read.spent !== 0n) {
    throw new Error('The fee budget on chain is not the one this wallet opened, so nothing was approved.');
  }
  return index;
}

/** The index of `account`'s live entry whose fee account and executor are
 *  both `fee`, or -1. */
export async function liveEntryFor(account: string, fee: string, chain: FeeChain): Promise<number> {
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
  if (!(await settled(covers))) {
    throw new Error("The fee budget's allowance did not reach the chain.");
  }
}

/** F grants the account an allowance over F's XLM (nido#469), signed and
 *  paid by F, and reads it back, unless the grant on chain already lasts
 *  as long as a new one would. It lasts as long as the network allows
 *  (`MAX_ENTRY_TTL`), so it ends with the entry opened alongside it. */
async function grantToAccount(account: string, kp: Keypair, chain: FeeChain): Promise<void> {
  const fee = kp.publicKey();
  const ledger = await chain.latestLedger();
  const expirationLedger = ledger + MAX_ENTRY_TTL - 1;
  const entryEnds = Math.max(
    ...(await chain.entries(account)).filter((s) => s.config.fee === fee && !s.closed).map((s) => s.config.expires),
    ledger,
  );
  const covers = async () => {
    const has = await chain.feeGrant(fee, account);
    return has.amount >= FEE_GRANT_AMOUNT / 2n && has.expirationLedger >= entryEnds;
  };
  if (await covers()) return;
  await chain.invokeAs(kp, approveOperation(fee, account, FEE_GRANT_AMOUNT, expirationLedger));
  if (!(await settled(covers))) throw new Error("The fee account's grant to your Nido did not reach the chain.");
}

/** What the account can take back from a replaced F `old` through its
 *  grant: F's balance above its reserve, within what the grant still
 *  allows; `0n` when F does not exist, its grant has ended (or it never
 *  made one, as an F enrolled before nido#469), or the rest is below
 *  `RECLAIM_MINIMUM`. */
export async function reclaimable(account: string, old: string, chain: FeeChain): Promise<bigint> {
  const balance = await chain.balance(old);
  if (balance === null) return 0n;
  const grant = await chain.feeGrant(old, account);
  if (grant.expirationLedger < (await chain.latestLedger())) return 0n;
  const spendable = balance - FEE_ACCOUNT_RESERVE;
  const amount = spendable < grant.amount ? spendable : grant.amount;
  return amount >= RECLAIM_MINIMUM ? amount : 0n;
}

/** The fee accounts a recovery replaced: every F other than `fee` among
 *  the first `count` entries, closed or not, so a move that stopped after
 *  its closes still takes their XLM back. */
export function replacedFeeAccounts(entries: readonly feeAccount.BudgetStatus[], fee: string, count: number): string[] {
  return [...new Set(entries.slice(0, count).map((s) => s.config.fee))].filter((f) => f !== fee);
}

/** F does not exist on chain yet, and this caller does not fund it: the
 *  person sends it XLM first ("Fund your Nido"). Nothing was sent. */
export class FeeAccountNotFunded extends Error {
  constructor(readonly feeAccount: string) {
    super('Your fee account has no XLM yet. Fund it to finish setting up.');
    this.name = 'FeeAccountNotFunded';
  }
}

/** F for `account` and `passkey`: derived from the passkey's PRF output, or
 *  a key kept in this browser where it has none. An F not yet recorded is
 *  recorded before anything is on chain, not yet enrolled, so a reload finds
 *  the same F; a record of the same F is kept as it is. If F does not exist
 *  yet, testnet's Friendbot creates it, unless `fund` is false. */
export async function createFeeAccount(
  account: string,
  passkey: string,
  deps: {
    chain: FeeChain;
    prf: Uint8Array | null;
    /** `prf` is a passkey's `create()` output that no `get()` has confirmed
     *  yet: keep F's key in this browser too (`keepFeeKeypair`), so F stays
     *  usable if a later read gives another. */
    keep?: boolean;
    /** Have testnet's Friendbot create F when it does not exist yet
     *  (default; the fee account is testnet-only today). New accounts pass
     *  `false`: the person funds F on the "Fund your Nido" screen before
     *  setup, so F must already exist. */
    fund?: boolean;
    store?: Store;
    onStep?(step: EnrollStep): void;
  },
): Promise<{ kp: Keypair; source: feeAccount.FeeKeySource }> {
  const { chain, prf, store } = deps;
  const source: feeAccount.FeeKeySource = prf ? 'prf-v1' : 'local';
  const kp: Keypair = prf ? feeAccount.deriveFeeKeypair(prf) : feeAccount.localFeeKeypair(account, passkey, store);
  if (prf && deps.keep) feeAccount.keepFeeKeypair(account, passkey, kp, store);
  const fee = kp.publicKey();
  if (feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, account, passkey, store)?.feeAccount !== fee) {
    feeAccount.saveFeeAccountRecord(FEE_BUDGET_CONTRACT, account, passkey, feeAccount.feeAccountRecord(fee, source, null), store);
  }

  if ((await chain.balance(fee)) === null) {
    if (deps.fund === false) throw new FeeAccountNotFunded(fee);
    deps.onStep?.('fund');
    await chain.fund(fee);
    if ((await chain.balance(fee)) === null) throw new Error('The fee account was not created.');
  }
  return { kp, source };
}

/** Whether turning the fee account on asks the passkey for the PRF output,
 *  a prompt of its own: not where `record` already names an F kept in this
 *  browser, nor where the browser must not be asked (`prfBlockedHere`;
 *  `userAgent` and `store` default to this browser's). */
export function enrollReadsPrf(
  record: feeAccount.FeeAccountRecord | null,
  userAgent: string = currentUserAgent(),
  store?: Pick<Storage, 'getItem'> | null,
): boolean {
  return record?.source !== 'local' && !prfBlockedHere(userAgent, store);
}

/** The PRF output the Fees page turns the fee account on with: `read`
 *  reads it where `enrollReadsPrf`, otherwise none (`null`), with no read. */
export async function enrollPrf(
  record: feeAccount.FeeAccountRecord | null,
  read: () => Promise<Uint8Array | null>,
  userAgent: string = currentUserAgent(),
  store?: Pick<Storage, 'getItem'> | null,
): Promise<Uint8Array | null> {
  return enrollReadsPrf(record, userAgent, store) ? read() : null;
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
  deps.onStep?.('key');
  const prf = await deps.readPrf();
  const { kp, source } = await createFeeAccount(account, passkey, { ...deps, prf });
  await sendSurplus(account, kp, deps.chain);
  return openAndApprove(account, passkey, kp, source, deps);
}

/** Enroll `kp`: adopt its live entry or open one, approve the allowance,
 *  have F grant the account its own, then record the entry and end any
 *  pending move. */
export async function openAndApprove(
  account: string,
  passkey: string,
  kp: Keypair,
  source: feeAccount.FeeKeySource,
  deps: { chain: FeeChain; store?: Store; onStep?(step: EnrollStep): void },
): Promise<feeAccount.FeeAccountRecord & { index: number }> {
  const { chain, store } = deps;
  const fee = kp.publicKey();
  const payer = feePayer(kp, chain);
  let index = await liveEntryFor(account, fee, chain);
  if (index < 0) {
    deps.onStep?.('open');
    index = await openEntry(account, fee, await payer(), chain);
  }
  deps.onStep?.('approve');
  await approveAllowance(account, fee, payer, chain);
  deps.onStep?.('grant');
  await grantToAccount(account, kp, chain);

  const record = { ...feeAccount.feeAccountRecord(fee, source, index), index };
  feeAccount.saveFeeAccountRecord(FEE_BUDGET_CONTRACT, account, passkey, record, store);
  clearFeeAccountMove(account, store);
  deps.onStep?.('done');
  return record;
}

/** Friendbot funds F with far more than it spends: F sends the account
 *  everything above what it keeps, and the account refills F through its
 *  budget as F pays. Nothing once F holds no more than that. */
async function sendSurplus(account: string, kp: Keypair, chain: FeeChain): Promise<void> {
  const fee = kp.publicKey();
  const surplus = surplusAbove(await chain.balance(fee), FEE_ACCOUNT_KEEPS);
  if (surplus > 0n) await chain.invokeAs(kp, transferOperation(fee, account, surplus));
}

/** F itself while it can pay for a budget call, else this browser's key. */
function feePayer(kp: Keypair, chain: FeeChain): () => Promise<Payer> {
  return async () => (budgetCallPayer(await chain.balance(kp.publicKey())) === 'fee-account' ? kp : 'classic');
}

const moveKey = (account: string) => nidoKey(`fee-account-move:${FEE_BUDGET_CONTRACT}:${account}`);
const defaultStore = (): Store | undefined => globalThis.localStorage;

/** Mark `account` as recovered on this browser while it had `count`
 *  entries: those, opened before the recovery completed, have to move to
 *  the new passkey. The mark is kept per fee-budget contract, as the
 *  record is: one made against another instance is never read here. */
export function markFeeAccountMove(account: string, count: number, store: Store | undefined = defaultStore()): void {
  store?.setItem(moveKey(account), String(count));
}

export function clearFeeAccountMove(account: string, store: Store | undefined = defaultStore()): void {
  store?.removeItem(moveKey(account));
}

/** How many entries `account` had when its pending move was marked, or
 *  `null` when none is pending. */
export function feeAccountMoveCount(account: string, store: Store | undefined = defaultStore()): number | null {
  const mark = store?.getItem(moveKey(account)) ?? null;
  return mark === null ? null : Number(mark);
}

/** The entries a recovery leaves to the replaced passkey: among the first
 *  `count`, which the contract indexes in the order they opened, those of a
 *  fee account other than `fee` (any, while `fee` is unknown) that could
 *  still refill it, used up or not, since a refill is bounded only by the
 *  cap. */
export function replacedEntries(
  entries: readonly feeAccount.BudgetStatus[],
  fee: string | null,
  ledger: number,
  count: number,
): number[] {
  return entries.flatMap((s, i) =>
    i < count && s.config.fee !== fee && !s.closed && ledger <= s.config.expires ? [i] : [],
  );
}

/**
 * After a recovery, move the fee account to this browser's passkey
 * (`passkey`, hex): create the new passkey's F and send the account its
 * surplus (F keeps enough to pay the calls that follow), close each entry
 * {@link replacedEntries} names for the count the move was marked with,
 * reading every close back before anything is opened, take back each
 * replaced F's XLM into the new F through its grant ({@link reclaimable})
 * and send the account what the new F does not keep, then open and approve
 * the new F's entry, adopting its live entry if an earlier attempt opened
 * one.
 */
export async function moveFeeAccount(
  account: string,
  passkey: string,
  deps: {
    chain: FeeChain;
    readPrf(): Promise<Uint8Array | null>;
    store?: Store;
    onStep?(step: EnrollStep): void;
  },
): Promise<feeAccount.FeeAccountRecord & { index: number }> {
  const { chain } = deps;
  const marked = feeAccountMoveCount(account, deps.store);
  if (marked === null) throw new Error("This Nido's fee account has no move pending here.");
  deps.onStep?.('key');
  const prf = await deps.readPrf();
  const { kp, source } = await createFeeAccount(account, passkey, { ...deps, prf });
  await sendSurplus(account, kp, chain);
  const payer = feePayer(kp, chain);
  const stale = replacedEntries(await chain.entries(account), kp.publicKey(), await chain.latestLedger(), marked);
  for (const index of stale) {
    deps.onStep?.('close');
    await chain.execute(account, feeAccount.closeCall(FEE_BUDGET_CONTRACT, account, index), await payer());
    if (!(await chain.entries(account))[index]?.closed) {
      throw new Error("The replaced passkey's fee budget was not closed, so no new one was opened.");
    }
  }
  for (const old of replacedFeeAccounts(await chain.entries(account), kp.publicKey(), marked)) {
    const amount = await reclaimable(account, old, chain);
    if (amount === 0n) continue;
    deps.onStep?.('reclaim');
    await chain.execute(account, transferFromCall(account, old, kp.publicKey(), amount), await payer());
  }
  await sendSurplus(account, kp, chain);
  return openAndApprove(account, passkey, kp, source, deps);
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

/** The key this browser keeps for the record's F, or `null`. Reads, never
 *  makes, a kept key. */
function keptKeyFor(
  account: string,
  passkey: string,
  record: feeAccount.FeeAccountRecord,
  store?: Store,
): Keypair | null {
  const kept = feeAccount.keptFeeKeypair(account, passkey, store);
  return kept?.publicKey() === record.feeAccount ? kept : null;
}

/** Whether closing asks the passkey for F's PRF output, a prompt of its
 *  own: only for a `prf-v1` F whose key this browser does not keep, in a
 *  browser that can be asked (`enrollReadsPrf`). */
export function closeReadsPrf(
  account: string,
  passkey: string,
  record: feeAccount.FeeAccountRecord,
  userAgent: string = currentUserAgent(),
  store?: Store,
): boolean {
  if (record.source !== 'prf-v1' || keptKeyFor(account, passkey, record, store)) return false;
  return enrollReadsPrf(record, userAgent, store);
}

/** F's key where this browser has it, for the record's F: a key this
 *  browser keeps for F, else (prf-v1) the passkey's PRF output, asked for
 *  only when no kept key is F's. */
export async function feeKeyHere(
  account: string,
  passkey: string,
  record: feeAccount.FeeAccountRecord,
  readPrf: () => Promise<Uint8Array | null>,
  store?: Store,
): Promise<Keypair | null> {
  const kept = keptKeyFor(account, passkey, record, store);
  if (kept) return kept;
  if (record.source !== 'prf-v1') return null;
  const prf = await readPrf();
  const derived = prf ? feeAccount.deriveFeeKeypair(prf) : null;
  return derived?.publicKey() === record.feeAccount ? derived : null;
}

/** Close the account's entry, unless it already reads closed, send the
 *  account what F holds above its reserve and one call, and stop paying
 *  from F here: the account submits through the build's path again. The
 *  passkey authorizes the close and F only pays for it, so where F's key is
 *  not here, or the signer cannot produce it (`FeeKeyUnavailable`), this
 *  browser's Friendbot-funded submitter pays. `swept` is what F sent, or
 *  `null` where this browser has no key for F (F then keeps its balance). */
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
    const call = feeAccount.closeCall(FEE_BUDGET_CONTRACT, account, record.index);
    try {
      await chain.execute(account, call, kp ? budgetCallPayer(await chain.balance(record.feeAccount)) : 'classic');
    } catch (err) {
      if (!(err instanceof FeeKeyUnavailable)) throw err;
      await chain.execute(account, call, 'classic');
    }
    if (!(await settled(closed))) throw new Error("Closing the fee budget did not reach the chain.");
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
