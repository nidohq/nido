/**
 * signingDemo.ts — the Wallets Kit signing calls a dApp makes, on an
 * `update_message(message, author)` call with the connected account as
 * author:
 *
 *  - `signTransaction`: the wallet signs the account's authorization and
 *    returns the transaction unsubmitted (`buildUpdateMessage`, then
 *    `checkSignedTransaction` re-simulates it in enforcing mode).
 *  - `signAndSubmitTransaction`: the wallet signs, submits and pays.
 *  - `signAuthEntry`, the round-trip a dApp makes when it builds and submits
 *    the transaction itself and needs only the account's authorization
 *    (multi-party flows, a dApp-paid fee, generated contract clients asking
 *    a non-source address to sign its entry):
 *
 *  1. `prepareAuthEntry`: simulate `update_message(message, author)` with the
 *     account as author, take the account's auth entry, and build the
 *     signature preimage for that entry's own credentials: the classic one
 *     for `address`, CAP-71's address-bound one for `addressV2` (what current
 *     testnet simulation records).
 *  2. The wallet signs the preimage (`StellarWalletsKit.signAuthEntry`).
 *  3. `signatureFrom`: turn Nido's result into the entry's signature.
 *  4. `checkSignedEntry`: put the signed entry in the transaction and
 *     re-simulate in enforcing mode, so the account's `__check_auth` runs.
 *     Nothing is submitted.
 *
 *  - `signMessage`: the wallet signs an arbitrary message; `checkSignedMessage`
 *    checks Nido's WebAuthn assertion for it off chain.
 */

import { hex2buf, perch, webAuthnSigDataBytes } from "@nidohq/passkey-sdk"
import {
	Account,
	Address,
	Operation,
	TransactionBuilder,
	type Transaction,
	hash,
	nativeToScVal,
	rpc,
	xdr,
} from "@stellar/stellar-sdk"

/** Any existing testnet account works as the simulation source; this is the
 *  relayer's public fund address, as `nidoSign.ts` uses. */
const SIM_SOURCE = "GCYVFKNTVZA5AY3KJWPW4NU4247UDDFFOCT4C3WCOKUDQQABIZRZ46I3"

/** How long the signed entry stays valid: well under the wallet's limit of
 *  about an hour (720 ledgers). */
const EXPIRATION_LEDGERS = 100

export interface PreparedAuthEntry {
	/** The base64 `HashIdPreimage` the wallet signs. */
	preimage: string
	/** Which credentials the simulation recorded, so which preimage it is. */
	kind: "address" | "addressV2"
	address: xdr.ScAddress
	nonce: bigint
	expiration: number
	invocation: xdr.SorobanAuthorizedInvocation
	func: xdr.HostFunction
}

interface Call {
	rpcUrl: string
	networkPassphrase: string
	contractId: string
	account: string
	message: string
}

function updateMessage(call: Call): xdr.HostFunction {
	return xdr.HostFunction.hostFunctionTypeInvokeContract(
		new xdr.InvokeContractArgs({
			contractAddress: new Address(call.contractId).toScAddress(),
			functionName: "update_message",
			args: [
				nativeToScVal(call.message, { type: "string" }),
				new Address(call.account).toScVal(),
			],
		}),
	)
}

async function transaction(
	server: rpc.Server,
	networkPassphrase: string,
	func: xdr.HostFunction,
	auth: xdr.SorobanAuthorizationEntry[] = [],
) {
	const source = await server.getAccount(SIM_SOURCE)
	return new TransactionBuilder(
		new Account(source.accountId(), source.sequenceNumber()),
		{
			fee: "1000000",
			networkPassphrase,
		},
	)
		.addOperation(Operation.invokeHostFunction({ func, auth }))
		.setTimeout(300)
		.build()
}

/** The address credentials of `entry`, classic or CAP-71's, with their kind. */
function addressCredentials(entry: xdr.SorobanAuthorizationEntry): {
	kind: PreparedAuthEntry["kind"]
	creds: xdr.SorobanAddressCredentials
} | null {
	const c = entry.credentials
	if (c.type === "sorobanCredentialsAddress")
		return { kind: "address", creds: c.address }
	if (c.type === "sorobanCredentialsAddressV2")
		return { kind: "addressV2", creds: c.addressV2 }
	return null
}

