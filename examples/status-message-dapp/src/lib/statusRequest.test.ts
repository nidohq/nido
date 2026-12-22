import { Address, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk"
import { Client } from "status_message"
import { describe, expect, it } from "vitest"
import {
	clearPendingRequest,
	followRequest,
	loadPendingRequest,
	savePendingRequest,
	updateMessageOperation,
	type StatusSource,
} from "./statusRequest"

type StatusAnswer = Awaited<ReturnType<StatusSource["getOperationsStatus"]>>

/** A wallet answering each status read with the next of `answers`. */
function wallet(answers: StatusAnswer[]): StatusSource & { reads: number } {
	const w = {
		reads: 0,
		getOperationsStatus: async () => {
			const a = answers[w.reads++]
			if (!a) throw new Error("read past the scripted answers")
			return a
		},
	}
	return w
}

// SEP-43 error codes: -2 an external service failed, -6 unknown request.
const rpcDown: StatusAnswer = {
	error: {
		code: -2,
		message: "The RPC did not answer.",
		ext: ["nido:rpc-unavailable"],
	},
}
const noSleep = async () => {}
const HASH = "ab".repeat(32)

describe("followRequest", () => {
	it("reports each pending answer, then the success and its hash", async () => {
		const pending: string[] = []
		const final = await followRequest(
			wallet([
				{ status: "pending" },
				{ status: "pending" },
				{ status: "success", txHash: HASH },
			]),
			"order-1",
			{ sleep: noSleep, onPending: (s) => pending.push(s.state) },
		)
		expect(pending).toEqual(["pending", "pending"])
		expect(final).toEqual({
			state: "success",
			requestId: "order-1",
			txHash: HASH,
		})
	})

	it("keeps a request pending through failed status reads, never failed", async () => {
		const pending: string[] = []
		const w = wallet([rpcDown, rpcDown, { status: "success" }])
		const final = await followRequest(w, "order-2", {
			sleep: noSleep,
			onPending: (s) => pending.push(s.state),
		})
		expect(pending).toEqual(["pending", "pending"])
		expect(final?.state).toBe("success")
		expect(w.reads).toBe(3)
	})

	it("ends failed, with the failed transaction, once the wallet says failed", async () => {
		const final = await followRequest(
			wallet([{ status: "pending" }, { status: "failed", txHash: HASH }]),
			"order-3",
			{ sleep: noSleep },
		)
		expect(final).toMatchObject({
			state: "failed",
			requestId: "order-3",
			txHash: HASH,
		})
	})

	it("ends with nothing for a request the wallet never received", async () => {
		const final = await followRequest(
			wallet([
				{
					error: {
						code: -6,
						message: "No such request.",
						ext: ["nido:unknown-request"],
					},
				},
			]),
			"order-4",
			{ sleep: noSleep },
		)
		expect(final).toBeNull()
	})

	it("says the outcome is unknown, not failed, when the wallet can no longer tell", async () => {
		const message = "Nido can no longer tell whether this request took effect."
		const final = await followRequest(
			wallet([{ error: { code: -6, message, ext: ["nido:outcome-unknown"] } }]),
			"order-5",
			{ sleep: noSleep },
		)
		expect(final).toEqual({ state: "unknown", requestId: "order-5", message })
	})

	it("stops reading once stopped", async () => {
		let stop = false
		const w = wallet([{ status: "pending" }, { status: "success" }])
		const final = await followRequest(w, "order-6", {
			sleep: async () => {
				stop = true
			},
			stopped: () => stop,
		})
		expect(final).toBeNull()
		expect(w.reads).toBe(1)
	})
})

describe("updateMessageOperation", () => {
	it("invokes update_message(message, author) on the contract, with no authorization", () => {
		const contractId = StrKey.encodeContract(Buffer.alloc(32, 3))
		const author = StrKey.encodeContract(Buffer.alloc(32, 9))
		const client = new Client({
			contractId,
			networkPassphrase: "Test SDF Network ; September 2015",
			rpcUrl: "https://soroban-testnet.stellar.org",
		})

		const op = xdr.Operation.fromXdr(
			updateMessageOperation(client, { message: "gm", author }),
			"base64",
		)

		if (op.body.type !== "invokeHostFunction") throw new Error(op.body.type)
		const invoke = op.body.invokeHostFunctionOp
		expect(invoke.auth).toHaveLength(0)
		if (invoke.hostFunction.type !== "hostFunctionTypeInvokeContract") {
			throw new Error(invoke.hostFunction.type)
		}
		const call = invoke.hostFunction.invokeContract
		expect(Address.fromScAddress(call.contractAddress).toString()).toBe(
			contractId,
		)
		expect(call.functionName.toString()).toBe("update_message")
		// contract.rs: `update_message(e, message: &String, author: &Address)`.
		expect(call.args.map((a) => scValToNative(a))).toEqual(["gm", author])
	})
})

describe("pending request record", () => {
	function store() {
		const m = new Map<string, string>()
		return {
			getItem: (k: string) => m.get(k) ?? null,
			setItem: (k: string, v: string) => void m.set(k, v),
			removeItem: (k: string) => void m.delete(k),
		}
	}

	it("keeps the request until it is cleared", () => {
		const s = store()
		savePendingRequest({ requestId: "order-7", account: "CACC" }, s)
		expect(loadPendingRequest(s)).toEqual({
			requestId: "order-7",
			account: "CACC",
		})
		clearPendingRequest(s)
		expect(loadPendingRequest(s)).toBeNull()
	})

	it("reads an unreadable record as none", () => {
		const s = store()
		s.setItem("status-message:pending-request", "{not json")
		expect(loadPendingRequest(s)).toBeNull()
		s.setItem(
			"status-message:pending-request",
			JSON.stringify({ requestId: 7 }),
		)
		expect(loadPendingRequest(s)).toBeNull()
	})
})
