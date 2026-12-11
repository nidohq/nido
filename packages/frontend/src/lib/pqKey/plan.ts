/**
 * What an ML-DSA key changes on a Nido account, as documents: pure, so the
 * shapes are tested without a chain.
 *
 * - **Backup** (a registered verifier): the account document gains a signer
 *   `pq-backup` and a self-admin rule `pq-backup` that it alone satisfies.
 *   The passkey's rules stay as they are; either can administer the
 *   account, so the key can rotate a lost or broken passkey.
 * - **Test** (the test stack's verifier, previews only): a grant document
 *   with one rule, `pq-test-xlm`, letting the key alone call `transfer` on
 *   the native XLM token for the account. A grant never reaches the account
 *   itself, so this is no backup.
 */

import { bytesToHex } from "@noble/hashes/utils.js";
import { parsePolicyDoc, type PolicyDoc } from "@stellar-registry/perch";

export const BACKUP_SIGNER = "pq-backup";
export const BACKUP_RULE = "pq-backup";
export const TEST_SIGNER = "pq-test";
export const TEST_RULE = "pq-test-xlm";
/** Grant ids the test key may take; the first free one is used. */
export const TEST_GRANT_IDS = [1, 2, 3, 4, 5, 6, 7, 8] as const;

export interface BackupVerifier {
  verifier: string;
  verifierName: string;
}

/** `base` (the applied document, or the first-apply baseline) with the
 *  backup key added. Throws when the document already has one. */
export function withBackupKey(base: PolicyDoc, verifier: BackupVerifier, commitment: Uint8Array): PolicyDoc {
  if (commitment.length !== 32) throw new Error("the ML-DSA key commitment is 32 bytes");
  if (base.signers.some((s) => s.id === BACKUP_SIGNER) || base.rules.some((r) => r.name === BACKUP_RULE)) {
    throw new Error("This Nido already has a post-quantum backup key. Remove it before adding another.");
  }
  return parsePolicyDoc({
    ...base,
    signers: [
      ...base.signers,
      { id: BACKUP_SIGNER, verifier: verifier.verifier, "verifier-name": verifier.verifierName, key: bytesToHex(commitment) },
    ],
    rules: [
      ...base.rules,
      { name: BACKUP_RULE, scope: { type: "self-admin" }, principals: { type: "all", signers: [BACKUP_SIGNER] } },
    ],
  });
}

/** `doc` without the backup key's signer and rule. */
export function withoutBackupKey(doc: PolicyDoc): PolicyDoc {
  return parsePolicyDoc({
    ...doc,
    signers: doc.signers.filter((s) => s.id !== BACKUP_SIGNER),
    rules: doc.rules.filter((r) => r.name !== BACKUP_RULE),
  });
}

/** The backup key a document holds: its verifier and key commitment. */
export function backupKeyOf(doc: PolicyDoc | null): { verifier: string; commitment: string } | null {
  const signer = doc?.signers.find((s) => s.id === BACKUP_SIGNER);
  if (!doc || !signer || !("verifier" in signer)) return null;
  if (!doc.rules.some((r) => r.name === BACKUP_RULE)) return null;
  return { verifier: signer.verifier, commitment: signer.key };
}

/** The test grant: the key alone may call `transfer` on `sac` (the native
 *  XLM token) for the account. Its verifier is named by id alone, which a
 *  grant document allows. */
export function testGrantDoc(network: string, verifier: string, commitment: Uint8Array, sac: string): PolicyDoc {
  if (commitment.length !== 32) throw new Error("the ML-DSA key commitment is 32 bytes");
  return parsePolicyDoc({
    version: 1,
    network,
    signers: [{ id: TEST_SIGNER, verifier, key: bytesToHex(commitment) }],
    rules: [
      {
        name: TEST_RULE,
        scope: { type: "contract", address: sac },
        functions: ["transfer"],
        principals: { type: "all", signers: [TEST_SIGNER] },
      },
    ],
  });
}

/** A grant as the account's `grant(id)` view returns it. */
export interface GrantView {
  rules: { id: number; name: string }[];
}

/** The rule id of the test key's rule in `grant`, or `null`. */
export function testRuleId(grant: GrantView | null): number | null {
  const rule = grant?.rules.find((r) => r.name === TEST_RULE);
  return rule ? Number(rule.id) : null;
}

/** Where the test key's grant is (`found`), or the first free id for a new
 *  one, from each candidate id's `grant(id)` read in order. */
export function placeTestGrant(
  reads: readonly { id: number; grant: GrantView | null }[],
): { found: { grantId: number; ruleId: number } | null; free: number | null } {
  for (const { id, grant } of reads) {
    const ruleId = testRuleId(grant);
    if (ruleId !== null) return { found: { grantId: id, ruleId }, free: null };
  }
  return { found: null, free: reads.find((r) => r.grant === null)?.id ?? null };
}
