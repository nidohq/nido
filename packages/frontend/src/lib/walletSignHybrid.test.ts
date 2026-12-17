// signAuthEntry (nidohq/nido#421): a passkey-only account gets the WebAuthn
// assertion envelope; a hybrid account (passkey + ML-DSA key) gets the
// finished AuthPayload with both signatures, from one prompt.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = 'CBMBRGUZEDMOKBU7SWEHQPXQCWCC5C3NCG4HK7RDHP74YWVUPTLEYXNF';
const KEY = '04' + 'ab'.repeat(64);
const DIGEST = new Uint8Array(32).fill(9);
const PRF = new Uint8Array(32).fill(5);
const PAYLOAD = new Uint8Array([7, 7, 7]);

const state = vi.hoisted(() => ({ cosigner: null as unknown }));
const buildAuthPayload = vi.hoisted(() => vi.fn((..._args: unknown[]) => new Uint8Array([7, 7, 7])));

vi.mock('@stellar/stellar-sdk', async (orig) => {
  const sdk = await orig<typeof import('@stellar/stellar-sdk')>();
  return {
    ...sdk,
    xdr: { ...sdk.xdr, HashIdPreimage: { fromXDR: () => ({ toXDR: () => new Uint8Array(4) }) } },
  };
});
vi.mock('@nidohq/passkey-sdk', async (orig) => {
  const sdk = await orig<typeof import('@nidohq/passkey-sdk')>();
  return {
    ...sdk,
    loadCredential: () => ({ credentialId: new Uint8Array(16), publicKey: KEY }),
    computeAuthDigest: () => DIGEST,
    parseAssertionResponse: () => ({
      authenticatorData: new Uint8Array([1]),
      clientDataJson: new Uint8Array([2]),
      signature: new Uint8Array([3]),
    }),
    webAuthnSigDataBytes: () => new Uint8Array([4]),
    perch: { ...sdk.perch, authDigestScheme: async () => 'addr_oz_v1', buildAuthPayload },
  };
});
vi.mock('./policyChainFetch.js', async (orig) => ({
  ...(await orig<typeof import('./policyChainFetch.js')>()),
  resolveSignerRule: vi.fn(async () => ({ ruleId: 0, ruleName: 'admin', verifier: 'CW', signers: [], revision: 1n })),
}));
vi.mock('./pqKey/cosign', () => ({
  mainKeyCosigner: vi.fn(async () => state.cosigner),
  otherDeviceHint: () => undefined,
}));
vi.mock('./pqKey/prf', async (orig) => ({
  ...(await orig<typeof import('./pqKey/prf')>()),
  prfResult: () => ({ first: PRF }),
}));
vi.mock('./signing/authReview.js', async (orig) => ({
  ...(await orig<typeof import('./signing/authReview.js')>()),
  reviewAuthEntry: () => ({ ok: true, review: { expirationLedger: 100 } }),
  authEntryExpiryProblem: () => null,
}));
vi.mock('./network.js', async (orig) => ({
  ...(await orig<typeof import('./network.js')>()),
  latestLedgerSequence: async () => 90,
}));

import { AUTH_PAYLOAD_ENVELOPE, AUTH_PAYLOAD_VERSION, signAuthEntryXdr } from './walletSign';

function decode(envelope: string): Record<string, string> {
  const b64 = envelope.replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))));
}

let get: ReturnType<typeof vi.fn>;
beforeEach(() => {
  buildAuthPayload.mockClear();
  get = vi.fn(async () => ({
    rawId: new ArrayBuffer(16),
    response: { authenticatorData: new ArrayBuffer(1), clientDataJSON: new ArrayBuffer(1), signature: new ArrayBuffer(1) },
    getClientExtensionResults: () => ({}),
  }));
  Object.defineProperty(navigator, 'credentials', { configurable: true, value: { get } });
});

describe('signAuthEntry on a hybrid account', () => {
  const cosign = { signer: { kind: 'external', verifier: 'CMLDSA', key: new Uint8Array(32) }, signature: new Uint8Array([8]) };
  const sign = vi.fn(() => cosign);

  beforeEach(() => {
    sign.mockClear();
    state.cosigner = { derivation: { prfSalt: new Uint8Array(32).fill(1) }, sign };
  });

  it('returns the finished AuthPayload with both signatures, from one prompt', async () => {
    const out = decode(await signAuthEntryXdr({ account: ACCOUNT, authEntryXdr: 'AAAA' }));

    expect(AUTH_PAYLOAD_VERSION).toBe(1);
    expect(out).toEqual({ type: AUTH_PAYLOAD_ENVELOPE, v: AUTH_PAYLOAD_VERSION, authPayload: btoa(String.fromCharCode(...PAYLOAD)) });
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0]![0].publicKey.extensions).toHaveProperty('prf');
  });

  it('signs the digest with the ML-DSA key from that prompt and binds the passkey rule', async () => {
    await signAuthEntryXdr({ account: ACCOUNT, authEntryXdr: 'AAAA' });

    expect(sign).toHaveBeenCalledWith(ACCOUNT, PRF, DIGEST);
    const [selection, signatures] = buildAuthPayload.mock.calls[0]! as [unknown, unknown[]];
    expect(selection).toEqual({ account: ACCOUNT, revision: 1n, ruleIds: [0] });
    expect(signatures).toEqual([
      { signer: { kind: 'external', verifier: 'CW', key: expect.any(Uint8Array) }, signature: new Uint8Array([4]) },
      cosign,
    ]);
  });
});

describe('signAuthEntry on a passkey-only account', () => {
  it('still returns the WebAuthn assertion envelope, without asking for PRF', async () => {
    state.cosigner = null;
    const out = decode(await signAuthEntryXdr({ account: ACCOUNT, authEntryXdr: 'AAAA' }));

    expect(out).toEqual({
      type: 'nido-webauthn-assertion',
      publicKey: KEY,
      authenticatorData: '01',
      clientData: '02',
      signature: '03',
    });
    expect(get.mock.calls[0]![0].publicKey.extensions).toBeUndefined();
    expect(buildAuthPayload).not.toHaveBeenCalled();
  });
});
