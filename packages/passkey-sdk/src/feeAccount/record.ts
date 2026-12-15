/**
 * What this browser keeps about an account's fee account, per fee-budget
 * contract, account and passkey: F's address, the budget entry it refills
 * from on that contract, and how its key comes back. A device without a
 * record rebuilds it at sign-in by deriving F and reading the account's
 * entries (`count`, `status`).
 *
 * A passkey with PRF needs no secret here: F is derived again at every
 * signature. A passkey without PRF gets a random F whose secret this browser
 * keeps under its own key, as the classic submit path keeps its submitter, so
 * each such browser has its own F and its own entry.
 */

import { Keypair } from '@stellar/stellar-sdk';
import { nidoKey, type KeyValueStore } from '../storage.js';

/** `prf-v1`: derived with `FEE_DERIVATION_V1`. `local`: a random key kept in
 *  this browser. */
export type FeeKeySource = 'prf-v1' | 'local';

export interface FeeAccountRecord {
  v: 1;
  /** F's G address. */
  feeAccount: string;
  source: FeeKeySource;
  /** The entry F refills from, once its `open` has been read back; `null`
   *  before enrollment finishes. */
  index: number | null;
}

type Store = Pick<KeyValueStore, 'getItem' | 'setItem' | 'removeItem'>;

declare const localStorage: Store;

function defaultStore(): Store {
  return localStorage;
}

const recordKey = (budgets: string, account: string, passkey: string) =>
  nidoKey(`fee-account:${budgets}:${account}:${passkey.toLowerCase()}`);
const secretKey = (account: string, passkey: string) =>
  nidoKey(`fee-account-secret:${account}:${passkey.toLowerCase()}`);

const G_ADDRESS = /^G[A-Z2-7]{55}$/;

export function loadFeeAccountRecord(
  budgets: string,
  account: string,
  passkey: string,
  store: Pick<Store, 'getItem'> = defaultStore(),
): FeeAccountRecord | null {
  try {
    const raw = store.getItem(recordKey(budgets, account, passkey));
    if (!raw) return null;
    const r = JSON.parse(raw) as Partial<FeeAccountRecord>;
    if (r.v !== 1 || typeof r.feeAccount !== 'string' || !G_ADDRESS.test(r.feeAccount)) return null;
    if (r.source !== 'prf-v1' && r.source !== 'local') return null;
    const index = r.index;
    if (index !== null && !(typeof index === 'number' && Number.isInteger(index) && index >= 0)) return null;
    return { v: 1, feeAccount: r.feeAccount, source: r.source, index };
  } catch {
    return null;
  }
}

export function saveFeeAccountRecord(
  budgets: string,
  account: string,
  passkey: string,
  record: FeeAccountRecord,
  store: Pick<Store, 'setItem'> = defaultStore(),
): void {
  store.setItem(recordKey(budgets, account, passkey), JSON.stringify(record));
}

export function forgetFeeAccountRecord(
  budgets: string,
  account: string,
  passkey: string,
  store: Pick<Store, 'removeItem'> = defaultStore(),
): void {
  // A browser-kept secret stays: its F may still hold XLM.
  store.removeItem(recordKey(budgets, account, passkey));
}

/** The browser-kept F of a passkey without PRF, made on first use. Its
 *  record says `local`. */
export function localFeeKeypair(
  account: string,
  passkey: string,
  store: Pick<Store, 'getItem' | 'setItem'> = defaultStore(),
): Keypair {
  const stored = store.getItem(secretKey(account, passkey));
  if (stored) return Keypair.fromSecret(stored);
  const kp = Keypair.random();
  store.setItem(secretKey(account, passkey), kp.secret());
  return kp;
}

/** A checked record for F. */
export function feeAccountRecord(
  feeAccount: string,
  source: FeeKeySource,
  index: number | null,
): FeeAccountRecord {
  if (!G_ADDRESS.test(feeAccount)) throw new Error('fee account: not a G address');
  if (index !== null && !(Number.isInteger(index) && index >= 0)) throw new Error('fee account: bad entry index');
  return { v: 1, feeAccount, source, index };
}
