/**
 * Submit strategies extracted from signAndSubmit.
 *
 * - relayerSubmitAndConfirm: ships {func, auth} to the Channels relayer and
 *   polls until confirmed. Skips enforce re-sim (Channels does it server-side).
 * - classicSubmitAndPoll: enforce re-sim + fee refit + sign + RPC send + poll,
 *   with an optional check of the refitted fee before signing. Throws
 *   `SubmitOutcomeUnknown` when the transaction was sent and neither a refusal
 *   nor its result could be read, and `SubmitFailed` when it failed on the
 *   ledger.
 */
import { rpc, TransactionBuilder, Keypair, xdr, Transaction as TransactionCls } from "@stellar/stellar-sdk";
import type { Transaction } from "@stellar/stellar-sdk";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  type RelayerStatus,
  RelayerError,
  extractFuncAndAuth,
  relayerOutcomeBlocksRetry,
  submitSorobanTransaction,
  waitForConfirmation,
} from "../relayerClient";
import { RELAYER_URL, NETWORK_PASSPHRASE } from "../network";

export { type RelayerStatus };

/**
 * Normalize a failure raised AFTER the signed authorization was sent into a
 * RelayerError whose code marks the payment's outcome uncertain (so the retry
 * guard blocks a fresh-payment retry). WAIT_TIMEOUT / ONCHAIN_FAILED already
 * carry that meaning (and their attached last-poll details), so they pass
 * through unchanged; everything else — a bare connection-loss error, a non-JSON
 * body, acceptance without a transaction handle, or a relayer-reported failure
 * carrying any server-supplied code — collapses to SUBMIT_UNKNOWN. The
 * server-supplied code is deliberately discarded here: once we have sent the
 * authorization, only trusted on-chain reconciliation (handled by the caller)
 * may re-open a retry, never the relayer's own word.
 */
function uncertainSubmitError(err: unknown): RelayerError {
  if (err instanceof RelayerError && (err.code === "WAIT_TIMEOUT" || err.code === "ONCHAIN_FAILED")) {
    return err;
  }
  const message = err instanceof Error ? err.message : String(err);
  const details = err instanceof RelayerError ? err.details : undefined;
  return new RelayerError(message, "SUBMIT_UNKNOWN", details);
}

/** Waits before resending a call the relayer turned away with
 *  `POOL_CAPACITY`: its channel accounts were all busy, so it sent nothing. */
export const POOL_CAPACITY_RETRY_MS = [4_000, 8_000, 16_000] as const;

/**
 * Submit `{func, auth}`, resending the SAME signed authorization while the
 * relayer answers `POOL_CAPACITY` (every channel busy: with two channels,
 * two calls a few seconds apart can meet it). Resending is safe whatever the
 * relayer did with the first copy: the authorization's nonce can be consumed
 * once, so at most one copy ever lands. It is not a fresh authorization,
 * which only on-chain reconciliation may permit (`relayerOutcomeBlocksRetry`).
 */
async function submitWhileChannelsBusy(
  args: { func: string; auth: string[] },
  baseUrl: string,
  sleep: (ms: number) => Promise<void>,
): ReturnType<typeof submitSorobanTransaction> {
  for (let i = 0; ; i++) {
    try {
      return await submitSorobanTransaction(args, baseUrl);
    } catch (err) {
      const busy = err instanceof RelayerError && err.code === "POOL_CAPACITY";
      if (!busy || i >= POOL_CAPACITY_RETRY_MS.length) throw err;
      await sleep(POOL_CAPACITY_RETRY_MS[i]!);
    }
  }
}

