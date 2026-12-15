/**
 * What a completed recovery leaves the fee account: the replaced passkey's
 * F still has entries that can refill it from the account, and the new
 * passkey has no F yet. Completing a recovery here marks the move pending
 * when the account has such an entry; the Fees page runs it
 * (`moveFeeAccount`).
 */

import { rpc } from '@stellar/stellar-sdk';
import { RPC_URL } from '../network';
import { rpcFeeChain, type FeeChain } from './chain';
import { clearFeeAccountMove, markFeeAccountMove, replacedEntries } from './enroll';

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Whether `account`, just recovered, has any entry to move to the new
 *  passkey. If so its move is marked pending on this browser with how many
 *  entries the account has, so an entry opened later is never part of it;
 *  if not, no mark is left. A failed read marks every entry, whenever it
 *  opened: the Fees page reads again. */
export async function feeAccountToMove(
  account: string,
  chain: FeeChain = rpcFeeChain(new rpc.Server(RPC_URL)),
  store?: Store,
): Promise<boolean> {
  try {
    const entries = await chain.entries(account);
    const found = replacedEntries(entries, null, await chain.latestLedger(), entries.length).length > 0;
    if (found) markFeeAccountMove(account, entries.length, store);
    else clearFeeAccountMove(account, store);
    return found;
  } catch {
    markFeeAccountMove(account, Infinity, store);
    return true;
  }
}
