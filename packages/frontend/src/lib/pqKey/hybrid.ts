/**
 * The hybrid account as documents and rules: pure, so its shapes are tested
 * without a chain.
 *
 * A hybrid account's document declares two signers, the passkey (`admin`,
 * under the WebAuthn verifier) and its derived ML-DSA key (`pq`, under
 * `perch-mldsa-verifier` from `perch/verifiers`, holding `sha256(public
 * key)`), and every rule the passkey signs is `all[admin, pq]`. A call needs
 * both signatures: a forged P-256 signature alone signs nothing, and neither
 * does a copied ML-DSA seed alone.
 *
 * The ML-DSA signer is recognised by its verifier, never by its key's
 * length: the document names each verifier, and a Perch 0.6.0 account's
 * compiler checked that name against `perch/verifiers` when it applied the
 * document.
 */

import { bytesToHex } from '@noble/hashes/utils.js';
import { parsePolicyDoc, type PolicyDoc, type SignerKey } from '@stellar-registry/perch';

/** The derived key's signer id. */
export const MAIN_PQ_SIGNER = 'pq';
/** The verifier's name in `perch/verifiers`. */
export const MLDSA_VERIFIER = 'perch-mldsa-verifier';

export interface PublishedVerifier {
  verifier: string;
  /** `<name>@<version>`, as `perch/verifiers` publishes it. */
  verifierName: string;
}

/** Whether `verifierName` (`<name>@<version>`) is the ML-DSA verifier. */
export function isMlDsaVerifierName(verifierName: unknown): boolean {
  return typeof verifierName === 'string' && verifierName.split('@')[0] === MLDSA_VERIFIER;
}

/**
 * `base` with the derived key added beside the passkey `passkeyId`: the
 * signer `pq`, and `pq` in every `all` rule that names the passkey, so each
 * of those rules needs both. On a first apply `base` is the account's
 * baseline (`docDraft.adminBaseline`), whose one rule is the admin rule
 * `admin` (self-admin or any-contract). Throws when `base` already declares
 * `pq` or has no rule the passkey signs alone or with others.
 */
export function withMainPqKey(
  base: PolicyDoc,
  passkeyId: string,
  verifier: PublishedVerifier,
  commitment: Uint8Array,
): PolicyDoc {
  if (commitment.length !== 32) throw new Error('the ML-DSA key commitment is 32 bytes');
  if (!isMlDsaVerifierName(verifier.verifierName)) throw new Error(`${verifier.verifierName} is not ${MLDSA_VERIFIER}`);
  if (base.signers.some((s) => s.id === MAIN_PQ_SIGNER)) throw new Error('This Nido already has a post-quantum key.');
  const names = (r: PolicyDoc['rules'][number]) =>
    r.principals.type === 'all' && r.principals.signers.includes(passkeyId);
  if (!base.rules.some(names)) throw new Error(`No rule names the passkey "${passkeyId}".`);
  return parsePolicyDoc({
    ...base,
    signers: [
      ...base.signers,
      { id: MAIN_PQ_SIGNER, verifier: verifier.verifier, 'verifier-name': verifier.verifierName, key: bytesToHex(commitment) },
    ],
    rules: base.rules.map((r) =>
      names(r) && r.principals.type === 'all'
        ? { ...r, principals: { ...r.principals, signers: [...r.principals.signers, MAIN_PQ_SIGNER] } }
        : r,
    ),
  });
}

/** The verifier addresses `doc` declares under the ML-DSA verifier's name,
 *  each with that name (`perch-mldsa-verifier@<version>`). */
export function mlDsaVerifiersOf(doc: PolicyDoc | null): Map<string, string> {
  const out = new Map<string, string>();
  for (const s of doc?.signers ?? []) {
    const name = (s as { 'verifier-name'?: unknown })['verifier-name'];
    if ('verifier' in s && isMlDsaVerifierName(name)) out.set(s.verifier, name as string);
  }
  return out;
}

/** Whether `rule` of `doc` is a hybrid rule: an `all` rule naming an ML-DSA
 *  signer together with another signer. */
export function isHybridRule(doc: PolicyDoc, rule: PolicyDoc['rules'][number]): boolean {
  const pq = new Set(
    doc.signers
      .filter((s) => 'verifier' in s && isMlDsaVerifierName((s as { 'verifier-name'?: unknown })['verifier-name']))
      .map((s) => s.id),
  );
  return (
    rule.principals.type === 'all' &&
    rule.principals.signers.some((id) => pq.has(id)) &&
    rule.principals.signers.some((id) => !pq.has(id))
  );
}

/** Whether `doc` is a hybrid account's: it has a hybrid rule. A rule the
 *  ML-DSA key satisfies alone (a backup key's) does not make it one. */
export function isHybridDoc(doc: PolicyDoc | null | undefined): boolean {
  return !!doc && doc.rules.some((r) => isHybridRule(doc, r));
}

/** What signing under a rule takes from this device. */
export interface RuleCosigners {
  /** The rule's ML-DSA signer, which this device derives from its passkey. */
  pq: { verifier: string; commitment: string } | null;
  /** Signers neither this passkey nor its derived key can sign for. */
  others: number;
}

/**
 * Sort a rule's signers (as `configuration()` returns them) into this
 * device's passkey (`passkeyHex`), its derived ML-DSA key (an External signer
 * whose verifier is in `mlDsaVerifiers`), and the rest. A rule with more
 * than one ML-DSA signer is not one this device made, so the extra ones
 * count as others.
 */
export function ruleCosigners(
  signers: readonly SignerKey[],
  passkeyHex: string,
  mlDsaVerifiers: { has(verifier: string): boolean },
): RuleCosigners {
  const wanted = passkeyHex.toLowerCase();
  let pq: RuleCosigners['pq'] = null;
  let others = 0;
  for (const s of signers) {
    if (s.kind === 'external' && bytesToHex(s.key) === wanted) continue;
    if (s.kind === 'external' && mlDsaVerifiers.has(s.verifier) && pq === null) {
      pq = { verifier: s.verifier, commitment: bytesToHex(s.key) };
      continue;
    }
    others++;
  }
  return { pq, others };
}

/** Whether a rule names any External signer besides `passkeyHex`: only then
 *  does signing need the document to tell an ML-DSA signer apart. */
export function hasOtherExternalSigner(signers: readonly SignerKey[], passkeyHex: string): boolean {
  const wanted = passkeyHex.toLowerCase();
  return signers.some((s) => s.kind === 'external' && bytesToHex(s.key) !== wanted);
}
