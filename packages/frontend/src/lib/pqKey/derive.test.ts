import { hkdfSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { bytesToHex } from '@noble/hashes/utils.js';
import { feeAccount } from '@nidohq/passkey-sdk';
import {
  confirmSecondRead,
  DERIVATION_V1,
  derivationOf,
  deriveMainKey,
  deriveSeed,
  DeviceCantSign,
  forgetMainKeyRecord,
  keyForCommitment,
  loadMainKeyRecord,
  mainKeyRecord,
  NoPrf,
  PrfMismatch,
  saveMainKeyRecord,
} from './derive';
import { keyFromSeed, signDigest, verifyDigest } from './key';
import { prfBytes } from './prf';

const prf = Uint8Array.from({ length: 32 }, (_, i) => 255 - i);
const other = Uint8Array.from({ length: 32 }, (_, i) => i);

function memoryStore(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
    key: (i) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  };
}

describe('the derived main key', () => {
  it('pins the v1 salt and info', () => {
    expect(new TextDecoder().decode(DERIVATION_V1.prfSalt)).toBe('nido/mldsa/main/prf/v1');
    expect(DERIVATION_V1.info).toBe('nido/mldsa/main/v1');
  });

  it('is HKDF-SHA256 of the PRF output with no salt and info "nido/mldsa/main/v1" (checked against node:crypto)', () => {
    const expected = new Uint8Array(hkdfSync('sha256', prf, new Uint8Array(0), 'nido/mldsa/main/v1', 32));
    expect(bytesToHex(deriveSeed(prf, DERIVATION_V1))).toBe(bytesToHex(expected));
  });

  it('then ML-DSA-65 keygen of that seed, the same on every read', () => {
    const a = deriveMainKey(prf, DERIVATION_V1);
    const b = deriveMainKey(prf.slice(), DERIVATION_V1);
    expect(bytesToHex(a.publicKey)).toBe(bytesToHex(keyFromSeed(deriveSeed(prf, DERIVATION_V1)).publicKey));
    expect(bytesToHex(a.commitment)).toBe(bytesToHex(b.commitment));
    const digest = new Uint8Array(32).fill(9);
    expect(verifyDigest(b.publicKey, digest, signDigest(a, digest))).toBe(true);
  });

  it('changes with the PRF output and with the info (a rotation)', () => {
    const base = bytesToHex(deriveMainKey(prf, DERIVATION_V1).commitment);
    expect(bytesToHex(deriveMainKey(other, DERIVATION_V1).commitment)).not.toBe(base);
    expect(bytesToHex(deriveMainKey(prf, { ...DERIVATION_V1, info: 'nido/mldsa/main/v2' }).commitment)).not.toBe(base);
  });

  it('refuses a PRF output that is not 32 bytes', () => {
    expect(() => deriveSeed(new Uint8Array(31), DERIVATION_V1)).toThrow(/32 bytes/);
  });

  it('derives the same key from the Array form 1Password returns and from an ArrayBuffer', () => {
    const fromArray = deriveMainKey(prfBytes(Array.from(prf))!, DERIVATION_V1);
    const fromBuffer = deriveMainKey(prfBytes(prf.slice().buffer)!, DERIVATION_V1);
    expect(bytesToHex(fromArray.commitment)).toBe(bytesToHex(fromBuffer.commitment));
  });
});

describe('the fee account shares the PRF evaluation', () => {
  // One ceremony evaluates one salt for both keys; only the HKDF label differs.
  it("uses the main key's PRF salt under its own HKDF label", () => {
    expect(bytesToHex(feeAccount.FEE_DERIVATION_V1.prfSalt)).toBe(bytesToHex(DERIVATION_V1.prfSalt));
    expect(feeAccount.FEE_DERIVATION_V1.info).not.toBe(DERIVATION_V1.info);
  });
});

describe('rule 3: a second, independent read must match before enrolling', () => {
  it('passes the same output, in any of its shapes', () => {
    expect(() => confirmSecondRead(prf, prfBytes(Array.from(prf)))).not.toThrow();
  });

  it('refuses a different output (a provider that cannot reproduce it)', () => {
    expect(() => confirmSecondRead(prf, other)).toThrow(PrfMismatch);
  });

  it('refuses no output at all (PRF at create() only, as Microsoft Password Manager)', () => {
    expect(() => confirmSecondRead(prf, null)).toThrow(NoPrf);
  });
});

describe('rule 4: every device checks the commitment before signing', () => {
  const commitment = bytesToHex(deriveMainKey(prf, DERIVATION_V1).commitment);

  it("gives the key when this device's passkey derives the account's", () => {
    expect(bytesToHex(keyForCommitment(prf, DERIVATION_V1, commitment.toUpperCase()).commitment)).toBe(commitment);
  });

  it("says this device can't sign when its passkey derives another key", () => {
    const err = (() => {
      try {
        keyForCommitment(other, DERIVATION_V1, commitment);
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(DeviceCantSign);
    expect((err as DeviceCantSign).reason).toBe('mismatch');
    expect((err as Error).message).toMatch(/^This device can't sign for this Nido\./);
    expect((err as Error).message).toMatch(/phone/);
  });

  it("says this device can't sign when its passkey gives no PRF output", () => {
    expect(() => keyForCommitment(null, DERIVATION_V1, commitment)).toThrow(DeviceCantSign);
  });
});

describe('the account record pins the derivation', () => {
  const account = 'CACCOUNT';
  const verifier = { verifier: 'CVERIFIER', verifierName: 'perch-mldsa-verifier@0.2.0' };

  it('round-trips, with no secret in it', () => {
    const store = memoryStore();
    const key = deriveMainKey(prf, DERIVATION_V1);
    const record = mainKeyRecord(DERIVATION_V1, key, verifier);
    saveMainKeyRecord(account, record, store);
    expect(loadMainKeyRecord(account, store)).toEqual(record);
    const raw = store.getItem(store.key(0)!)!;
    expect(raw).not.toContain(bytesToHex(prf));
    expect(raw).not.toContain(bytesToHex(deriveSeed(prf, DERIVATION_V1)));
    expect(bytesToHex(derivationOf(record).prfSalt)).toBe(bytesToHex(DERIVATION_V1.prfSalt));
    forgetMainKeyRecord(account, store);
    expect(loadMainKeyRecord(account, store)).toBeNull();
  });

  it('uses v1 on a device with no record, and ignores a malformed one', () => {
    const store = memoryStore();
    expect(derivationOf(loadMainKeyRecord(account, store))).toBe(DERIVATION_V1);
    saveMainKeyRecord(account, { ...mainKeyRecord(DERIVATION_V1, deriveMainKey(prf, DERIVATION_V1), verifier), commitment: 'nothex' }, store);
    expect(loadMainKeyRecord(account, store)).toBeNull();
  });
});
