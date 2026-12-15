/**
 * What a completed recovery leaves the fee account: the replaced passkey's
 * F still has entries that can refill it from the account, and the new
 * passkey has no F yet. Completing a recovery here marks the move pending;
 * the Fees page runs it (`moveFeeAccount`).
 */

import { rpc } from '@stellar/stellar-sdk';
import { RPC_URL } from '../network';
import { rpcFeeChain, type FeeChain } from './chain';
import { markFeeAccountMove, replacedEntries } from './enroll';

/** Mark `account`'s fee account to move to the new passkey on this browser,
 *  and say whether it has any entry to move. */
export async function feeAccountToMove(account: string, chain: FeeChain = rpcFeeChain(new rpc.Server(RPC_URL))): Promise<boolean> {
  markFeeAccountMove(account);
  return replacedEntries(await chain.entries(account), null, await chain.latestLedger()).length > 0;
}
