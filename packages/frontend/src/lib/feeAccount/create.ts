/**
 * Creating an account with a fee account (testnet builds where
 * `feeAccountEnabled()`): every transaction setup sends is paid by F,
 * never the relayer.
 *
 * 1. Before deploy, `feeAccountPrf` settles the PRF output F is derived
 *    from: the one the post-quantum plan already read, otherwise one more
 *    read; `null` (a key kept in this browser) where the passkey has none.
 * 2. `createFeeAccount` (enroll.ts) records F, not yet enrolled, and has
 *    Friendbot create it.
 * 3. F submits the factory's `create_account` (`NewAccountChain.invokeAs`)
 *    and, for a hybrid account, the account's first document.
 * 4. `finishNewFeeAccount`: F sends the account its starting balance,
 *    keeping its reserve and the budget's `target`, then `enrollFeeAccount`
 *    opens the account's entry and approves its allowance, two passkey
 *    prompts, paid by F.
 *
 * Every step can run again: F is created once, the starting balance moves
 * only while F holds more than it keeps, and enrollment adopts the entry an
 * earlier attempt opened.
 */

import type { feeAccount } from '@nidohq/passkey-sdk';
import type { MainKeyPlan } from '../newAccount/hybridSetup';
import { currentUserAgent, prfBlockedHere } from '../pqKey/prf';
import { transferOperation, type NewAccountChain } from './chain';
import { BUDGET_CALL_FEE, BUDGET_DEFAULTS, FEE_ACCOUNT_RESERVE } from './config';
import { createFeeAccount, enrollFeeAccount } from './enroll';

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** The PRF output F is derived from, settled before deploy. A hybrid plan
 *  already read it; a passkey that reported no PRF at `create()`, a plan
 *  that found none or was not asked here, or a browser that must not be
 *  asked (`prfBlockedHere`; `userAgent` and `store` default to this
 *  browser's), has none (`null`). Otherwise `read` makes one more read. */
export async function feeAccountPrf(
  plan: MainKeyPlan | null,
  prfEnabledAtCreate: boolean | undefined,
  read: () => Promise<Uint8Array | null>,
  userAgent: string = currentUserAgent(),
  store?: Pick<Storage, 'getItem'> | null,
): Promise<Uint8Array | null> {
  if (plan?.kind === 'hybrid') return plan.firstPrf;
  if (prfEnabledAtCreate === false) return null;
  if (plan?.kind === 'passkey-only' && plan.reason !== 'unavailable') return null;
  if (prfBlockedHere(userAgent, store)) return null;
  return read();
}

/** What F keeps when it hands the account its starting balance: its
 *  reserve, the budget's `target`, and one budget call's fee for the
 *  transfer itself. */
export const FEE_ACCOUNT_KEEPS = FEE_ACCOUNT_RESERVE + BUDGET_DEFAULTS.target + BUDGET_CALL_FEE;

/** The account's starting balance from an F holding `feeBalance`
 *  (Friendbot's 10,000 XLM): everything above what F keeps, or nothing
 *  below one budget call's fee, so a transfer that already landed is not
 *  repeated. */
export function startingBalance(feeBalance: bigint | null): bigint {
  const amount = (feeBalance ?? 0n) - FEE_ACCOUNT_KEEPS;
  return amount >= BUDGET_CALL_FEE ? amount : 0n;
}

/** After the account exists: F sends it its starting balance, then the
 *  account opens its entry and approves its allowance, paid by F. Returns
 *  the enrolled record. */
export async function finishNewFeeAccount(
  account: string,
  passkey: string,
  deps: {
    chain: NewAccountChain;
    prf: Uint8Array | null;
    store?: Store;
  },
): Promise<feeAccount.FeeAccountRecord & { index: number }> {
  const { chain, prf, store } = deps;
  const { kp } = await createFeeAccount(account, passkey, { chain, prf, store });
  const fee = kp.publicKey();

  const amount = startingBalance(await chain.balance(fee));
  if (amount > 0n) await chain.invokeAs(kp, transferOperation(fee, account, amount));

  return enrollFeeAccount(account, passkey, { chain, readPrf: async () => prf, store });
}
