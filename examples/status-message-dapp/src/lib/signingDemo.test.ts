import { Address, Networks, StrKey, xdr } from "@stellar/stellar-sdk"
import { describe, expect, it } from "vitest"
import {
	MESSAGE_SIGNING_DOMAIN,
	checkSignedMessage,
	decodeEnvelope,
	preimageFor,
	signatureFrom,
	signedEntry,
	type PreparedAuthEntry,
} from "./signingDemo"

const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 1))
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 2))
const call = new xdr.InvokeContractArgs({
	contractAddress: new Address(CONTRACT).toScAddress(),
	functionName: "update_message",
	args: [],
})
const invocation = new xdr.SorobanAuthorizedInvocation({
	function:
		xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call),
	subInvocations: [],
})
const fields = {
	networkPassphrase: Networks.TESTNET,
	nonce: 7n,
	expiration: 1234,
	address: new Address(ACCOUNT).toScAddress(),
	invocation,
}
const b64url = (o: unknown) =>
	btoa(JSON.stringify(o))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "")

describe("preimageFor", () => {
	it("builds the classic preimage for address credentials", () => {
		expect(
			xdr.HashIdPreimage.fromXDR(preimageFor("address", fields), "base64").type,
		).toBe("envelopeTypeSorobanAuthorization")
	})

	it("builds CAP-71's address-bound preimage, naming the account, for addressV2 credentials", () => {
		const p = xdr.HashIdPreimage.fromXdr(
			preimageFor("addressV2", fields),
			"base64",
		)
		if (p.type !== "envelopeTypeSorobanAuthorizationWithAddress")
			throw new Error(p.type)
		expect(
			Address.fromScAddress(
				p.sorobanAuthorizationWithAddress.address,
			).toString(),
		).toBe(ACCOUNT)
		expect(p.sorobanAuthorizationWithAddress.signatureExpirationLedger).toBe(
			1234,
		)
	})
})

describe("signedEntry", () => {
	it("keeps the credentials the simulation recorded", () => {
		const signature = xdr.ScVal.scvVoid()
		const base = {
			...fields,
			preimage: "",
			func: xdr.HostFunction.hostFunctionTypeInvokeContract(call),
		}
		const v1 = signedEntry(
			{ ...base, kind: "address" } as PreparedAuthEntry,
			signature,
		)
		const v2 = signedEntry(
			{ ...base, kind: "addressV2" } as PreparedAuthEntry,
			signature,
		)
		expect(v1.credentials.type).toBe("sorobanCredentialsAddress")
		expect(v2.credentials.type).toBe("sorobanCredentialsAddressV2")
	})
})

describe("Nido's result", () => {
	it("decodes the base64url envelope and uses a hybrid account's AuthPayload as is", () => {
		const payload = xdr.ScVal.scvU32(5)
		const envelope = decodeEnvelope(
			b64url({
				type: "nido-auth-payload",
				v: 1,
				authPayload: payload.toXDR("base64"),
			}),
		)
		expect(signatureFrom(envelope, ACCOUNT).toXDR("base64")).toBe(
			payload.toXDR("base64"),
		)
	})

	it("refuses a passkey-only result that names no rule ids", () => {
		const envelope = decodeEnvelope(
			b64url({
				type: "nido-webauthn-assertion",
				publicKey: "04",
				authenticatorData: "00",
				clientData: "00",
				signature: "00",
			}),
		)
		expect(() => signatureFrom(envelope, ACCOUNT)).toThrow(/no rule ids/)
	})
})

describe("checkSignedMessage", () => {
	const hex = (b: Uint8Array) => Buffer.from(b).toString("hex")
	const sha = async (b: Uint8Array) =>
		new Uint8Array(
			await crypto.subtle.digest("SHA-256", b as Uint8Array<ArrayBuffer>),
		)

	/** What Nido's `signMessage` returns, signed by a fresh P-256 key. */
	const signMessage = async (message: string) => {
		const keys = await crypto.subtle.generateKey(
			{ name: "ECDSA", namedCurve: "P-256" },
			true,
			["sign", "verify"],
		)
		const challenge = Buffer.from(
			await sha(Buffer.from(MESSAGE_SIGNING_DOMAIN + message)),
		).toString("base64url")
		const clientData = Buffer.from(
			JSON.stringify({ type: "webauthn.get", challenge, origin: "https://x" }),
		)
		const authData = new Uint8Array(37).fill(5)
		const signature = new Uint8Array(
			await crypto.subtle.sign(
				{ name: "ECDSA", hash: "SHA-256" },
				keys.privateKey,
				new Uint8Array([...authData, ...(await sha(clientData))]),
			),
		)
		const publicKey = new Uint8Array(
			await crypto.subtle.exportKey("raw", keys.publicKey),
		)
		return {
			type: "nido-webauthn-assertion",
			publicKey: hex(publicKey),
			authenticatorData: hex(authData),
			clientData: hex(clientData),
			signature: hex(signature),
		}
	}

	it("accepts the assertion for the message", async () => {
		const envelope = await signMessage("hello")
		expect(await checkSignedMessage("hello", b64url(envelope))).toEqual({
			accepted: true,
		})
	})

	it("refuses it for a different message", async () => {
		const envelope = await signMessage("hello")
		const result = await checkSignedMessage("goodbye", b64url(envelope))
		expect(result.accepted).toBe(false)
	})

	it("refuses a signature that doesn't verify", async () => {
		const envelope = await signMessage("hello")
		const flipped =
			(envelope.signature[0] === "0" ? "1" : "0") + envelope.signature.slice(1)
		const result = await checkSignedMessage(
			"hello",
			b64url({ ...envelope, signature: flipped }),
		)
		expect(result).toEqual({
			accepted: false,
			error: "The signature doesn't verify.",
		})
	})

	it("refuses an auth payload envelope", async () => {
		const result = await checkSignedMessage(
			"hello",
			b64url({ type: "nido-auth-payload", v: 1, authPayload: "AAAA" }),
		)
		expect(result.accepted).toBe(false)
	})
})
