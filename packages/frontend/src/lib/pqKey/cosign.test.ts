import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bytesToHex } from '@noble/hashes/utils.js';
import { perch } from '@nidohq/passkey-sdk';
import type { SignerKey } from '@stellar-registry/perch';
import { BrowserCantSign, mainKeyCosigner, otherDeviceHint } from './cosign';
import { DERIVATION_V1, deriveMainKey, DeviceCantSign, loadMainKeyRecord, mainKeyRecord } from './derive';
import { parseSigData, verifyDigest } from './key';

const ACCOUNT = 'CACCOUNT';
const PASSKEY = '04' + 'ab'.repeat(64);
const MLDSA = perch.TESTNET.mldsaVerifier!;
const prf = Uint8Array.from({ length: 32 }, (_, i) => i ^ 0x5a);
const key = deriveMainKey(prf, DERIVATION_V1);
const digest = new Uint8Array(32).fill(0x42);

const passkey: SignerKey = { kind: 'external', verifier: perch.TESTNET.webauthnVerifier, key: Buffer.from(PASSKEY, 'hex') };
const pq: SignerKey = { kind: 'external', verifier: MLDSA, key: key.commitment };
const docVerifiers = vi.fn(async () => new Map([[MLDSA, 'perch-mldsa-verifier@0.2.0']]));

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

beforeEach(() => {
  docVerifiers.mockClear();
  sessionStorage.clear();
});

const FIREFOX_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0';

describe('mainKeyCosigner', () => {
  it('refuses a hybrid rule before any prompt in a browser that would send it to security keys alone', async () => {
    const err = await mainKeyCosigner(ACCOUNT, [passkey, pq], PASSKEY, {
      docVerifiers,
      store: memoryStore(),
      userAgent: FIREFOX_MAC,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BrowserCantSign);
    expect((err as Error).message).toBe("This browser can't sign for this Nido. Open it in Safari or Chrome.");
  });

  it('lets that browser sign a passkey-only rule as before', async () => {
    expect(
      await mainKeyCosigner(ACCOUNT, [passkey], PASSKEY, { docVerifiers, store: memoryStore(), userAgent: FIREFOX_MAC }),
    ).toBeNull();
  });

  it('is nothing for a passkey-only rule, without reading the document', async () => {
    expect(await mainKeyCosigner(ACCOUNT, [passkey], PASSKEY, { docVerifiers, store: memoryStore() })).toBeNull();
    expect(docVerifiers).not.toHaveBeenCalled();
  });

  it("signs a hybrid rule with this device's derived key, as the verifier checks it", async () => {
    const store = memoryStore();
    const c = (await mainKeyCosigner(ACCOUNT, [passkey, pq], PASSKEY, { docVerifiers, store }))!;
    expect(c.commitment).toBe(bytesToHex(key.commitment));
    expect(bytesToHex(c.derivation.prfSalt)).toBe(bytesToHex(DERIVATION_V1.prfSalt));
    const { signer, signature } = c.sign(ACCOUNT, prf, digest);
    expect(signer).toEqual({ kind: 'external', verifier: MLDSA, key: key.commitment });
    const parsed = parseSigData(signature);
    expect(bytesToHex(parsed.publicKey)).toBe(bytesToHex(key.publicKey));
    expect(verifyDigest(parsed.publicKey, digest, parsed.signature)).toBe(true);
    // This device now pins how it derived the account's key.
    expect(loadMainKeyRecord(ACCOUNT, store)).toEqual(
      mainKeyRecord(DERIVATION_V1, key, { verifier: MLDSA, verifierName: 'perch-mldsa-verifier@0.2.0' }),
    );
  });

  it("refuses to sign with another key, says this device can't sign, and asks for a phone next time", async () => {
    const c = (await mainKeyCosigner(ACCOUNT, [passkey, pq], PASSKEY, { docVerifiers, store: memoryStore() }))!;
    const otherPrf = prf.map((b) => b ^ 1);
    expect(() => c.sign(ACCOUNT, otherPrf, digest)).toThrow(DeviceCantSign);
    expect(otherDeviceHint(ACCOUNT)).toEqual(['hybrid']);
    // The right key clears it.
    c.sign(ACCOUNT, prf, digest);
    expect(otherDeviceHint(ACCOUNT)).toBeUndefined();
  });

  it("refuses to sign when this device's passkey gives no PRF output", async () => {
    const c = (await mainKeyCosigner(ACCOUNT, [passkey, pq], PASSKEY, { docVerifiers, store: memoryStore() }))!;
    expect(() => c.sign(ACCOUNT, null, digest)).toThrow(/This device can't sign for this Nido/);
  });

  it('uses the derivation the record pins for that key', async () => {
    const store = memoryStore();
    const pinned = { prfSalt: new TextEncoder().encode('nido/mldsa/main/prf/v1'), info: 'nido/mldsa/main/v1' };
    store.setItem(
      `nido:testnet:pq-main:${ACCOUNT}`,
      JSON.stringify({ ...mainKeyRecord(pinned, key, { verifier: MLDSA, verifierName: 'perch-mldsa-verifier@0.2.0' }) }),
    );
    const c = (await mainKeyCosigner(ACCOUNT, [passkey, pq], PASSKEY, { docVerifiers, store }))!;
    expect(c.derivation.info).toBe('nido/mldsa/main/v1');
  });

  it('refuses a rule that also needs a signer this device does not hold', async () => {
    const stranger: SignerKey = { kind: 'external', verifier: perch.TESTNET.webauthnVerifier, key: new Uint8Array(65).fill(3) };
    await expect(
      mainKeyCosigner(ACCOUNT, [passkey, pq, stranger], PASSKEY, { docVerifiers, store: memoryStore() }),
    ).rejects.toThrow(/signer this device doesn't hold/);
  });

  it('leaves a rule with only other passkeys to the multi-passkey ceremony', async () => {
    const otherPasskey: SignerKey = { kind: 'external', verifier: perch.TESTNET.webauthnVerifier, key: new Uint8Array(65).fill(3) };
    expect(await mainKeyCosigner(ACCOUNT, [passkey, otherPasskey], PASSKEY, { docVerifiers, store: memoryStore() })).toBeNull();
  });
});
