import { Address, Networks, StrKey, xdr } from "@stellar/stellar-sdk"
import { describe, expect, it } from "vitest"
import {
	decodeEnvelope,
	preimageFor,
	signatureFrom,
	signedEntry,
	type PreparedAuthEntry,
} from "./authEntryDemo"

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
