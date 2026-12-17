// signAuthEntry on a hybrid account: one passkey prompt, with the PRF read,
// signs for the passkey and its derived ML-DSA key, and the app gets the
// complete AuthPayload to set as the entry's signature. A passkey-only
// account keeps the WebAuthn assertion envelope.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Address, StrKey, hash, xdr } from '@stellar/stellar-sdk';
import { computeAuthDigest } from '@nidohq/passkey-sdk';

const ACCOUNT = 'CBMBRGUZEDMOKBU7SWEHQPXQCWCC5C3NCG4HK7RDHP74YWVUPTLEYXNF';
const WEBAUTHN = StrKey.encodeContract(Buffer.alloc(32, 1));
const MLDSA = StrKey.encodeContract(Buffer.alloc(32, 2));
const APP = StrKey.encodeContract(Buffer.alloc(32, 3));
const KEY = '04' + 'ab'.repeat(64);
const COMMITMENT = new Uint8Array(32).fill(0xcd);
const PQ_SIG = new Uint8Array(3309).fill(0x5a);
const PRF = new Uint8Array(32).fill(0x77);
const PRF_SALT = new Uint8Array(32).fill(0x01);
const LEDGER = 1_000;
const RULE = 2;

const state = vi.hoisted(() => ({ cosigner: null as unknown }));

vi.mock('@nidohq/passkey-sdk', async (orig) => {
  const sdk = await orig<typeof import('@nidohq/passkey-sdk')>();
  return {
    ...sdk,
    loadCredential: () => ({ credentialId: new Uint8Array(16), publicKey: KEY }),
    perch: { ...sdk.perch, authDigestScheme: async () => 'addr_oz_v1' as const },
  };
});
vi.mock('./policyChainFetch.js', async (orig) => ({
  ...(await orig<typeof import('./policyChainFetch.js')>()),
  resolveSignerRule: vi.fn(async () => ({ ruleId: RULE, ruleName: 'admin', verifier: WEBAUTHN, signers: [], revision: 4n })),
}));
vi.mock('./network.js', async (orig) => ({
  ...(await orig<typeof import('./network.js')>()),
  latestLedgerSequence: async () => LEDGER,
}));
vi.mock('./pqKey/cosign', () => ({
  mainKeyCosigner: vi.fn(async () => state.cosigner),
  otherDeviceHint: () => undefined,
}));

import { NETWORK_PASSPHRASE } from './network.js';
import { signAuthEntryXdr } from './walletSign';

/** A Soroban authorization preimage for a call on another contract. */
function preimage(): string {
  return xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({
      networkId: hash(Buffer.from(NETWORK_PASSPHRASE)),
      nonce: xdr.Int64.fromString('7'),
      signatureExpirationLedger: LEDGER + 100,
      invocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({ contractAddress: new Address(APP).toScAddress(), functionName: 'swap', args: [] }),
        ),
        subInvocations: [],
      }),
    }),
  ).toXDR('base64');
}

/** A DER P-256 signature (r = s = 0x11…). */
function der(): ArrayBuffer {
  const part = [0x02, 0x20, ...new Array(32).fill(0x11)];
  return new Uint8Array([0x30, part.length * 2, ...part, ...part]).buffer;
}

const mapOf = (scv: xdr.ScVal) => xdr.expectUnionVariant(scv, 'scvMap').map ?? [];

function decode(envelope: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(envelope, 'base64url').toString('utf8'));
}

const get = vi.fn();
beforeEach(() => {
  get.mockReset();
  get.mockResolvedValue({
    rawId: new Uint8Array(16).buffer,
    response: {
      authenticatorData: new Uint8Array(37).fill(0xaa).buffer,
      clientDataJSON: new TextEncoder().encode('{"type":"webauthn.get"}').buffer,
      signature: der(),
    },
    getClientExtensionResults: () => ({ prf: { results: { first: PRF.buffer } } }),
  });
  Object.defineProperty(navigator, 'credentials', { configurable: true, value: { get } });
});

const expectedDigest = () =>
  new Uint8Array(computeAuthDigest(ACCOUNT, new Uint8Array(hash(Buffer.from(preimage(), 'base64'))), [RULE]));

describe('signAuthEntry on a hybrid account', () => {
  it('signs for both keys with one prompt and returns the complete AuthPayload', async () => {
    const sign = vi.fn(() => ({ signer: { kind: 'external', verifier: MLDSA, key: COMMITMENT }, signature: PQ_SIG }));
    state.cosigner = { verifier: MLDSA, commitment: 'cd'.repeat(32), derivation: { prfSalt: PRF_SALT }, sign };

    const envelope = decode(await signAuthEntryXdr({ account: ACCOUNT, authEntryXdr: preimage() }));

    expect(get).toHaveBeenCalledTimes(1);
    const opts = get.mock.calls[0]![0].publicKey;
    expect(new Uint8Array(opts.challenge)).toEqual(expectedDigest());
    expect(opts.extensions.prf.eval.first).toBeDefined();
    expect(sign).toHaveBeenCalledWith(ACCOUNT, PRF, expectedDigest());

    expect(envelope).toMatchObject({ type: 'nido-auth-payload', v: 1 });
    const payload = mapOf(xdr.ScVal.fromXDR(envelope.authPayload as string, 'base64'));
    const field = (name: string) => payload.find((e) => xdr.expectUnionVariant(e.key, 'scvSymbol').sym.toString() === name)!.val;
    expect(xdr.expectUnionVariant(field('context_rule_ids'), 'scvVec').vec!.map((v) => xdr.expectUnionVariant(v, 'scvU32').u32)).toEqual([RULE]);
    const signers = mapOf(field('signers')).map((e) => {
      const [, verifier, key] = xdr.expectUnionVariant(e.key, 'scvVec').vec!;
      return {
        verifier: Address.fromScVal(verifier!).toString(),
        key: Buffer.from(xdr.expectUnionVariant(key!, 'scvBytes').bytes.toBytes()).toString('hex'),
        sigLen: xdr.expectUnionVariant(e.val, 'scvBytes').bytes.toBytes().length,
      };
    });
    expect(signers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ verifier: WEBAUTHN, key: KEY }),
        { verifier: MLDSA, key: 'cd'.repeat(32), sigLen: PQ_SIG.length },
      ]),
    );
    expect(signers).toHaveLength(2);
  });

  it('returns nothing when this device cannot derive the account’s ML-DSA key', async () => {
    const sign = vi.fn(() => {
      throw new Error('device cannot sign');
    });
    state.cosigner = { verifier: MLDSA, commitment: 'cd'.repeat(32), derivation: { prfSalt: PRF_SALT }, sign };
    await expect(signAuthEntryXdr({ account: ACCOUNT, authEntryXdr: preimage() })).rejects.toThrow('device cannot sign');
  });

  it('keeps the WebAuthn assertion envelope on a passkey-only account', async () => {
    state.cosigner = null;
    const envelope = decode(await signAuthEntryXdr({ account: ACCOUNT, authEntryXdr: preimage() }));
    expect(envelope).toMatchObject({ type: 'nido-webauthn-assertion', publicKey: KEY });
    const opts = get.mock.calls[0]![0].publicKey;
    expect(new Uint8Array(opts.challenge)).toEqual(expectedDigest());
    expect(opts.extensions).toBeUndefined();
  });

  it('runs the review checks before any prompt', async () => {
    state.cosigner = { verifier: MLDSA, commitment: 'cd'.repeat(32), derivation: { prfSalt: PRF_SALT }, sign: vi.fn() };
    await expect(signAuthEntryXdr({ account: ACCOUNT, authEntryXdr: 'AAAA' })).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
  });
});