export async function relayerSubmitAndConfirm(
  signedTx: Transaction,
  opts?: {
    onPoll?: (info: {
      status: RelayerStatus | null;
      attempt: number;
      maxAttempts: number;
    }) => void;
    baseUrl?: string;
    /** For tests: how to wait between POOL_CAPACITY resends. */
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<{ hash: string }> {
  const baseUrl = opts?.baseUrl ?? RELAYER_URL;
  const { func, auth } = extractFuncAndAuth(signedTx);
  if (auth.length > 1) {
    throw new Error(
      `Expected a single auth entry, got ${auth.length} — only the first is passkey-signed.`,
    );
  }
  // From here the signed authorization leaves the browser. The relayer may hold
  // a usable copy the instant we start the POST, so EVERY failure past this
  // point is an uncertain outcome, not a safe no-event — including a missing
  // transaction handle (acceptance we cannot track) or a confirmation without a
  // hash (a tx that already landed). Funnel them all through
  // uncertainSubmitError so a fresh-payment retry stays blocked.
  try {
    const submitted = await submitWhileChannelsBusy(
      { func, auth },
      baseUrl,
      opts?.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    );
    if (!submitted.transactionId) {
      throw new RelayerError(
        "Relayer accepted the transaction but returned no transaction id",
        "SUBMIT_UNKNOWN",
      );
    }
    const confirmed = await waitForConfirmation(submitted.transactionId, baseUrl, {
      onPoll: opts?.onPoll,
    });
    if (!confirmed.hash) {
      throw new RelayerError("Relayer confirmed without a transaction hash", "SUBMIT_UNKNOWN");
    }
    return { hash: confirmed.hash };
  } catch (err) {
    throw uncertainSubmitError(err);
  }
}

/**
 * The transaction (`details.hash`) was sent, the network did not refuse it,
 * and its outcome could not be established: it may yet land, so signing the same action again could
 * run it twice.
 */
export class SubmitOutcomeUnknown extends Error {
  readonly details: { hash: string };
  constructor(hash: string, message: string) {
    super(message);
    this.name = "SubmitOutcomeUnknown";
    this.details = { hash };
  }
}

/**
 * The transaction (`details.hash`) was included in a ledger and failed. Its
 * envelope, with the account's signed authorization, is now public, and that
 * authorization stays usable in another transaction until it expires
 * (`authSettle.ts`).
 */
export class SubmitFailed extends Error {
  readonly details: { hash: string };
  constructor(hash: string, status: string) {
    super(`Tx ${hash} ${status}`);
    this.name = "SubmitFailed";
    this.details = { hash };
  }
}

/**
 * Whether a failed submit leaves the action's outcome unknown, so that it
 * must not be approved again: `SubmitOutcomeUnknown` always, a `RelayerError`
 * as `relayerOutcomeBlocksRetry` decides.
 */
export function submitOutcomeBlocksRetry(err: unknown, hasTrustedReconcile = false): boolean {
  const e = err as { name?: string; code?: string } | null;
  if (e?.name === "SubmitOutcomeUnknown") return true;
  return e?.name === "RelayerError" && relayerOutcomeBlocksRetry(e.code, hasTrustedReconcile);
}

/**
 * Whether the account's signed authorization may still be used after this
 * failure: the transaction failed on the ledger (`SubmitFailed`), or its
 * outcome is unknown (`submitOutcomeBlocksRetry`). The same action may then
 * be approved again only once that authorization is dead
 * (`authSettle.ts` `waitForAuthToSettle`). /sign/ waits that way after any
 * failure once the authorization is recorded, and uses this only to word
 * the notice.
 */
export function signedAuthMayBeReused(err: unknown): boolean {
  return (err as { name?: string } | null)?.name === "SubmitFailed" || submitOutcomeBlocksRetry(err);
}

// The last sequence number each submitter key sent from this page. A read
// from an RPC node a ledger behind can hand back the sequence of a
// transaction already sent from here, and the network refuses a reused one
// (txBAD_SEQ). Passkey authorization doesn't cover the sequence number, so a
// transaction built on a stale read is moved past it before it is signed.
const sentSequence = new Map<string, bigint>();

function withSourceSequence(tx: Transaction, sequence: bigint): Transaction {
  const v1 = xdr.expectUnionVariant(tx.toEnvelope(), "envelopeTypeTx").v1;
  const env = xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({ tx: new xdr.Transaction({ ...v1.tx, seqNum: sequence }), signatures: [] }),
  );
  return new TransactionCls(env, NETWORK_PASSPHRASE);
}

/** Hooks around the one send of {@link classicSubmitAndPoll}. */
export interface SendHooks {
  /** Handed the signed transaction's hash just before it is sent; may
   *  reject to stop there, with nothing sent. */
  beforeSend?: (hash: string) => Promise<void>;
  /** Told the hash once the network accepted the transaction (`PENDING`),
   *  before its result is polled. */
  onSent?: (hash: string) => void;
}

export async function classicSubmitAndPoll(
  assembledTx: Transaction,
  submitter: Keypair,
  server: rpc.Server,
  /** Called with the refitted fee, in stroops, before anything is signed or
   *  sent: throw to refuse it. */
  checkFee?: (fee: bigint) => void,
  hooks?: SendHooks,
): Promise<rpc.Api.SendTransactionResponse> {
  // Re-simulate in ENFORCE mode — verifies the auth and recomputes the
  // resource footprint to cover __check_auth's reads.
  const final_sim = await server.simulateTransaction(assembledTx, undefined, "enforce");
  if (rpc.Api.isSimulationError(final_sim)) {
    throw new Error(
      `Final simulation failed: ${(final_sim as rpc.Api.SimulateTransactionErrorResponse).error}`,
    );
  }
  const successFinalSim = final_sim as rpc.Api.SimulateTransactionSuccessResponse;
  const newSorobanData = successFinalSim.transactionData.build();
  const ext = xdr.expectUnionVariant(assembledTx.toEnvelope(), "envelopeTypeTx").v1.tx.ext;
  const classicFee = BigInt(assembledTx.fee) - (ext.type === "sorobanData" ? ext.sorobanData.resourceFee : 0n);
  // build() adds sorobanData's resource fee to `fee` itself, so `fee` is
  // the inclusion fee alone: the refitted total is classicFee plus the new
  // resource fee.
  const refittedBuilder = TransactionBuilder.cloneFrom(assembledTx, {
    fee: classicFee.toString(),
    sorobanData: newSorobanData,
    networkPassphrase: NETWORK_PASSPHRASE,
  });
  // cloneFrom carries operations across as-is (including the signed auth
  // entries on our InvokeHostFunction op). build() emits a new Transaction
  // with the right footprint AND our signature intact.
  let refitted_tx = refittedBuilder.build();
  const usedSequence = sentSequence.get(submitter.publicKey());
  if (usedSequence !== undefined && BigInt(refitted_tx.sequence) <= usedSequence) {
    refitted_tx = withSourceSequence(refitted_tx, usedSequence + 1n);
  }
  checkFee?.(BigInt(refitted_tx.fee));
  refitted_tx.sign(submitter);
  await hooks?.beforeSend?.(bytesToHex(refitted_tx.hash()));
  const sendResult = await server.sendTransaction(refitted_tx).catch((err: unknown) => {
    const sentHash = bytesToHex(refitted_tx.hash());
    const detail = err instanceof Error ? err.message : String(err);
    throw new SubmitOutcomeUnknown(sentHash, `Tx ${sentHash} was sent, but the network's answer was lost: ${detail}`);
  });
  if (sendResult.status === "PENDING" || sendResult.status === "DUPLICATE") {
    sentSequence.set(submitter.publicKey(), BigInt(refitted_tx.sequence));
  }
  if (sendResult.status === "ERROR") {
    const detail = sendResult.errorResult?.toXDR("base64") ?? "unknown";
    throw new Error(`Submit rejected: ${detail}`);
  }
  if (sendResult.status === "DUPLICATE" || sendResult.status === "TRY_AGAIN_LATER") {
    throw new Error(`Submit ${sendResult.status}: ${sendResult.hash}`);
  }
  // PENDING — poll until we see SUCCESS or FAILED.
  const { hash } = sendResult;
  hooks?.onSent?.(hash);
  let status: string;
  try {
    let getResult = await server.getTransaction(hash);
    for (let i = 0; getResult.status === "NOT_FOUND" && i < 30; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      getResult = await server.getTransaction(hash);
    }
    status = getResult.status;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SubmitOutcomeUnknown(hash, `Tx ${hash} was sent, but reading its result failed: ${detail}`);
  }
  if (status === "NOT_FOUND") throw new SubmitOutcomeUnknown(hash, `Tx ${hash} NOT_FOUND`);
  if (status !== "SUCCESS") throw new SubmitFailed(hash, status);
  return sendResult;
}
