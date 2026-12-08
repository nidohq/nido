// The registry core's `verifier` port (crates/registry/wit/registry.wit), for
// ownership proofs (ownershipProof.ts). The core has already checked that the
// entry is the challenge's own: this browser issued the nonce and has not used
// it, the expiry is the challenge's and has not passed, the account is the
// challenge's, and the call is the proof's. This decides whether the passkey
// that signed it signs for the account, from the ledger entries the host read
// with getLedgerEntries:
//
// - the account's rule 0 (`ContextRuleData(0)`) and the signer entries it
//   names (`SignerData(id)`), as the account stores them: the proof's signer
//   must be one of them, an External signer under this build's WebAuthn
//   verifier, and the rule must not have expired;
// - the assertion: its challenge is SHA-256(PROOF_SIGNING_DOMAIN ‖ the
//   challenge's authorization payload), its origin and rpId are the
//   account's own subdomain, not cross-origin, with the User Present and User
//   Verified flags;
// - the P-256 signature over authenticatorData ‖ SHA-256(clientDataJSON),
//   checked with WebCrypto.
//
// The port is synchronous and WebCrypto is not, so the host calls `prepare`
// with the entry first: it verifies every signature the entry carries and
// keeps the (key, message, signature) triples that verified. `check` accepts
// a signature only if its exact triple is kept. Every other check runs in
// `check` itself, against the snapshot the core passes.
//
// This does not run the account's own `__check_auth`: policies, multi-signer
// thresholds and the account's other rules are not consulted. A dApp
// transaction is still checked by the account on chain.

import { Address, xdr } from "@stellar/stellar-sdk";
import { sha256 } from "@noble/hashes/sha2.js";
import type { LedgerSnapshot } from "@nidohq/registry/types";
import { buf2base64url } from "@nidohq/passkey-sdk";
import { bytesToHex, PROOF_RULE_ID, proofChallenge, proofPreimage } from "./ownershipProof";

export type Verdict =
  | { tag: "accepted" }
  | { tag: "refused"; val: string }
  | { tag: "needs-state"; val: Uint8Array[] };

export interface ProofVerifierConfig {
  /** The WebAuthn verifier contract an account's passkey signer names, from
   *  this build's deployment. Without one, every proof is refused. */
  webauthnVerifier: string | undefined;
  /** The origin and WebAuthn rpId of `account`'s own pages. */
  accountPage(account: string): { origin: string; rpId: string };
}

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;

function oz(account: string, variant: string, id: number): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(account).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(variant), xdr.ScVal.scvU32(id)]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

/** The LedgerKey of the account's context rule `id`, as stellar-accounts stores it. */
export const ruleLedgerKey = (account: string, id: number) => oz(account, "ContextRuleData", id);
/** The LedgerKey of the account's signer entry `id`. */
export const signerLedgerKey = (account: string, id: number) => oz(account, "SignerData", id);

const keyHex = (k: xdr.LedgerKey | Uint8Array) => bytesToHex(k instanceof Uint8Array ? k : new Uint8Array(k.toXDR()));

/** A contract-data value in the snapshot, `absent`, or `unknown`. */
function lookup(snapshot: LedgerSnapshot, key: xdr.LedgerKey): xdr.ScVal | "absent" | "unknown" {
  const wanted = keyHex(key);
  if (snapshot.absentKeys.some((k) => keyHex(k) === wanted)) return "absent";
  const data = xdr.expectUnionVariant(key, "contractData").contractData;
  for (const e of snapshot.entries) {
    const entry = xdr.LedgerEntry.fromXDR(e.entryXdr);
    if (entry.data.type !== "contractData") continue;
    const d = entry.data.contractData;
    if (
      d.contract.toXDR("hex") === data.contract.toXDR("hex") &&
      d.key.toXDR("hex") === data.key.toXDR("hex") &&
      d.durability === data.durability
    ) {
      return d.val;
    }
  }
  return "unknown";
}

/** A Soroban struct (an ScMap with Symbol keys) as a field lookup. */
function struct(val: xdr.ScVal): Map<string, xdr.ScVal> {
  if (val.type !== "scvMap") throw new Error("not a struct");
  return new Map((val.map ?? []).map((e) => [xdr.expectUnionVariant(e.key, "scvSymbol").sym.toString(), e.val]));
}

function field(s: Map<string, xdr.ScVal>, name: string): xdr.ScVal {
  const v = s.get(name);
  if (!v) throw new Error(`missing ${name}`);
  return v;
}

