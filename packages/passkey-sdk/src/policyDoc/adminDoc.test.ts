// `adminDoc`: an account document holding one admin rule, in either of the
// admin rule's two shapes, built with perch's builder.

import { describe, expect, it } from 'vitest';
import { StrKey } from '@stellar/stellar-sdk';
import { checkDocumentCapabilities, isAccountDocument, type AccountCapabilities } from '@stellar-registry/perch';
import { adminDoc, buildPolicyDoc, installedAdminScope, parsePolicyDoc, validateDoc } from './index.js';
import { TESTNET } from '../perch/deployment.js';

const ACCOUNT = StrKey.encodeContract(new Uint8Array(32).fill(0x54));
const OTHER = StrKey.encodeContract(new Uint8Array(32).fill(0x55));
const NETWORK = 'Test SDF Network ; September 2015';
const passkey = {
  id: 'admin',
  kind: 'passkey' as const,
  verifier: TESTNET.webauthnVerifier,
  publicKey: '04' + 'ab'.repeat(64),
};

describe('adminDoc', () => {
  it('builds the self-admin document perch’s request surface builds', () => {
    // The construction every Nido baseline used before the any-contract
    // shape: an independent path through perch-js (`requestToPolicyDoc`).
    const viaRequest = buildPolicyDoc({
      network: NETWORK,
      signers: [passkey],
      permissions: [{ name: 'admin', on: 'self-admin', by: ['admin'] }],
    });
    expect(adminDoc({ network: NETWORK, signer: passkey, scope: 'self-admin' })).toEqual(viaRequest);
  });

  it('builds the any-contract admin document, the same but for its scope', () => {
    const doc = adminDoc({ network: NETWORK, signer: passkey, scope: 'any-contract' });
    const selfAdmin = adminDoc({ network: NETWORK, signer: passkey, scope: 'self-admin' });
    expect(doc.rules).toEqual([
      { name: 'admin', scope: { type: 'any-contract' }, principals: { type: 'all', signers: ['admin'] } },
    ]);
    expect({ ...doc, rules: [] }).toEqual({ ...selfAdmin, rules: [] });
    // The deployment's WebAuthn verifier is named, as in every baseline.
    expect(doc.signers[0]).toMatchObject({ 'verifier-name': TESTNET.webauthnVerifierName });
  });

  it('is an admin document by Perch’s own checks', () => {
    const doc = adminDoc({ network: NETWORK, signer: passkey, scope: 'any-contract' });
    // perch-js: the schema accepts it as is, and it is an account document.
    expect(parsePolicyDoc(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
    expect(isAccountDocument(doc)).toBe(true);
    // Nido's port of perch-ir's validate: no AnyContractNotAdmin.
    expect(validateDoc(doc)).toEqual([]);
    // Only an account built at interface 5 / snapshot 4 takes it.
    const caps: AccountCapabilities = {
      interfaceVersion: 4,
      snapshotVersion: 3,
      docIdentity: 'canon_v1',
      authDigest: 'addr_oz_v1',
      applyModes: ['one_tx'],
    };
    expect(() => checkDocumentCapabilities(doc, caps)).toThrow(/any-contract requires account interface 5/);
    expect(() => checkDocumentCapabilities(doc, { ...caps, interfaceVersion: 5, snapshotVersion: 4 })).not.toThrow();
  });

  it('takes a delegated admin and another rule name', () => {
    const doc = adminDoc({
      signer: { id: 'g', kind: 'delegated', address: 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ' },
      scope: 'any-contract',
      name: 'owner',
    });
    expect(doc.signers).toEqual([{ id: 'g', address: 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ' }]);
    expect(doc.rules[0]).toMatchObject({ name: 'owner', scope: { type: 'any-contract' } });
  });
});

describe('installedAdminScope', () => {
  it('reads a rule scoped to no one contract as any-contract, one on the account as self-admin', () => {
    expect(installedAdminScope(null, ACCOUNT)).toBe('any-contract');
    expect(installedAdminScope(ACCOUNT, ACCOUNT)).toBe('self-admin');
    expect(installedAdminScope(OTHER, ACCOUNT)).toBeUndefined();
  });
});
