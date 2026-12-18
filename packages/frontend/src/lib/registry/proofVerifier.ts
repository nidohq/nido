// The registry core's `verifier` port (crates/registry/wit/registry.wit), for
// ownership proofs (ownershipProof.ts). The core has already checked that the
// entry is the challenge's own: this browser issued the nonce and has not used
// it, the expiry is the challenge's and has not passed, the account is the
// challenge's, and the call is the proof's. This decides whether the passkey
// that signed it signs for the account, from the ledger entries the host read
// with getLedgerEntries:
//
// - the account's rule set, as a Perch 0.6.0 account stores it (`RuleSet`:
//   its signer table and its rule records, `perch-smart-account`
//   `rules.rs`). The rule the proof names must be an admin rule chosen from
//   that record, never by a fixed id: one that manages the account (Perch
//   rule-eval's `manages_account`) in either shape, self-admin (scoped to
//   the account itself, any of its functions) or any-contract (snapshot 4:
//   every contract but a list the account is not in, every function but
//   ones the account does not expose); no conditions, cap, grant or exact
//   root, not expired, and naming the proof's signer, a passkey under this
//   build's WebAuthn verifier. An account that stores no rule set (an older
//   account version) is refused;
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

import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { sha256 } from "@noble/hashes/sha2.js";
import type { LedgerSnapshot } from "@nidohq/registry/types";
import { buf2base64url } from "@nidohq/passkey-sdk";
import { bytesToHex, proofChallenge, proofPreimage } from "./ownershipProof";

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

/** The LedgerKey of the account's rule set, as a Perch 0.6.0 account stores
 *  it: persistent contract data under the symbol `RuleSet`. */