function bytesOf(val: xdr.ScVal): Uint8Array {
  if (val.type !== "scvBytes") throw new Error("not bytes");
  return new Uint8Array(val.bytes.toBytes());
}

/** An External signer as an `ScVal::Vec([Symbol("External"), Address, Bytes])`. */
interface External {
  verifier: string;
  key: Uint8Array;
}

function external(val: xdr.ScVal): External | null {
  if (val.type !== "scvVec") return null;
  const parts = val.vec ?? [];
  const tag = parts[0];
  if (parts.length !== 3 || tag?.type !== "scvSymbol") return null;
  if (tag.sym.toString() !== "External") return null;
  return { verifier: Address.fromScVal(parts[1]!).toString(), key: bytesOf(parts[2]!) };
}

interface ProofSignature extends External {
  authenticatorData: Uint8Array;
  clientDataJson: Uint8Array;
  signature: Uint8Array;
}

/** The signers and rule ids of an entry's `AuthPayload`. */
function readPayload(entry: xdr.SorobanAuthorizationEntry): { ruleIds: number[]; signers: ProofSignature[] } {
  const payload = struct(xdr.expectUnionVariant(entry.credentials, "sorobanCredentialsAddress").address.signature);
  const ruleIds = (xdr.expectUnionVariant(field(payload, "context_rule_ids"), "scvVec").vec ?? []).map(
    (v) => xdr.expectUnionVariant(v, "scvU32").u32,
  );
  const signers: ProofSignature[] = [];
  for (const e of xdr.expectUnionVariant(field(payload, "signers"), "scvMap").map ?? []) {
    const signer = external(e.key);
    if (!signer) throw new Error("a signer that is not a passkey");
    const sig = struct(xdr.ScVal.fromXDR(bytesOf(e.val)));
    signers.push({
      ...signer,
      authenticatorData: bytesOf(field(sig, "authenticator_data")),
      clientDataJson: bytesOf(field(sig, "client_data")),
      signature: bytesOf(field(sig, "signature")),
    });
  }
  return { ruleIds, signers };
}

/** authenticatorData ‖ SHA-256(clientDataJSON): what a WebAuthn signature signs. */
function signedMessage(s: ProofSignature): Uint8Array {
  const out = new Uint8Array(s.authenticatorData.length + 32);
  out.set(s.authenticatorData, 0);
  out.set(sha256(s.clientDataJson), s.authenticatorData.length);
  return out;
}

const triple = (s: ProofSignature) =>
  `${bytesToHex(s.key)}:${bytesToHex(signedMessage(s))}:${bytesToHex(s.signature)}`;

const copy = (b: Uint8Array) => {
  const out = new ArrayBuffer(b.byteLength);
  new Uint8Array(out).set(b);
  return out;
};

/** Whether `s.signature` (raw r ‖ s) is `s.key`'s P-256 signature over its
 *  signed message, by WebCrypto. */
async function webCryptoVerifies(s: ProofSignature): Promise<boolean> {
  if (s.key.length !== 65 || s.key[0] !== 0x04 || s.signature.length !== 64) return false;
  try {
    const key = await crypto.subtle.importKey("raw", copy(s.key), { name: "ECDSA", namedCurve: "P-256" }, false, [
      "verify",
    ]);
    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      copy(s.signature),
      copy(signedMessage(s)),
    );
  } catch {
    return false;
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** Why the assertion is not this proof's, from this account's own page, or null. */
function assertionProblem(s: ProofSignature, challenge: Uint8Array, page: { origin: string; rpId: string }): string | null {
  let data: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(s.clientDataJson));
  } catch {
    return "the passkey's client data is not readable";
  }
  if (typeof data !== "object" || data === null) return "the passkey's client data is not readable";
  if (data.type !== "webauthn.get") return "the passkey's client data is not an assertion";
  if (data.challenge !== buf2base64url(challenge)) return "the passkey signed another challenge";
  if (data.origin !== page.origin) return "the passkey was used on another page than the account's own";
  if (data.crossOrigin === true) return "the passkey was used in a frame";
  const auth = s.authenticatorData;
  if (auth.length < 37) return "the passkey's authenticator data is too short";
  if (!sameBytes(auth.subarray(0, 32), sha256(new TextEncoder().encode(page.rpId)))) {
    return "the passkey belongs to another site than the account's own";
  }
  if ((auth[32]! & FLAG_USER_PRESENT) === 0) return "the passkey did not confirm the person was present";
  if ((auth[32]! & FLAG_USER_VERIFIED) === 0) return "the passkey did not verify the person";
  return null;
}

