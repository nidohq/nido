import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkVerifiers, docHash, UnverifiedVerifier } from '@stellar-registry/perch';
import { MAINNET, TESTNET, verifierNameFor, withVerifierName, type PerchManifest } from '../perch/deployment.js';
import { buildPolicyDoc } from './build.js';

// Since stellar-registry/perch#68 the doc compiler refuses an account document
// (one with a self-admin rule) whose external signer names its verifier by
// address alone, and binds `verifier-name` into doc_hash.
const manifest = JSON.parse(
  readFileSync(new URL('../../../../vendor/perch/deployments/testnet.json', import.meta.url), 'utf8'),
) as PerchManifest;
const KEY = `04${'11'.repeat(64)}`;
const OTHER_VERIFIER = 'CDEV5YPS5IITPLQPYTKJGWBNZ2YZ7FQZIJNSHUMJRBE4QWYK2IVK4EJT';

function adminDoc(verifier: string) {
  return buildPolicyDoc({
    network: TESTNET.network,
    signers: [{ id: 'admin', kind: 'passkey', verifier, publicKey: KEY }],
    permissions: [{ name: 'admin', on: 'self-admin', by: ['admin'] }],
  });
}

describe('verifier-name', () => {
  it("is the testnet manifest's perch/verifiers name for the pinned WebAuthn verifier", () => {
    expect(TESTNET.webauthnVerifierName).toBe(manifest.verifiers?.contracts['perch-webauthn-verifier']?.name);
    expect(verifierNameFor(TESTNET.webauthnVerifier)).toBe(TESTNET.webauthnVerifierName);
  });

  it('is absent for mainnet, whose Perch stack predates perch/verifiers and refuses the field', () => {
    expect(MAINNET.webauthnVerifierName).toBeUndefined();
    expect(verifierNameFor(MAINNET.webauthnVerifier)).toBeUndefined();
  });

  it("names a passkey under the deployment's verifier, so the compiler accepts the account document", () => {
    const doc = adminDoc(TESTNET.webauthnVerifier);
    expect(doc.signers[0]).toEqual({
      id: 'admin',
      verifier: TESTNET.webauthnVerifier,
      'verifier-name': TESTNET.webauthnVerifierName,
      key: KEY,
    });
    expect(() => checkVerifiers(doc)).not.toThrow();
  });

  it('binds the name into doc_hash', () => {
    const named = adminDoc(TESTNET.webauthnVerifier);
    const { 'verifier-name': _name, ...bare } = named.signers[0] as Record<string, string>;
    expect(docHash({ ...named, signers: [bare as (typeof named.signers)[number]] })).not.toBe(docHash(named));
  });

  it("leaves another verifier unnamed, which an account document's compiler refuses", () => {
    const doc = adminDoc(OTHER_VERIFIER);
    expect(doc.signers[0]).not.toHaveProperty('verifier-name');
    expect(() => checkVerifiers(doc)).toThrow(UnverifiedVerifier);
  });

  it('keeps a name the declaration already gives', () => {
    const decl = { id: 'k', verifier: TESTNET.webauthnVerifier, 'verifier-name': 'other@1.0.0', key: KEY };
    expect(withVerifierName(decl)).toBe(decl);
  });
});
