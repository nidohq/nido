/**
 * `getOperationsStatus`, answered from the dApp's stored record and chain
 * data alone: no window, no prompt, no Nido server.
 *
 * Two kinds of evidence:
 *
 * - the transactions the window sent (`getTransaction` on each hash it
 *   handed over): one that succeeded is the answer;
 * - the account's signed authorization, which is not bound to those
 *   transactions: anyone holding it can use it in another one until it
 *   expires. Its consumed-nonce entry says whether it was used, by the rules
 *   in `@nidohq/passkey-sdk`'s `settlement`.
 *
 * So the status is `success` once a sent transaction succeeded or the nonce
 * was consumed (in some transaction, looked up from the ledger that wrote
 * the nonce); `pending` while the authorization can still be used, even when
 * every sent transaction failed; `failed` only once it has expired and a
 * read taken in time shows its nonce unused; and SEP-43's `-6` when the read
 * came too late to tell. A read that fails is `-2`: never `failed`.
 *
 * "In time" counts from the latest read, of any earlier status call, that
 * found the nonce unused while the authorization was still valid: the
 * record keeps it, so a dApp that polls can still be told `failed` long
 * after the expiration.
 */

import { settlement, type SettleChain, type SignedAuth } from '@nidohq/passkey-sdk/settle';
import { ErrorCode, walletError, type WalletError } from './errors.js';
import type { FinalStatus, OperationsRecord } from './store.js';

export type OperationsStatus = { status: 'pending' } | FinalStatus;

export type StatusAnswer =
  /** `checkedThrough`: a ledger at or before the expiration at which the
   *  nonce read unused, for the record ({@link OperationsRecord.checkedThrough}). */
  | { ok: true; status: OperationsStatus; checkedThrough?: number }
  | { ok: false; error: WalletError };

/** The signed authorization a record names. */
export function recordAuth(record: OperationsRecord): SignedAuth {
  return { account: record.account, nonce: BigInt(record.nonce), expirationLedger: record.expirationLedger };
}

/** The status of the request `record` describes, read through `chain`. */
export async function operationsStatus(record: OperationsRecord, chain: SettleChain): Promise<StatusAnswer> {
  if (record.final) return { ok: true, status: record.final };
  try {
    let failedHash: string | undefined;
    for (const hash of record.txHashes) {
      const status = await chain.transactionStatus(hash);
      if (status === 'SUCCESS') return { ok: true, status: { status: 'success', txHash: hash } };
      if (status === 'FAILED') failedHash = hash;
    }
    const auth = recordAuth(record);
    const minTtl = await chain.minTemporaryTtl();
    const read = await chain.readNonce(auth);
    const earlier = record.checkedThrough === undefined ? [] : [{ ledger: record.checkedThrough, present: false }];
    const s = settlement(auth, minTtl, [...earlier, read]);
    switch (s.kind) {
      case 'pending':
        return read.ledger <= record.expirationLedger
          ? { ok: true, status: { status: 'pending' }, checkedThrough: read.ledger }
          : { ok: true, status: { status: 'pending' } };
      case 'consumed': {
        const found = s.ledger === undefined ? null : await chain.findTransaction(auth, s.ledger).catch(() => null);
        return { ok: true, status: found ? { status: 'success', txHash: found } : { status: 'success' } };
      }
      case 'unused':
        return { ok: true, status: failedHash ? { status: 'failed', txHash: failedHash } : { status: 'failed' } };
      case 'undetermined':
        return {
          ok: false,
          error: walletError(
            ErrorCode.UNKNOWN_REQUEST,
            'outcome-unknown',
            "Nido can no longer tell whether this request took effect: its record was checked too late. Check the account's history.",
          ),
        };
    }
  } catch (e) {
    return {
      ok: false,
      error: walletError(
        ErrorCode.EXTERNAL_SERVICE,
        'rpc-unavailable',
        'The Stellar RPC server could not be read. Try again in a moment.',
        [e instanceof Error ? e.message : String(e)],
      ),
    };
  }
}
