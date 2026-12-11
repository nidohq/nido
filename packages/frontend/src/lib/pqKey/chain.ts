/**
 * The post-quantum key on this device's Nido: what the chain says it holds,
 * and the passkey-signed changes that add or remove it, through the wallet's
 * own signing path (the relayer where the build has one).
 *
 * A backup key's custody is its 24-word phrase, confirmed before it is
 * enrolled; this browser may also keep a copy sealed with the passkey's PRF
 * output. A test key's copy is in this browser (`custody.ts`). The record is
 * kept under `nido:<network>:pq-key:<account>` for a backup key and
 * `nido:<network>:pq-test-key:<account>` for a test key. It is saved as
 * pending before the passkey-signed change is submitted, and kept until the
 * change has landed or can no longer land, so a key the chain enrols is never
 * one this browser lost. A stored key is the account's only when its
 * commitment is the one the chain holds.
 */

import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { loadCredential, nidoKey, parsePolicyDocJson, type PolicyDoc } from "@nidohq/passkey-sdk";
import { canonicalJson } from "@stellar-registry/perch";
import { Address, Contract, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { NATIVE_SAC_ID, NETWORK_PASSPHRASE, RPC_URL } from "../network";
import { fetchAppliedDocument, fetchUnappliedBaseline } from "../policy/docPolicyFetch";
import { resolveSignerRule, simulateView } from "../policyChainFetch";
import {
  applyDocWithPasskey,
  devicePasskeySigner,
  passkeyPrfSecret,
  signAndSubmit,
  signAndSubmitWithKey,
  type KeySignedCall,
} from "../primaryPasskeySigner";
import {
  devRawRecord,
  mnemonicToSeed,
  newPrfSalt,
  parseKeyRecord,
  phraseRecord,
  prfRecord,
  recordSeed,
  seedToMnemonic,
  type KeyRecord,
} from "./custody";
import { keyFromSeed, newSeed, signSigData } from "./key";
import {
  BACKUP_RULE,
  backupKeyOf,
  placeTestGrant,
  TEST_GRANT_IDS,
  testGrantDoc,
  withBackupKey,
  withoutBackupKey,
  type GrantView,
} from "./plan";
import type { RegistryReads, VerifierSource } from "./verifierSource";

/** How long a pending enrolment may still land after it is signed: well past
 *  the relayer's and the classic path's transaction lifetimes. */
export const PENDING_WINDOW_MS = 10 * 60 * 1000;

export type KeyKind = VerifierSource["kind"];

/** The key record this browser keeps for `account`, with its enrolment
 *  state. */
export interface StoredKey {
  record: KeyRecord;
  /** Set until the enrolment is known to have landed: when it stops being
   *  able to. */
  pendingUntil?: number;
}

const storageKey = (account: string, kind: KeyKind) =>
  nidoKey(`${kind === "test" ? "pq-test-key" : "pq-key"}:${account}`);

export function loadStoredKey(
  account: string,
  kind: KeyKind,
  store: Pick<Storage, "getItem"> = localStorage,
): StoredKey | null {
  try {
    const raw = store.getItem(storageKey(account, kind));
    if (!raw) return null;
    const v = JSON.parse(raw) as StoredKey;
    const record = parseKeyRecord(JSON.stringify(v.record));
    if (!record) return null;
    return { record, ...(typeof v.pendingUntil === "number" ? { pendingUntil: v.pendingUntil } : {}) };
  } catch {
    return null;
  }
}

export function saveStoredKey(
  account: string,
  kind: KeyKind,
  key: StoredKey,
  store: Pick<Storage, "setItem"> = localStorage,
): void {
  store.setItem(storageKey(account, kind), JSON.stringify(key));
}

export function forgetStoredKey(account: string, kind: KeyKind, store: Pick<Storage, "removeItem"> = localStorage): void {
  store.removeItem(storageKey(account, kind));
}

/** What to do with a stored key given the commitment of the key the chain
 *  holds (`null` for none). The chain's own key is kept (`keep`), which
 *  settles a pending one. Any other pending key is waited for while its
 *  enrolment may still land (`wait`) and dropped after (`drop`). A settled
 *  key is dropped once the chain holds a different one, and left alone while
 *  the chain holds none. */
export function settleStoredKey(key: StoredKey, onChain: string | null, now: number): "keep" | "drop" | "wait" {
  if (onChain === key.record.commitment) return "keep";
  if (key.pendingUntil !== undefined) return now > key.pendingUntil ? "drop" : "wait";
  return onChain === null ? "keep" : "drop";
}

const server = () => new rpc.Server(RPC_URL);

/** `perch/verifiers` reads over simulation. */
export const registryReads: RegistryReads = {
  async currentVersion(registry, name) {
    const v = await simulateView(server(), new Contract(registry), "current_version", nativeToScVal(name, { type: "string" }));
    return String(scValToNative(v));
  },
  async fetchHash(registry, name, version) {
    const v = await simulateView(
      server(),
      new Contract(registry),
      "fetch_hash",
      nativeToScVal(name, { type: "string" }),
      nativeToScVal(version, { type: "string" }),
    );
    return new Uint8Array(scValToNative(v) as Uint8Array);
  },
};

/** The account's applied document (or its first-apply baseline) and the
 *  revision it was read at. */
async function currentDoc(account: string): Promise<{ doc: PolicyDoc; revision: bigint; applied: boolean }> {
  const { revision, json } = await fetchAppliedDocument(account);
  if (json) return { doc: parsePolicyDocJson(json), revision, applied: true };
  const baseline = await fetchUnappliedBaseline(account, NETWORK_PASSPHRASE);
  if (!baseline) throw new Error("Could not read this Nido's passkey to build its document.");
  return { doc: baseline, revision, applied: false };
}

async function readGrant(account: string, id: number): Promise<GrantView | null> {
  const v = scValToNative(await simulateView(server(), new Contract(account), "grant", xdr.ScVal.scvU32(id)));
  if (!v) return null;
  const g = v as { rules: { id: number | bigint; name: string }[] };
  return { rules: g.rules.map((r) => ({ id: Number(r.id), name: String(r.name) })) };
}

/** Where the test key's grant is, or the first free grant id: read in order,
 *  stopping at the first free id. */
async function locateTestGrant(account: string): Promise<ReturnType<typeof placeTestGrant>> {
  const reads: { id: number; grant: GrantView | null }[] = [];
  for (const id of TEST_GRANT_IDS) {
    const grant = await readGrant(account, id);
    reads.push({ id, grant });
    if (grant === null) break;
  }
  return placeTestGrant(reads);
}

/** The test key's grant, if the account has one. */
export async function readTestGrant(account: string): Promise<{ grantId: number; ruleId: number } | null> {
  return (await locateTestGrant(account)).found;
}

/** `sha256` of the key a grant's signer holds, hex: the key bytes of the
 *  External signer in `grant_signers(id)`. Empty when it has none. */
async function grantKeyCommitment(account: string, grantId: number): Promise<string> {
  const v = scValToNative(await simulateView(server(), new Contract(account), "grant_signers", xdr.ScVal.scvU32(grantId)));
  const external = (Array.isArray(v) ? v : []).find((s) => Array.isArray(s) && s[0] === "External");
  return external ? bytesToHex(new Uint8Array(external[2] as Uint8Array)) : "";
}

/** The key the chain holds for `source`'s kind. */
export interface OnChainKey {
  /** `sha256` of the key, hex. */
  commitment: string;
  /** The test key's grant and rule ids. */
  grant?: { grantId: number; ruleId: number };
}

export async function readOnChainKey(account: string, source: VerifierSource): Promise<OnChainKey | null> {
  if (source.kind === "registered") {
    const { doc, applied } = await currentDoc(account);
    const backup = applied ? backupKeyOf(doc) : null;
    return backup ? { commitment: backup.commitment } : null;
  }
  const found = await readTestGrant(account);
  return found ? { commitment: await grantKeyCommitment(account, found.grantId), grant: found } : null;
}

/** The passkey gave no PRF secret, so the test key's seed cannot be
 *  encrypted: nothing was submitted. It may take the dev fallback instead. A
 *  backup key never needs PRF: its phrase is its custody. */
export class NoPrf extends Error {
  constructor() {
    super("This passkey can't encrypt the key (no WebAuthn PRF). Nothing was changed.");
    this.name = "NoPrf";
  }
}

/** The record for a new key. A backup key's phrase was confirmed before
 *  enrolment: with a PRF output its seed is also sealed here, and without one
 *  the record keeps no copy. A test key's seed is sealed under the PRF
 *  output, or kept unencrypted when `allowDevRaw` says so. */
export async function newKeyRecord(args: {
  kind: KeyKind;
  prfOutput: Uint8Array | null;
  allowDevRaw: boolean;
  seed: Uint8Array;
  publicKey: Uint8Array;
  commitment: Uint8Array;
  credentialId: Uint8Array;
  salt: Uint8Array;
}): Promise<KeyRecord> {
  if (args.kind === "registered") {
    return args.prfOutput
      ? prfRecord({ ...args, prfOutput: args.prfOutput, backupConfirmed: true })
      : phraseRecord(args.commitment);
  }
  if (args.prfOutput) return prfRecord({ ...args, prfOutput: args.prfOutput });
  if (args.allowDevRaw) return devRawRecord(args);
  throw new NoPrf();
}

/** A fresh seed for a backup key, and its phrase: shown, and three of its
 *  words typed back, before `enrolKey` enrols it. */
export function newBackupSeed(): { seed: Uint8Array; phrase: string } {
  const seed = newSeed();
  return { seed, phrase: seedToMnemonic(seed) };
}

/** The seed a 24-word phrase encodes, checked against the key the chain
 *  holds (`commitment`, hex). */
export function seedFromPhrase(phrase: string, commitment: string): Uint8Array {
  const seed = mnemonicToSeed(phrase);
  if (bytesToHex(keyFromSeed(seed).commitment) !== commitment) {
    throw new Error("Those 24 words are for a different key.");
  }
  return seed;
}

export interface Enrolment {
  /** The 24-word backup, shown once. */
  phrase: string;
  hash: string;
}

/**
 * An ML-DSA-65 key enrolled for `source` with one passkey approval. Refused
 * while an earlier enrolment may still land.
 *
 * - A backup key (`registered`) is `opts.seed`, whose phrase the holder
 *   already confirmed. With `opts.keepCopy`, the same passkey prompt is asked
 *   for a PRF secret to seal a copy here; without one, or without PRF, this
 *   browser keeps no copy.
 * - A test key is new, sealed under the prompt's PRF secret (or the dev
 *   fallback), and its phrase is returned to show after.
 */
export async function enrolKey(
  account: string,
  source: VerifierSource,
  opts: { seed?: Uint8Array; keepCopy?: boolean; allowDevRaw: boolean; onProgress?: (message: string) => void },
): Promise<Enrolment> {
  const earlier = loadStoredKey(account, source.kind);
  if (earlier?.pendingUntil !== undefined && Date.now() <= earlier.pendingUntil) {
    throw new Error("An earlier change may still be landing. Reload in a few minutes before adding a key.");
  }
  if (source.kind === "registered" && !opts.seed) throw new Error("Confirm the backup key's 24 words before adding it.");
  const seed = opts.seed ?? newSeed();
  const key = keyFromSeed(seed);
  const salt = newPrfSalt();
  const attempt: { record: KeyRecord | null; sent: boolean } = { record: null, sent: false };
  const pending = (record: KeyRecord) => {
    attempt.record = record;
    saveStoredKey(account, source.kind, { record, pendingUntil: Date.now() + PENDING_WINDOW_MS });
  };
  const prf = {
    salt,
    async use(output: Uint8Array | null) {
      const cred = loadCredential(account)?.credentialId;
      if (!cred) throw new Error("This device has no passkey for this Nido.");
      pending(
        await newKeyRecord({
          kind: source.kind,
          prfOutput: output,
          allowDevRaw: opts.allowDevRaw,
          seed,
          publicKey: key.publicKey,
          commitment: key.commitment,
          credentialId: cred,
          salt,
        }),
      );
      opts.onProgress?.("Submitting…");
    },
  };
  const onProgress = (p: { phase: string }) => {
    if (p.phase === "submit") attempt.sent = true;
  };

  let hash: string;
  try {
    if (source.kind === "registered") {
      const { doc, revision } = await currentDoc(account);
      const next = withBackupKey(doc, source, key.commitment);
      opts.onProgress?.("Approve with your passkey to add the backup key…");
      if (!opts.keepCopy) pending(phraseRecord(key.commitment));
      ({ hash } = await applyDocWithPasskey({
        account,
        doc: next,
        baseRevision: revision,
        ...(opts.keepCopy ? { prf } : {}),
        onProgress,
      }));
    } else {
      const { found, free } = await locateTestGrant(account);
      if (found) throw new Error("This Nido already has a post-quantum test key. Remove it before adding another.");
      if (free === null) throw new Error("This Nido has no free grant slot for a test key.");
      const grant = testGrantDoc(NETWORK_PASSPHRASE, source.verifier, key.commitment, NATIVE_SAC_ID);
      const operation = new Contract(account).call(
        "apply_grant",
        xdr.ScVal.scvU32(free),
        xdr.ScVal.scvBytes(new TextEncoder().encode(canonicalJson(grant))),
      );
      opts.onProgress?.("Approve with your passkey to add the test key…");
      ({ hash } = await signAndSubmit({ account, operation, prf, onProgress }));
    }
  } catch (err) {
    // Failed before it was sent: nothing can land.
    if (attempt.record && !attempt.sent) forgetStoredKey(account, source.kind);
    throw err;
  }
  if (attempt.record) saveStoredKey(account, source.kind, { record: attempt.record });
  return { phrase: seedToMnemonic(seed), hash };
}

/** Remove the test key's grant `grantId`, with one passkey approval, and
 *  forget the test key's seed. */
export async function removeTestGrant(account: string, grantId: number): Promise<string> {
  const operation = new Contract(account).call("remove_grant", xdr.ScVal.scvU32(grantId));
  const { hash } = await signAndSubmit({ account, operation });
  forgetStoredKey(account, "test");
  return hash;
}

/** Remove the key `onChain` describes, with one passkey approval, and
 *  forget the seed. */
export async function removeKey(account: string, source: VerifierSource, onChain: OnChainKey): Promise<string> {
  if (source.kind === "test") {
    if (!onChain.grant) throw new Error("No test key grant to remove.");
    return removeTestGrant(account, onChain.grant.grantId);
  }
  const { doc, revision } = await currentDoc(account);
  const { hash } = await applyDocWithPasskey({ account, doc: withoutBackupKey(doc), baseRevision: revision });
  forgetStoredKey(account, "registered");
  return hash;
}

/** The stored key's seed: a passkey prompt that only unlocks it, for a PRF
 *  record; none for the dev fallback. A phrase-only record has no seed to
 *  unlock (use `seedFromPhrase`). */
export async function unlockSeed(account: string, record: KeyRecord): Promise<Uint8Array> {
  if (record.custody.kind !== "prf") return recordSeed(record);
  const out = await passkeyPrfSecret(account, hexToBytes(record.custody.salt));
  if (!out) throw new Error("The passkey gave no PRF secret this time, so the key stays locked.");
  return recordSeed(record, out);
}

/** `transfer(account, account, 0)` on the native XLM token: a call the test
 *  key's grant covers, which moves nothing. */
export function zeroTransfer(account: string): xdr.Operation {
  const me = Address.fromString(account).toScVal();
  return new Contract(NATIVE_SAC_ID).call("transfer", me, me, nativeToScVal(0n, { type: "i128" }));
}

/** The same zero transfer made by the account itself: `execute` on the
 *  account, a call on the account that its admin rules cover, the backup
 *  key's among them. */
export function executeZeroTransfer(account: string): xdr.Operation {
  const me = Address.fromString(account).toScVal();
  return new Contract(account).call(
    "execute",
    Address.fromString(NATIVE_SAC_ID).toScVal(),
    xdr.ScVal.scvSymbol("transfer"),
    xdr.ScVal.scvVec([me, me, nativeToScVal(0n, { type: "i128" })]),
  );
}

/** The zero transfer a key of `kind` signs alone: the test key under its
 *  grant rule calls the token directly; the backup key under its self-admin
 *  rule has the account make it. */
export function keyTransfer(account: string, kind: KeyKind): xdr.Operation {
  return kind === "test" ? zeroTransfer(account) : executeZeroTransfer(account);
}

/** The rule the key `onChain` signs under: the test key's grant rule, or the
 *  backup key's `pq-backup` rule in the account's configuration. */
async function keyRuleId(account: string, onChain: OnChainKey): Promise<number> {
  if (onChain.grant) return onChain.grant.ruleId;
  const rule = await resolveSignerRule(account, onChain.commitment, BACKUP_RULE);
  if (!rule) throw new Error("This Nido has no backup key rule to sign under.");
  return rule.ruleId;
}

/** The key's zero transfer (`keyTransfer`), signed by the ML-DSA key alone.
 *  Sent from this browser's Friendbot-funded testnet key, not the relayer:
 *  these transfers are offered on testnet only, and the relayer refuses
 *  busy roots such as the XLM token (`POOL_CAPACITY`). `tamper` flips one
 *  signature bit and only simulates, to show the account refuses it. */
export async function transferWithKey(
  account: string,
  source: VerifierSource,
  onChain: OnChainKey,
  seed: Uint8Array,
  tamper = false,
): Promise<KeySignedCall> {
  const key = keyFromSeed(seed);
  return signAndSubmitWithKey({
    account,
    operation: keyTransfer(account, source.kind),
    ruleId: await keyRuleId(account, onChain),
    submit: !tamper,
    classic: true,
    async sign(digest) {
      const signature = signSigData(key, digest);
      // A byte inside the 3,309-byte signature (the XDR ends in 3 padding
      // bytes, and the public key comes first).
      if (tamper) signature[signature.length - 1000]! ^= 1;
      return { signer: { kind: "external", verifier: source.verifier, key: key.commitment }, signature };
    },
  });
}

/** The account's own zero transfer (`executeZeroTransfer`), signed with
 *  this device's passkey under its own rule, measured the same way. */
export async function transferWithPasskey(account: string): Promise<KeySignedCall> {
  const passkey = await devicePasskeySigner(account);
  return signAndSubmitWithKey({
    account,
    operation: executeZeroTransfer(account),
    ruleId: passkey.ruleId,
    sign: passkey.sign,
    classic: true,
  });
}
