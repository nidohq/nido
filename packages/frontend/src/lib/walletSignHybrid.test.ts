// A hybrid account's signAuthEntry: the envelope a dApp gets carries only the
// passkey's assertion, so the wallet refuses before any prompt rather than
// return half an authorization.
import { describe, expect, it, vi } from 'vitest';

const ACCOUNT = 'CBMBRGUZEDMOKBU7SWEHQPXQCWCC5C3NCG4HK7RDHP74YWVUPTLEYXNF';
const KEY = '04' + 'ab'.repeat(64);
const state = vi.hoisted(() => ({ cosigner: null as unknown }));

vi.mock('@nidohq/passkey-sdk', async (orig) => ({
  ...(await orig<typeof import('@nidohq/passkey-sdk')>()),
  loadCredential: () => ({ credentialId: new Uint8Array(16), publicKey: KEY }),
}));
vi.mock('./policyChainFetch.js', async (orig) => ({
  ...(await orig<typeof import('./policyChainFetch.js')>()),
  resolveSignerRule: vi.fn(async () => ({ ruleId: 0, ruleName: 'admin', verifier: 'CW', signers: [], revision: 1n })),
}));
vi.mock('./pqKey/cosign', () => ({
  mainKeyCosigner: vi.fn(async () => state.cosigner),
  otherDeviceHint: () => undefined,
}));

import { HYBRID_AUTH_ENTRY, signAuthEntryXdr } from './walletSign';

describe('signAuthEntry on a hybrid account', () => {
  it('refuses before any prompt, pointing the app at signTransaction', async () => {
    state.cosigner = { verifier: 'CMLDSA', commitment: '00'.repeat(32) };
    const get = vi.fn();
    Object.defineProperty(navigator, 'credentials', { configurable: true, value: { get } });
    await expect(signAuthEntryXdr({ account: ACCOUNT, authEntryXdr: 'AAAA' })).rejects.toThrow(HYBRID_AUTH_ENTRY);
    expect(HYBRID_AUTH_ENTRY).toMatch(/signTransaction/);
    expect(get).not.toHaveBeenCalled();
  });

  it('goes on to its usual checks on a passkey-only account', async () => {
    state.cosigner = null;
    await expect(signAuthEntryXdr({ account: ACCOUNT, authEntryXdr: 'AAAA' })).rejects.not.toThrow(HYBRID_AUTH_ENTRY);
  });
});
