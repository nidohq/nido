/**
 * Recovery for a hybrid account (#422): every rule is `all[passkey, pq]`,
 * where `pq` is an ML-DSA key derived from the passkey's PRF output
 * (pqKey/derive.ts). A recovery that replaced only the passkey would leave
 * `all[new passkey, old pq]`, and the old `pq` can only be derived from the
 * lost passkey. So the recovery replaces both slots in one replacement set:
 * the passkey's slot with the new passkey, under the WebAuthn verifier, and
 * the `pq` slot with the key derived from the NEW passkey, under the same
 * ML-DSA verifier. Perch allows several replacements per attempt, each
 * keeping its slot's verifier (spec §7.3 rules 1–2).
 *
 * The new key follows #409's rules for deriving safely: derived only from a
 * `get()`, a second independent `get()` must give the same PRF output before
 * the key is declared, and the browser must not be one that sends a PRF
 * request to security keys alone (`prfCreateGoesToSecurityKeys`).
 */

import type { perch, PolicyDoc } from '@nidohq/passkey-sdk';
import { confirmSecondRead, deriveMainKey, DERIVATION_V1, NoPrf } from '../pqKey/derive';
import { isHybridRule, mlDsaVerifiersOf } from '../pqKey/hybrid';
import type { MlDsaKey } from '../pqKey/key';

/** The `replaceable` slots of `doc`, split into the passkeys a person picks
 *  from and the derived post-quantum slots that come along with them. */
export function recoverySlots(doc: PolicyDoc | undefined, replaceable: readonly string[]): {
  passkeys: string[];
  pq: string[];
} {
  const pqVerifiers = mlDsaVerifiersOf(doc ?? null);
  const pqIds = new Set(
    (doc?.signers ?? []).filter((s) => 'verifier' in s && pqVerifiers.has(s.verifier)).map((s) => s.id),
  );
  return {
    passkeys: replaceable.filter((id) => !pqIds.has(id)),
    pq: replaceable.filter((id) => pqIds.has(id)),
  };
}

/** The derived post-quantum slot that signs alongside `passkeySlot` in a
 *  hybrid rule of `doc`, with its verifier and name, or `null` when the
 *  passkey signs no hybrid rule (a passkey-only account). */
export function pqSlotFor(
  doc: PolicyDoc | undefined,
  passkeySlot: string,
  pqSlots: readonly string[],
): { slot: string; verifier: string; verifierName: string } | null {
  if (!doc) return null;
  const pqVerifiers = mlDsaVerifiersOf(doc);
  for (const rule of doc.rules) {
    if (!isHybridRule(doc, rule) || rule.principals.type !== 'all') continue;
    if (!rule.principals.signers.includes(passkeySlot)) continue;
    const slot = rule.principals.signers.find((id) => pqSlots.includes(id));
    const decl = doc.signers.find((s) => s.id === slot);
    if (slot && decl && 'verifier' in decl) {
      return { slot, verifier: decl.verifier, verifierName: pqVerifiers.get(decl.verifier) ?? '' };
    }
  }
  return null;
}

/** The replacement set a recovery declares: the new passkey in its slot,
 *  and, for a hybrid account, the new derived key's commitment in the `pq`
 *  slot under that slot's own ML-DSA verifier. */
export function recoveryReplacements(args: {
  passkeySlot: string;
  webauthnVerifier: string;
  passkeyKey: Uint8Array;
  pq: { slot: string; verifier: string; commitment: Uint8Array } | null;
  zkEnrollment?: perch.ReplacementSet['zkEnrollment'];
}): perch.ReplacementSet {
  const signers: perch.ReplacementSet['signers'] = [
    { signerId: args.passkeySlot, credential: { kind: 'external', verifier: args.webauthnVerifier, key: args.passkeyKey } },
  ];
  if (args.pq) {
    if (args.pq.commitment.length !== 32) throw new Error('the ML-DSA key commitment is 32 bytes');
    signers.push({
      signerId: args.pq.slot,
      credential: { kind: 'external', verifier: args.pq.verifier, key: args.pq.commitment },
    });
  }
  return { signers, zkEnrollment: args.zkEnrollment };
}

/** The new passkey's derived ML-DSA key, from two independent PRF reads of
 *  `readPrf` (one passkey `get()` each, asking for `DERIVATION_V1`'s salt).
 *  Throws `NoPrf` when the passkey gives no PRF output and `PrfMismatch`
 *  when the second read differs: either way nothing may be declared. */
export async function deriveRecoveryKey(readPrf: (salt: Uint8Array) => Promise<Uint8Array | null>): Promise<MlDsaKey> {
  const first = await readPrf(DERIVATION_V1.prfSalt);
  if (!first) throw new NoPrf();
  const second = await readPrf(DERIVATION_V1.prfSalt);
  confirmSecondRead(first, second);
  return deriveMainKey(first, DERIVATION_V1);
}
