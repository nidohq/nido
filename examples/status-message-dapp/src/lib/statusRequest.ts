/**
 * statusRequest.ts — a status update from a Nido account, sent the SEP-43
 * way with `@nidohq/wallet-sdk`:
 *
 *  1. `updateMessageOperation` builds the one operation: an
 *     `update_message(message, author)` invocation, without authorization.
 *     Nido simulates it, has the account sign its authorization with the
 *     passkey, and submits it from the account's fee account.
 *  2. The dApp chooses the `requestId` and keeps it (`savePendingRequest`)
 *     before calling `submitOperations`, so after a reload it can still ask
 *     what came of the request.
 *  3. `followRequest` asks `getOperationsStatus` until the request is final.
 *     A status read that fails (`-2`) is not a failure: the request stays
 *     pending, as it does while the signed authorization could still land.
 */

import { ErrorCode, errorReason, type Answer } from "@nidohq/wallet-sdk"
import { Operation, xdr, type contract } from "@stellar/stellar-sdk"

/** What the UI shows for a request. */
export type RequestState =
	| { state: "pending"; requestId: string }
	| { state: "success"; requestId: string; txHash?: string }
	| { state: "failed"; requestId?: string; txHash?: string; message: string }
	/** The wallet can no longer tell whether the request took effect. */
	| { state: "unknown"; requestId: string; message: string }

/** The part of `NidoWallet` the status reads use. */
export interface StatusSource {
	getOperationsStatus(
		requestId: string,
	): Promise<
		Answer<{ status: "pending" | "success" | "failed"; txHash?: string }>
	>
}

/** The `update_message(message, author)` operation, base64 XDR, with its
 *  arguments encoded by the contract client's spec. */
export function updateMessageOperation(
	client: { options: { contractId: string }; spec: contract.Spec },
	args: { message: string; author: string },
): string {
	return Operation.invokeContractFunction({
		contract: client.options.contractId,
		function: "update_message",
		// Re-read in this bundle's XDR classes: the generated client may carry
		// its own copy of the SDK.
		args: client.spec
			.funcArgsToScVals("update_message", args)
			.map((v) => xdr.ScVal.fromXDR(v.toXDR())),
		auth: [],
	}).toXDR("base64")
}

/**
 * Ask for `requestId`'s status until it is final, reporting each pending
 * answer through `onPending`. Resolves `null` when the wallet holds no such
 * request (it was never handed over, so nothing of it was sent), or when
 * `stopped()` turns true between reads.
 */
export async function followRequest(
	wallet: StatusSource,
	requestId: string,
	opts: {
		onPending?: (state: RequestState) => void
		intervalMs?: number
		sleep?: (ms: number) => Promise<void>
		stopped?: () => boolean
	} = {},
): Promise<RequestState | null> {
	const interval = opts.intervalMs ?? 3000
	const sleep =
		opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)))
	for (;;) {
		if (opts.stopped?.()) return null
		const r = await wallet.getOperationsStatus(requestId)
		if (r.error) {
			if (r.error.code === ErrorCode.UNKNOWN_REQUEST) {
				if (errorReason(r.error) === "unknown-request") return null
				return { state: "unknown", requestId, message: r.error.message }
			}
			if (r.error.code !== ErrorCode.EXTERNAL_SERVICE) {
				return { state: "unknown", requestId, message: r.error.message }
			}
			// The chain could not be read: still pending as far as we know.
		} else if (r.status === "success") {
			return { state: "success", requestId, txHash: r.txHash }
		} else if (r.status === "failed") {
			return {
				state: "failed",
				requestId,
				txHash: r.txHash,
				message:
					"The update did not land, and the approval for it has expired.",
			}
		}
		opts.onPending?.({ state: "pending", requestId })
		await sleep(interval)
	}
}

const PENDING_KEY = "status-message:pending-request"

/** A request this page sent and has not seen final. */
export interface PendingRequest {
	requestId: string
	account: string
}

type RequestStore = Pick<Storage, "getItem" | "setItem" | "removeItem">

export function savePendingRequest(
	pending: PendingRequest,
	store: RequestStore = localStorage,
): void {
	store.setItem(PENDING_KEY, JSON.stringify(pending))
}

export function loadPendingRequest(
	store: RequestStore = localStorage,
): PendingRequest | null {
	try {
		const v = JSON.parse(store.getItem(PENDING_KEY) ?? "null") as unknown
		if (
			v &&
			typeof v === "object" &&
			typeof (v as PendingRequest).requestId === "string" &&
			typeof (v as PendingRequest).account === "string"
		) {
			return v as PendingRequest
		}
	} catch {
		// Unreadable: as good as none.
	}
	return null
}

export function clearPendingRequest(store: RequestStore = localStorage): void {
	store.removeItem(PENDING_KEY)
}