export function ruleSetLedgerKey(account: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(account).toScAddress(),
      key: xdr.ScVal.scvSymbol("RuleSet"),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

const hexOf = (b: Uint8Array) => bytesToHex(b);
const keyHex = (k: xdr.LedgerKey | Uint8Array) => hexOf(k instanceof Uint8Array ? k : new Uint8Array(k.toXDR()));

/** A contract-data value in the snapshot, `absent`, or `unknown`. */
function lookup(snapshot: LedgerSnapshot, key: xdr.LedgerKey): xdr.ScVal | "absent" | "unknown" {
  const wanted = keyHex(key);
  if (snapshot.absentKeys.some((k) => keyHex(k) === wanted)) return "absent";
  if (key.type !== "contractData") return "unknown";
  const data = key.contractData;
  const contract = hexOf(new Uint8Array(data.contract.toXDR()));
  const storageKey = hexOf(new Uint8Array(data.key.toXDR()));
  for (const e of snapshot.entries) {
    const entry = xdr.LedgerEntry.fromXDR(e.entryXdr);
    if (entry.data.type !== "contractData") continue;
    const d = entry.data.contractData;
    if (
      hexOf(new Uint8Array(d.contract.toXDR())) === contract &&
      hexOf(new Uint8Array(d.key.toXDR())) === storageKey &&
      d.durability.name === data.durability.name
    ) {
      return d.val;
    }
  }
  return "unknown";
}

function vec(val: xdr.ScVal): xdr.ScVal[] {
  if (val.type !== "scvVec" || !val.vec) throw new Error("not a vector");
  return val.vec;
}

function bytesOf(val: xdr.ScVal): Uint8Array {
  if (val.type !== "scvBytes") throw new Error("not bytes");
  return new Uint8Array(val.bytes.toBytes());
}

function u32Of(val: xdr.ScVal): number {
  if (val.type !== "scvU32") throw new Error("not a u32");
  return val.u32;
}

const isVoid = (val: xdr.ScVal) => val.type === "scvVoid";

/** A Soroban struct (an ScMap with Symbol keys) as a field lookup. */
function struct(val: xdr.ScVal): Map<string, xdr.ScVal> {
  if (val.type !== "scvMap" || !val.map) throw new Error("not a struct");
  return new Map(val.map.map((e) => [e.key.type === "scvSymbol" ? e.key.sym.toString() : "", e.val]));
}

function field(s: Map<string, xdr.ScVal>, name: string): xdr.ScVal {
  const v = s.get(name);
  if (!v) throw new Error(`missing ${name}`);
  return v;
}

/** An External signer as an `ScVal::Vec([Symbol("External"), Address, Bytes])`. */
interface External {
  verifier: string;
  key: Uint8Array;
}

function external(val: xdr.ScVal): External | null {
  if (val.type !== "scvVec" || !val.vec) return null;
  const parts = val.vec;
  if (parts.length !== 3 || parts[0]!.type !== "scvSymbol") return null;
  if (parts[0]!.sym.toString() !== "External") return null;
  return { verifier: Address.fromScVal(parts[1]!).toString(), key: bytesOf(parts[2]!) };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** The contract a snapshot-4 any-contract rule stores as its contract: the
 *  one whose id is all zeros (`perch_rule_eval::NO_CONTRACT`), naming none. */
const NO_CONTRACT = StrKey.encodeContract(Buffer.alloc(32));

/** The functions an any-contract rule leaves out (rule-eval's
 *  `any_contract_excluded_functions`): the guardian approvals and the token
 *  admin functions. The account exposes none of them, so a rule leaving out
 *  only these still manages it. */
const ANY_CONTRACT_EXCLUDED_FUNCTIONS = new Set([
  "submit_guardian",
  "approve_change",
  "mint",
  "clawback",
  "set_admin",
  "set_authorized",
]);

const symbolOf = (val: xdr.ScVal | undefined) => (val?.type === "scvSymbol" ? val.sym.toString() : undefined);

/** Whether a stored rule's `(contract, functions)` reach every function of
 *  `account`: `AnyExcept([])` on the account itself (self-admin), or
 *  `AnyContract(contracts, functions)` on `NO_CONTRACT` whose contracts
 *  leave the account in and whose functions are only ones it does not
 *  expose (any-contract). */
function reachesAccount(contract: xdr.ScVal, functions: xdr.ScVal, account: string): boolean {
  const [scope, ...lists] = vec(functions);
  const target = Address.fromScVal(contract).toString();
  switch (symbolOf(scope)) {
    case "AnyExcept":
      return target === account && lists.length === 1 && vec(lists[0]!).length === 0;
    case "AnyContract":
      return (
        target === NO_CONTRACT &&
        lists.length === 2 &&
        vec(lists[0]!).every((c) => Address.fromScVal(c).toString() !== account) &&
        vec(lists[1]!).every((f) => ANY_CONTRACT_EXCLUDED_FUNCTIONS.has(symbolOf(f) ?? ""))
      );
    default:
      return false;
  }
}

/** One rule record of a 0.6.0 rule set, as far as the proof reads it. */
export interface AdminRule {
  id: number;
  signers: External[];
}

/**
 * The admin rules in a 0.6.0 `RuleSet` value at ledger `sequence`: the
 * records whose stored rule reaches every function of `account`
 * (`reachesAccount`: self-admin, or snapshot 4's any-contract), with no
 * conditions, no cap, no grant generation and no exact root, and has not
 * expired; each with the External signers its positions name in the signer
 * table. Throws on a value that is not a rule set.
 *
 * `RuleSet(signers, records)`; `RuleRecord(id, name, policies, rule)`;
 * `StoredRule(contract, functions, conditions, signer positions, threshold,
 * caps, last ledger, grant generation, exact root)`; `StoredFunctions` is
 * `AnyExcept(fns)`, `Only(fns)`, or (snapshot 4) `AnyContract(contracts,
 * fns)`.
 */
export function accountAdminRules(ruleSet: xdr.ScVal, account: string, sequence: number): AdminRule[] {
  const [table, records] = vec(ruleSet);
  const signers = vec(table!).map(external);
  const out: AdminRule[] = [];
  for (const record of vec(records!)) {
    const [id, , , rule] = vec(record);
    const [contract, functions, conditions, positions, , caps, validUntil, generation, root] = vec(rule!);
    if (!reachesAccount(contract!, functions!, account)) continue;
    if (vec(conditions!).length !== 0 || vec(caps!).length !== 0) continue;
    if (!isVoid(generation!) || !isVoid(root!)) continue;
    if (!isVoid(validUntil!) && u32Of(validUntil!) < sequence) continue;
    const named = vec(positions!).map((p) => signers[u32Of(p)]);
    out.push({ id: u32Of(id!), signers: named.filter((s): s is External => !!s) });
  }
  return out;
}

interface ProofSignature extends External {
  authenticatorData: Uint8Array;
  clientDataJson: Uint8Array;
  signature: Uint8Array;
}

/** The signers and rule ids of an entry's `AuthPayload`. */
function readPayload(entry: xdr.SorobanAuthorizationEntry): { ruleIds: number[]; signers: ProofSignature[] } {
  if (entry.credentials.type !== "sorobanCredentialsAddress") throw new Error("not address credentials");
  const payload = struct(entry.credentials.address.signature);
  const ruleIds = vec(field(payload, "context_rule_ids")).map(u32Of);
  const map = field(payload, "signers");
  if (map.type !== "scvMap" || !map.map) throw new Error("no signers");
  const signers: ProofSignature[] = [];
  for (const e of map.map) {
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

const triple = (s: ProofSignature) => `${hexOf(s.key)}:${hexOf(signedMessage(s))}:${hexOf(s.signature)}`;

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
    const envelope = xdr.TransactionEnvelope.fromXDR(envelopeXdr);
    if (envelope.type !== "envelopeTypeTx") throw new Error("the envelope is not a transaction");
    const op = envelope.v1.tx.operations[0];
    if (op?.body.type !== "invokeHostFunction") throw new Error("the envelope carries no contract call");
    const entry = op.body.invokeHostFunctionOp.auth[0];
    if (!entry || entry.credentials.type !== "sorobanCredentialsAddress") {
      throw new Error("the envelope carries no authorization entry");
    }
    const credentials = entry.credentials.address;
    const account = Address.fromScAddress(credentials.address).toString();

    const verifier = this.config.webauthnVerifier;
    if (!verifier) return refuse("this build has no WebAuthn verifier to check a passkey against");

    let payload: ReturnType<typeof readPayload>;
    try {
      payload = readPayload(entry);
    } catch {
      return refuse("the proof's signature is not a passkey signature");
    }
    if (payload.ruleIds.length !== 1) return refuse("the proof must name exactly one rule");
    if (payload.signers.length !== 1) return refuse("the proof must carry exactly one passkey signature");
    const proof = payload.signers[0]!;
    if (proof.verifier !== verifier) return refuse("the proof's passkey is not checked by this wallet's verifier");

    // The account's rule set, and in it the admin rule the proof names.
    const key = ruleSetLedgerKey(account);
    const ruleSet = lookup(snapshot, key);
    if (ruleSet === "unknown") return { tag: "needs-state", val: [new Uint8Array(key.toXDR())] };
    if (ruleSet === "absent") return refuse("the account stores no rule set; its version can't be checked here");
    let admins: AdminRule[];
    try {
      admins = accountAdminRules(ruleSet, account, snapshot.sequence);
    } catch {
      return refuse("the account's rule set is not readable");
    }
    const named = admins.find((r) => r.id === payload.ruleIds[0]);
    if (!named) return refuse("the proof does not name one of the account's admin rules");
    if (!named.signers.some((s) => s.verifier === verifier && sameBytes(s.key, proof.key))) {
      return refuse("the passkey that signed is not a signer of the account's admin rule");
    }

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
