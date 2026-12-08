/**
 * The post-quantum key on this device's Nido: what the chain says it holds,
 * and the passkey-signed changes that add or remove it, through the wallet's
 * own signing path (the relayer where the build has one).
 *
 * The key's seed lives in this browser (`custody.ts`), under
 * `nido:<network>:pq-key:<account>`. It is saved as pending before the
 * passkey-signed change is submitted, and kept until the change has landed
 * or can no longer land, so a key the chain enrols is never one this
 * browser lost.
 */

import { hexToBytes } from "@noble/hashes/utils.js";
import { loadCredential, nidoKey, parsePolicyDocJson, type PolicyDoc } from "@nidohq/passkey-sdk";
import { canonicalJson } from "@stellar-registry/perch";
import { Address, Contract, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { NATIVE_SAC_ID, NETWORK_PASSPHRASE, RPC_URL } from "../network";
import { fetchAppliedDocument, fetchUnappliedBaseline } from "../policy/docPolicyFetch";
import { simulateView } from "../policyChainFetch";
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
  newPrfSalt,
  parseKeyRecord,
  prfRecord,
  recordSeed,
  seedToMnemonic,
  type KeyRecord,
} from "./custody";
import { keyFromSeed, newSeed, signSigData } from "./key";
import {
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

/** The key record this browser keeps for `account`, with its enrolment
 *  state. */
export interface StoredKey {
  record: KeyRecord;
  kind: VerifierSource["kind"];
  /** Set until the enrolment is known to have landed: when it stops being
   *  able to. */
  pendingUntil?: number;
}

const storageKey = (account: string) => nidoKey(`pq-key:${account}`);

export function loadStoredKey(account: string, store: Pick<Storage, "getItem"> = localStorage): StoredKey | null {
  try {
    const raw = store.getItem(storageKey(account));
    if (!raw) return null;
    const v = JSON.parse(raw) as StoredKey;
    const record = parseKeyRecord(JSON.stringify(v.record));
    if (!record || (v.kind !== "registered" && v.kind !== "test")) return null;
    return { record, kind: v.kind, ...(typeof v.pendingUntil === "number" ? { pendingUntil: v.pendingUntil } : {}) };
  } catch {
    return null;
  }
}

export function saveStoredKey(account: string, key: StoredKey, store: Pick<Storage, "setItem"> = localStorage): void {
  store.setItem(storageKey(account), JSON.stringify(key));
}

export function forgetStoredKey(account: string, store: Pick<Storage, "removeItem"> = localStorage): void {
  store.removeItem(storageKey(account));
}

/** What to do with a stored key given what the chain holds: keep it
 *  (`keep`), drop a pending one whose enrolment can no longer land
 *  (`drop`), or wait for a pending one that still may (`wait`). */
export function settleStoredKey(key: StoredKey, onChain: boolean, now: number): "keep" | "drop" | "wait" {
  if (key.pendingUntil === undefined || onChain) return "keep";
  return now > key.pendingUntil ? "drop" : "wait";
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

/** The key the chain holds for `source`'s kind. */
export interface OnChainKey {
  /** `sha256` of the key, hex, for a backup; unknown (`null`) for a grant,
   *  whose signers are read only by id. */
  commitment: string | null;
  /** The test key's grant and rule ids. */
  grant?: { grantId: number; ruleId: number };
}

export async function readOnChainKey(account: string, source: VerifierSource): Promise<OnChainKey | null> {
  if (source.kind === "registered") {
    const { doc, applied } = await currentDoc(account);
    const backup = applied ? backupKeyOf(doc) : null;
    return backup ? { commitment: backup.commitment } : null;
  }
  const { found } = await locateTestGrant(account);
  return found ? { commitment: null, grant: found } : null;
}

/** The passkey gave no PRF secret and the dev fallback was not accepted:
 *  nothing was submitted. */
export class NoPrf extends Error {
  constructor() {
    super("This passkey can't encrypt the key (no WebAuthn PRF). Nothing was changed.");
    this.name = "NoPrf";
  }
}

export interface Enrolment {
  /** The 24-word backup, shown once. */
  phrase: string;
  hash: string;
}

/** A new ML-DSA-65 key, enrolled for `source` with one passkey approval,
 *  whose PRF secret also seals the key's seed. */
export async function enrolKey(
  account: string,
  source: VerifierSource,
  opts: { allowDevRaw: boolean; onProgress?: (message: string) => void },
): Promise<Enrolment> {
  const seed = newSeed();
  const key = keyFromSeed(seed);
  const salt = newPrfSalt();
  const prf = {
    salt,
    async use(output: Uint8Array | null) {
      const cred = loadCredential(account)?.credentialId;
      if (!cred) throw new Error("This device has no passkey for this Nido.");
      let record: KeyRecord;
      if (output) {
        record = await prfRecord({ seed, publicKey: key.publicKey, commitment: key.commitment, credentialId: cred, salt, prfOutput: output });
      } else if (opts.allowDevRaw) {
        record = devRawRecord({ seed, publicKey: key.publicKey, commitment: key.commitment });
      } else {
        throw new NoPrf();
      }
      saveStoredKey(account, { record, kind: source.kind, pendingUntil: Date.now() + PENDING_WINDOW_MS });
      opts.onProgress?.("Submitting…");
    },
  };

  let hash: string;
  try {
    if (source.kind === "registered") {
      const { doc, revision } = await currentDoc(account);
      const next = withBackupKey(doc, source, key.commitment);
      opts.onProgress?.("Approve with your passkey to add the backup key…");
      ({ hash } = await applyDocWithPasskey({ account, doc: next, baseRevision: revision, prf }));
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
      ({ hash } = await signAndSubmit({ account, operation, prf }));
    }
  } catch (err) {
    // Refused before it was sent: nothing can land.
    if (err instanceof NoPrf) forgetStoredKey(account);
    throw err;
  }
  const stored = loadStoredKey(account);
  if (stored) saveStoredKey(account, { record: stored.record, kind: stored.kind });
  return { phrase: seedToMnemonic(seed), hash };
}

/** Remove the key `onChain` describes, with one passkey approval, and
 *  forget the seed. */
export async function removeKey(account: string, source: VerifierSource, onChain: OnChainKey): Promise<string> {
  let hash: string;
  if (source.kind === "registered") {
    const { doc, revision } = await currentDoc(account);
    ({ hash } = await applyDocWithPasskey({ account, doc: withoutBackupKey(doc), baseRevision: revision }));
  } else {
    if (!onChain.grant) throw new Error("No test key grant to remove.");
    const operation = new Contract(account).call("remove_grant", xdr.ScVal.scvU32(onChain.grant.grantId));
    ({ hash } = await signAndSubmit({ account, operation }));
  }
  forgetStoredKey(account);
  return hash;
}

/** The stored key's seed: a passkey prompt that only unlocks it, for a PRF
 *  record; none for the dev fallback. */
export async function unlockSeed(account: string, record: KeyRecord): Promise<Uint8Array> {
  if (record.custody.kind === "dev-raw") return recordSeed(record);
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

/** The zero transfer, signed by the test key alone under its grant rule.
 *  `tamper` flips one signature bit and only simulates, to show the
 *  account refuses it. */
export async function transferWithKey(
  account: string,
  source: VerifierSource,
  seed: Uint8Array,
  ruleId: number,
  tamper = false,
): Promise<KeySignedCall> {
  const key = keyFromSeed(seed);
  return signAndSubmitWithKey({
    account,
    operation: zeroTransfer(account),
    ruleId,
    submit: !tamper,
    async sign(digest) {
      const signature = signSigData(key, digest);
      // A byte inside the 3,309-byte signature (the XDR ends in 3 padding
      // bytes, and the public key comes first).
      if (tamper) signature[signature.length - 1000]! ^= 1;
      return { signer: { kind: "external", verifier: source.verifier, key: key.commitment }, signature };
    },
  });
}

/** The same zero transfer made by the account itself (`execute`) and signed
 *  with this device's passkey under its own rule, measured the same way. */
export async function transferWithPasskey(account: string): Promise<KeySignedCall> {
  const me = Address.fromString(account).toScVal();
  const operation = new Contract(account).call(
    "execute",
    Address.fromString(NATIVE_SAC_ID).toScVal(),
    xdr.ScVal.scvSymbol("transfer"),
    xdr.ScVal.scvVec([me, me, nativeToScVal(0n, { type: "i128" })]),
  );
  const passkey = await devicePasskeySigner(account);
  return signAndSubmitWithKey({ account, operation, ruleId: passkey.ruleId, sign: passkey.sign });
}