/** The preimage for an entry's own credentials. */
export function preimageFor(
	kind: PreparedAuthEntry["kind"],
	fields: {
		networkPassphrase: string
		nonce: bigint
		expiration: number
		address: xdr.ScAddress
		invocation: xdr.SorobanAuthorizedInvocation
	},
): string {
	const common = {
		networkId: hash(Buffer.from(fields.networkPassphrase)),
		nonce: fields.nonce,
		signatureExpirationLedger: fields.expiration,
		invocation: fields.invocation,
	}
	return (
		kind === "addressV2"
			? xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
					new xdr.HashIdPreimageSorobanAuthorizationWithAddress({
						...common,
						address: fields.address,
					}),
				)
			: xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
					new xdr.HashIdPreimageSorobanAuthorization(common),
				)
	).toXDR("base64")
}

export async function prepareAuthEntry(call: Call): Promise<PreparedAuthEntry> {
	const server = new rpc.Server(call.rpcUrl)
	const func = updateMessage(call)
	const sim = await server.simulateTransaction(
		await transaction(server, call.networkPassphrase, func),
	)
	if (rpc.Api.isSimulationError(sim))
		throw new Error(`Simulation failed: ${sim.error}`)
	const found = (sim.result?.auth ?? [])
		.map((entry) => ({ entry, c: addressCredentials(entry) }))
		.find(
			({ c }) =>
				c && Address.fromScAddress(c.creds.address).toString() === call.account,
		)
	if (!found?.c)
		throw new Error(
			"The simulation asked for no authorization from this account.",
		)
	const expiration = sim.latestLedger + EXPIRATION_LEDGERS
	const fields = {
		networkPassphrase: call.networkPassphrase,
		nonce: found.c.creds.nonce,
		expiration,
		address: found.c.creds.address,
		invocation: found.entry.rootInvocation,
	}
	return {
		preimage: preimageFor(found.c.kind, fields),
		kind: found.c.kind,
		...fields,
		func,
	}
}

/** Nido's `signAuthEntry` result: base64url JSON, by account type. */
type NidoEnvelope =
	| { type: "nido-auth-payload"; v: number; authPayload: string }
	| {
			type: "nido-webauthn-assertion"
			publicKey: string
			authenticatorData: string
			clientData: string
			signature: string
			ruleIds?: number[]
			revision?: string
			verifier?: string
	  }

export function decodeEnvelope(signedAuthEntry: string): NidoEnvelope {
	const b64 = signedAuthEntry.replace(/-/g, "+").replace(/_/g, "/")
	return JSON.parse(
		new TextDecoder().decode(
			Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)),
		),
	) as NidoEnvelope
}

/** The entry's signature from Nido's result: a hybrid account's finished
 *  `AuthPayload` as is; for a passkey-only account, the `AuthPayload` built
 *  from the assertion and the rule ids, revision and verifier it names. */
export function signatureFrom(
	envelope: NidoEnvelope,
	account: string,
): xdr.ScVal {
	if (envelope.type === "nido-auth-payload")
		return xdr.ScVal.fromXDR(envelope.authPayload, "base64")
	const { ruleIds, revision, verifier } = envelope
	if (!ruleIds || revision === undefined || !verifier) {
		throw new Error(
			"This wallet's result names no rule ids, revision or verifier, so no AuthPayload can be built from it.",
		)
	}
	const bytes = perch.buildAuthPayload(
		{ account, revision: BigInt(revision), ruleIds },
		[
			{
				signer: {
					kind: "external",
					verifier,
					key: hex2buf(envelope.publicKey),
				},
				signature: webAuthnSigDataBytes({
					authenticatorData: hex2buf(envelope.authenticatorData),
					clientDataJson: hex2buf(envelope.clientData),
					signature: hex2buf(envelope.signature),
				}),
			},
		],
	)
	return xdr.ScVal.fromXDR(Buffer.from(bytes))
}

/** The account's entry with `signature`, in the credentials it came with. */
export function signedEntry(
	p: PreparedAuthEntry,
	signature: xdr.ScVal,
): xdr.SorobanAuthorizationEntry {
	const creds = new xdr.SorobanAddressCredentials({
		address: p.address,
		nonce: p.nonce,
		signatureExpirationLedger: p.expiration,
		signature,
	})
	return new xdr.SorobanAuthorizationEntry({
		credentials:
			p.kind === "addressV2"
				? xdr.SorobanCredentials.sorobanCredentialsAddressV2(creds)
				: xdr.SorobanCredentials.sorobanCredentialsAddress(creds),
		rootInvocation: p.invocation,
	})
}

