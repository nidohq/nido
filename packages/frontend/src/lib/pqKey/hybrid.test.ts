import { describe, expect, it } from 'vitest';
import { StrKey } from '@stellar/stellar-sdk';
import { buildPolicyDoc, perch } from '@nidohq/passkey-sdk';
import type { SignerKey } from '@stellar-registry/perch';
import {
  hasOtherExternalSigner,
  isHybridDoc,
  isMlDsaVerifierName,
  MAIN_PQ_SIGNER,
  mlDsaVerifiersOf,
  ruleCosigners,
  withMainPqKey,
} from './hybrid';

const NETWORK = 'Test SDF Network ; September 2015';
const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const PASSKEY = '04' + 'ab'.repeat(64);
const MLDSA = { verifier: perch.TESTNET.mldsaVerifier!, verifierName: perch.TESTNET.mldsaVerifierName! };
const commitment = new Uint8Array(32).fill(0xc0);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

const baseline = () =>
  buildPolicyDoc({
    network: NETWORK,
    signers: [{ id: 'admin', kind: 'passkey', verifier: perch.TESTNET.webauthnVerifier, publicKey: PASSKEY }],
    permissions: [{ name: 'admin', on: 'self-admin', by: ['admin'] }],
  });

describe('withMainPqKey: the hybrid document', () => {
  it('declares the key by the published verifier and its commitment, and puts it in the passkey\'s rule', () => {
    const doc = withMainPqKey(baseline(), 'admin', MLDSA, commitment);
    expect(doc.signers).toContainEqual({
      id: MAIN_PQ_SIGNER,
      verifier: MLDSA.verifier,
      'verifier-name': 'perch-mldsa-verifier@0.2.0',
      key: hex(commitment),
    });
    expect(doc.rules).toEqual([
      { name: 'admin', scope: { type: 'self-admin' }, principals: { type: 'all', signers: ['admin', MAIN_PQ_SIGNER] } },
    ]);
    expect(isHybridDoc(doc)).toBe(true);
  });

  it('adds the key to every all-rule the passkey signs, and to no other', () => {
    const base = buildPolicyDoc({
      network: NETWORK,
      signers: [
        { id: 'admin', kind: 'passkey', verifier: perch.TESTNET.webauthnVerifier, publicKey: PASSKEY },
        { id: 'session', kind: 'delegated', address: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7' },
      ],
      permissions: [
        { name: 'admin', on: 'self-admin', by: ['admin'] },
        { name: 'app', on: { contract: contract(9) }, by: ['admin'] },
        { name: 'session', on: { contract: contract(9) }, by: ['session'] },
      ],
    });
    const doc = withMainPqKey(base, 'admin', MLDSA, commitment);
    const by = Object.fromEntries(doc.rules.map((r) => [r.name, r.principals.type === 'all' ? r.principals.signers : []]));
    expect(by).toEqual({ admin: ['admin', 'pq'], app: ['admin', 'pq'], session: ['session'] });
  });

  it('refuses a second key, another verifier, or a malformed commitment', () => {
    const once = withMainPqKey(baseline(), 'admin', MLDSA, commitment);
    expect(() => withMainPqKey(once, 'admin', MLDSA, commitment)).toThrow(/already has/);
    expect(() =>
      withMainPqKey(baseline(), 'admin', { verifier: MLDSA.verifier, verifierName: 'perch-webauthn-verifier@0.1.3' }, commitment),
    ).toThrow(/is not perch-mldsa-verifier/);
    expect(() => withMainPqKey(baseline(), 'admin', MLDSA, new Uint8Array(31))).toThrow(/32 bytes/);
    expect(() => withMainPqKey(baseline(), 'owner', MLDSA, commitment)).toThrow(/No rule names/);
  });
});

describe('isHybridDoc', () => {
  it('is false for a passkey-only document and for a key that signs alone (a backup)', () => {
    expect(isHybridDoc(baseline())).toBe(false);
    expect(isHybridDoc(null)).toBe(false);
    const backup = {
      ...baseline(),
      signers: [
        ...baseline().signers,
        { id: 'pq-backup', verifier: MLDSA.verifier, 'verifier-name': MLDSA.verifierName, key: hex(commitment) },
      ],
      rules: [
        ...baseline().rules,
        { name: 'pq-backup', scope: { type: 'self-admin' as const }, principals: { type: 'all' as const, signers: ['pq-backup'] } },
      ],
    };
    expect(isHybridDoc(backup)).toBe(false);
  });
});

describe('telling the ML-DSA signer apart: by verifier, never by key length', () => {
  const doc = withMainPqKey(baseline(), 'admin', MLDSA, commitment);
  const verifiers = mlDsaVerifiersOf(doc);
  const passkey: SignerKey = { kind: 'external', verifier: perch.TESTNET.webauthnVerifier, key: Buffer.from(PASSKEY, 'hex') };
  const pq: SignerKey = { kind: 'external', verifier: MLDSA.verifier, key: commitment };

  it('reads the ML-DSA verifiers a document names', () => {
    expect([...verifiers]).toEqual([[MLDSA.verifier, MLDSA.verifierName]]);
    expect(isMlDsaVerifierName('perch-mldsa-verifier@9.9.9')).toBe(true);
    expect(isMlDsaVerifierName('perch-mldsa-verifier-evil@0.2.0')).toBe(false);
  });

  it('finds the derived key beside this passkey', () => {
    expect(ruleCosigners([passkey, pq], PASSKEY, verifiers)).toEqual({
      pq: { verifier: MLDSA.verifier, commitment: hex(commitment) },
      others: 0,
    });
    expect(hasOtherExternalSigner([passkey], PASSKEY)).toBe(false);
    expect(hasOtherExternalSigner([passkey, pq], PASSKEY)).toBe(true);
  });

  it('does not take a 32-byte key under another verifier for one', () => {
    const ed25519Like: SignerKey = { kind: 'external', verifier: contract(77), key: commitment };
    expect(ruleCosigners([passkey, ed25519Like], PASSKEY, verifiers)).toEqual({ pq: null, others: 1 });
  });

  it('takes a key of any length under the ML-DSA verifier for one', () => {
    const odd: SignerKey = { kind: 'external', verifier: MLDSA.verifier, key: new Uint8Array(65).fill(1) };
    expect(ruleCosigners([passkey, odd], PASSKEY, verifiers).pq?.verifier).toBe(MLDSA.verifier);
  });

  it('counts a second ML-DSA signer, or another passkey, as one this device cannot sign for', () => {
    const second: SignerKey = { kind: 'external', verifier: MLDSA.verifier, key: new Uint8Array(32).fill(2) };
    const otherPasskey: SignerKey = { kind: 'external', verifier: perch.TESTNET.webauthnVerifier, key: new Uint8Array(65).fill(4) };
    expect(ruleCosigners([passkey, pq, second, otherPasskey], PASSKEY, verifiers).others).toBe(2);
  });
});
