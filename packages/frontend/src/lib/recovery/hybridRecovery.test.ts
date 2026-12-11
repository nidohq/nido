// Recovery for hybrid accounts (#422): the replacement set covers both the
// passkey and its derived post-quantum key, the new key follows #409's
// derivation rules, and a guardian's link check accepts exactly that shape.

import { describe, expect, it } from 'vitest';
import { StrKey } from '@stellar/stellar-sdk';
import { buildPolicyDoc, perch, type PolicyDoc } from '@nidohq/passkey-sdk';
import { bytesToHex } from '@noble/hashes/utils.js';
import { deriveRecoveryKey, pqSlotFor, recoveryReplacements, recoverySlots } from './hybridRecovery';
import { attemptLinkProblem, replacementsToWire } from './model';
import { withMainPqKey } from '../pqKey/hybrid';
import { deriveMainKey, DERIVATION_V1, NoPrf, PrfMismatch } from '../pqKey/derive';

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const NETWORK = 'Test SDF Network ; September 2015';
const WEBAUTHN = contract(30);
const MLDSA = contract(40);
const KEY = '04' + 'ab'.repeat(64);
const NEW_PASSKEY = new Uint8Array(65).fill(4);

const passkeyOnly = (): PolicyDoc =>
  buildPolicyDoc({
    network: NETWORK,
    signers: [{ id: 'admin', kind: 'passkey', verifier: WEBAUTHN, publicKey: KEY }],
    permissions: [{ name: 'admin', on: 'self-admin', by: ['admin'] }],
  });
const hybrid = (): PolicyDoc =>
  withMainPqKey(passkeyOnly(), 'admin', { verifier: MLDSA, verifierName: 'perch-mldsa-verifier@0.2.0' }, new Uint8Array(32).fill(1));

describe('hybrid recovery: which slots a recovery replaces', () => {
  it('lists the passkey to pick, and the post-quantum slot that comes with it', () => {
    expect(recoverySlots(hybrid(), ['admin', 'pq'])).toEqual({ passkeys: ['admin'], pq: ['pq'] });
    expect(pqSlotFor(hybrid(), 'admin', ['pq'])).toEqual({
      slot: 'pq',
      verifier: MLDSA,
      verifierName: 'perch-mldsa-verifier@0.2.0',
    });
  });

  it('leaves a passkey-only account as it was', () => {
    expect(recoverySlots(passkeyOnly(), ['admin'])).toEqual({ passkeys: ['admin'], pq: [] });
    expect(pqSlotFor(passkeyOnly(), 'admin', [])).toBeNull();
    expect(recoverySlots(undefined, ['admin'])).toEqual({ passkeys: ['admin'], pq: [] });
  });

  it('declares both keys, each under its own slot’s verifier', () => {
    const commitment = new Uint8Array(32).fill(7);
    const set = recoveryReplacements({
      passkeySlot: 'admin',
      webauthnVerifier: WEBAUTHN,
      passkeyKey: NEW_PASSKEY,
      pq: { slot: 'pq', verifier: MLDSA, commitment },
    });
    expect(replacementsToWire(set).signers).toEqual([
      { signerId: 'admin', verifier: WEBAUTHN, key: bytesToHex(NEW_PASSKEY) },
      { signerId: 'pq', verifier: MLDSA, key: bytesToHex(commitment) },
    ]);
    // A passkey-only recovery declares the passkey alone, as before.
    expect(
      recoveryReplacements({ passkeySlot: 'admin', webauthnVerifier: WEBAUTHN, passkeyKey: NEW_PASSKEY, pq: null }).signers,
    ).toHaveLength(1);
    expect(() =>
      recoveryReplacements({
        passkeySlot: 'admin',
        webauthnVerifier: WEBAUTHN,
        passkeyKey: NEW_PASSKEY,
        pq: { slot: 'pq', verifier: MLDSA, commitment: new Uint8Array(31) },
      }),
    ).toThrow(/32 bytes/);
  });
});

describe('hybrid recovery: deriving the new key', () => {
  const prf = new Uint8Array(32).fill(9);

  it('derives from the new passkey after two matching reads', async () => {
    const reads: Uint8Array[] = [];
    const key = await deriveRecoveryKey(async (salt) => {
      reads.push(salt);
      return prf;
    });
    expect(reads).toHaveLength(2);
    expect(bytesToHex(reads[0]!)).toBe(bytesToHex(DERIVATION_V1.prfSalt));
    expect(bytesToHex(key.commitment)).toBe(bytesToHex(deriveMainKey(prf, DERIVATION_V1).commitment));
  });

  it('refuses a passkey with no PRF output, and a second read that differs', async () => {
    await expect(deriveRecoveryKey(async () => null)).rejects.toBeInstanceOf(NoPrf);
    let n = 0;
    await expect(
      deriveRecoveryKey(async () => new Uint8Array(32).fill(n++ === 0 ? 9 : 8)),
    ).rejects.toBeInstanceOf(PrfMismatch);
  });
});

describe('hybrid recovery: a guardian’s link check', () => {
  const verifiers = { webauthn: WEBAUTHN, mldsa: MLDSA };
  const bound = (set: perch.ReplacementSet) => perch.replacementSetHash(perch.sortReplacements(set));
  const both = recoveryReplacements({
    passkeySlot: 'admin',
    webauthnVerifier: WEBAUTHN,
    passkeyKey: NEW_PASSKEY,
    pq: { slot: 'pq', verifier: MLDSA, commitment: new Uint8Array(32).fill(7) },
  });

  it('accepts the new passkey with its post-quantum key', () => {
    expect(attemptLinkProblem(replacementsToWire(both), bound(both), verifiers)).toBeUndefined();
  });

  it('refuses the ML-DSA slot where the network has no ML-DSA verifier', () => {
    expect(attemptLinkProblem(replacementsToWire(both), bound(both), WEBAUTHN)).toMatch(/unknown contract/);
  });

  it('refuses a post-quantum key alone, or one not in commitment form', () => {
    const pqOnly: perch.ReplacementSet = { signers: [both.signers[1]!] };
    expect(attemptLinkProblem(replacementsToWire(pqOnly), bound(pqOnly), verifiers)).toMatch(/only a post-quantum key/);
    const long: perch.ReplacementSet = {
      signers: [
        both.signers[0]!,
        { signerId: 'pq', credential: { kind: 'external', verifier: MLDSA, key: new Uint8Array(65).fill(4) } },
      ],
    };
    expect(attemptLinkProblem(replacementsToWire(long), bound(long), verifiers)).toMatch(/not in the form/);
  });

  it('still refuses a passkey slot that isn’t a plain passkey key', () => {
    const odd: perch.ReplacementSet = {
      signers: [{ signerId: 'admin', credential: { kind: 'external', verifier: WEBAUTHN, key: new Uint8Array(32).fill(7) } }],
    };
    expect(attemptLinkProblem(replacementsToWire(odd), bound(odd), verifiers)).toMatch(/not in the form/);
  });
});