/** Re-simulate with the signed entry in enforcing mode: whether the account
 *  accepts it. Nothing is submitted. */
export async function checkSignedEntry(
	p: PreparedAuthEntry,
	signature: xdr.ScVal,
	opts: { rpcUrl: string; networkPassphrase: string },
): Promise<{ accepted: true } | { accepted: false; error: string }> {
	const server = new rpc.Server(opts.rpcUrl)
	const tx = await transaction(server, opts.networkPassphrase, p.func, [
		signedEntry(p, signature),
	])
	const sim = await server.simulateTransaction(tx, undefined, "enforce", false)
	if (rpc.Api.isSimulationError(sim))
		return {
			accepted: false,
			error: sim.error.split("\n").slice(0, 4).join("\n"),
		}
	return { accepted: true }
}

/** The unsigned `update_message` transaction a dApp hands the wallet. Its
 *  source stands in for a G account the dApp controls: the wallet keeps it,
 *  and the account only authorizes the call. */
export async function buildUpdateMessage(call: Call): Promise<string> {
	const server = new rpc.Server(call.rpcUrl)
	return (
		await transaction(server, call.networkPassphrase, updateMessage(call))
	).toXDR()
}

/** Re-simulate the wallet's signed transaction in enforcing mode: whether
 *  the account accepts its authorization. Its source never signed it, so it
 *  can't be submitted; nothing is. */
export async function checkSignedTransaction(
	signedTxXdr: string,
	opts: { rpcUrl: string; networkPassphrase: string },
): Promise<{ accepted: true } | { accepted: false; error: string }> {
	const tx = TransactionBuilder.fromXDR(
		signedTxXdr,
		opts.networkPassphrase,
	) as Transaction
	const sim = await new rpc.Server(opts.rpcUrl).simulateTransaction(
		tx,
		undefined,
		"enforce",
		false,
	)
	if (rpc.Api.isSimulationError(sim))
		return {
			accepted: false,
			error: sim.error.split("\n").slice(0, 4).join("\n"),
		}
	return { accepted: true }
}

/** The prefix Nido hashes a message under before the passkey signs it, so a
 *  signed message can never pass as an authorization (Nido's
 *  `MESSAGE_SIGNING_DOMAIN`). */
export const MESSAGE_SIGNING_DOMAIN = "Nido signed message (v1):\n"

const sha256 = async (bytes: Uint8Array) =>
	new Uint8Array(
		await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>),
	)

const base64url = (bytes: Uint8Array) =>
	btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "")

/**
 * Check Nido's `signMessage` result for `message`: the assertion's challenge
 * must be the domain-separated hash of the message, and its P-256 signature
 * must verify under the key it names. This doesn't check that the key is one
 * of the account's signers.
 */
export async function checkSignedMessage(
	message: string,
	signedMessage: string,
): Promise<{ accepted: true } | { accepted: false; error: string }> {
	let envelope: NidoEnvelope
	try {
		envelope = decodeEnvelope(signedMessage)
	} catch {
		return { accepted: false, error: "The result isn't a Nido signature." }
	}
	if (envelope.type !== "nido-webauthn-assertion")
		return {
			accepted: false,
			error: `Expected a WebAuthn assertion, got ${envelope.type}.`,
		}
	const clientData = new Uint8Array(hex2buf(envelope.clientData))
	const { challenge } = JSON.parse(new TextDecoder().decode(clientData)) as {
		challenge?: string
	}
	const expected = base64url(
		await sha256(new TextEncoder().encode(MESSAGE_SIGNING_DOMAIN + message)),
	)
	if (challenge !== expected)
		return {
			accepted: false,
			error: "The passkey signed something other than this message.",
		}
	const authData = new Uint8Array(hex2buf(envelope.authenticatorData))
	const signed = new Uint8Array([...authData, ...(await sha256(clientData))])
	const key = await crypto.subtle.importKey(
		"raw",
		new Uint8Array(hex2buf(envelope.publicKey)),
		{ name: "ECDSA", namedCurve: "P-256" },
		false,
		["verify"],
	)
	const valid = await crypto.subtle.verify(
		{ name: "ECDSA", hash: "SHA-256" },
		key,
		new Uint8Array(hex2buf(envelope.signature)),
		signed,
	)
	return valid
		? { accepted: true }
		: { accepted: false, error: "The signature doesn't verify." }
}