export class ProofVerifier {
  private readonly verified = new Set<string>();

  constructor(private readonly config: ProofVerifierConfig) {}

  /** Verify, with WebCrypto, every passkey signature `entryXdr` carries, and
   *  keep those that verified for `check`. A malformed entry keeps nothing. */
  async prepare(entryXdr: Uint8Array): Promise<void> {
    let signers: ProofSignature[];
    try {
      signers = readPayload(xdr.SorobanAuthorizationEntry.fromXDR(entryXdr)).signers;
    } catch {
      return;
    }
    for (const s of signers) {
      if (await webCryptoVerifies(s)) this.verified.add(triple(s));
    }
  }

  /** The port's `check`. Throws (a port error) only on an envelope that is
   *  not one proof call, which the core never builds. */
  check(networkPassphrase: string, envelopeXdr: Uint8Array, snapshot: LedgerSnapshot): Verdict {
    const refuse = (val: string): Verdict => ({ tag: "refused", val });
    const envelope = xdr.expectUnionVariant(xdr.TransactionEnvelope.fromXDR(envelopeXdr), "envelopeTypeTx").v1;
    const op = envelope.tx.operations[0];
    const entry = op ? xdr.expectUnionVariant(op.body, "invokeHostFunction").invokeHostFunctionOp.auth[0] : undefined;
    if (!entry) throw new Error("the envelope carries no authorization entry");
    const credentials = xdr.expectUnionVariant(entry.credentials, "sorobanCredentialsAddress").address;
    const account = Address.fromScAddress(credentials.address).toString();

    const verifier = this.config.webauthnVerifier;
    if (!verifier) return refuse("this build has no WebAuthn verifier to check a passkey against");

    let payload: ReturnType<typeof readPayload>;
    try {
      payload = readPayload(entry);
    } catch {
      return refuse("the proof's signature is not a passkey signature");
    }
    if (payload.ruleIds.length !== 1 || payload.ruleIds[0] !== PROOF_RULE_ID) {
      return refuse("the proof does not name the account's first rule");
    }
    if (payload.signers.length !== 1) return refuse("the proof must carry exactly one passkey signature");
    const proof = payload.signers[0]!;
    if (proof.verifier !== verifier) return refuse("the proof's passkey is not checked by this wallet's verifier");

    // Rule 0, then the signer entries it names.
    const rule = lookup(snapshot, ruleLedgerKey(account, PROOF_RULE_ID));
    if (rule === "unknown") return { tag: "needs-state", val: [new Uint8Array(ruleLedgerKey(account, PROOF_RULE_ID).toXDR())] };
    if (rule === "absent") return refuse("the account has no first rule");
    let signerIds: number[];
    try {
      const r = struct(rule);
      const validUntil = field(r, "valid_until");
      if (validUntil.type === "scvU32" && validUntil.u32 < snapshot.sequence) {
        return refuse("the account's first rule has expired");
      }
      signerIds = (xdr.expectUnionVariant(field(r, "signer_ids"), "scvVec").vec ?? []).map(
        (v) => xdr.expectUnionVariant(v, "scvU32").u32,
      );
    } catch {
      return refuse("the account's first rule is not readable");
    }
    const missing = signerIds
      .map((id) => signerLedgerKey(account, id))
      .filter((k) => lookup(snapshot, k) === "unknown");
    if (missing.length > 0) return { tag: "needs-state", val: missing.map((k) => new Uint8Array(k.toXDR())) };
    const listed = signerIds.some((id) => {
      const val = lookup(snapshot, signerLedgerKey(account, id));
      if (typeof val === "string") return false;
      try {
        const s = external(field(struct(val), "signer"));
        return !!s && s.verifier === proof.verifier && sameBytes(s.key, proof.key);
      } catch {
        return false;
      }
    });
    if (!listed) return refuse("the passkey that signed is not a signer of the account's first rule");

    const challenge = proofChallenge(
      proofPreimage(
        networkPassphrase,
        account,
        BigInt.asUintN(64, credentials.nonce).toString(16).padStart(16, "0"),
        credentials.signatureExpirationLedger,
      ),
    );
    const problem = assertionProblem(proof, challenge, this.config.accountPage(account));
    if (problem) return refuse(problem);
    if (!this.verified.has(triple(proof))) return refuse("the passkey's signature does not verify");
    return { tag: "accepted" };
  }
}
