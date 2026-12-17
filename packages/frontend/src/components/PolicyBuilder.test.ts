// The policy editor on a post-quantum (hybrid) account: the Admin keys tab
// offers no further admin key, and makes no passkey for one.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StrKey } from '@stellar/stellar-sdk';
import { canonicalJson, perch, type PolicyDoc } from '@nidohq/passkey-sdk';
import { adminBaseline, HYBRID_ADMIN_NOTE } from '../lib/policy/docDraft.js';
import { NETWORK_PASSPHRASE } from '../lib/network.js';
import { withMainPqKey } from '../lib/pqKey/hybrid.js';

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const ACCOUNT = contract(30);
const LIMITS = { maxSigners: 8, maxRules: 11, maxCanonicalBytes: 8192, maxRuleNameBytes: 20 };

const chain = vi.hoisted(() => ({ doc: undefined as unknown }));
const mocks = vi.hoisted(() => ({
  createSessionPasskey: vi.fn(),
  applyDocWithPasskey: vi.fn(),
}));

vi.mock('../lib/policy/docPolicyFetch.js', () => ({
  fetchDocSurface: vi.fn(async () => ({ supported: true, appliedDocHash: 'ab'.repeat(32) })),
  fetchDocLimits: vi.fn(async () => LIMITS),
  fetchAppliedDocument: vi.fn(async () => ({ revision: 1n, json: canonicalJson(chain.doc as PolicyDoc) })),
}));
vi.mock('../lib/policyChainFetch.js', () => ({
  fetchDefaultRuleAuthInfo: vi.fn(),
  fetchVerifierAddress: vi.fn(async () => contract(2)),
}));
vi.mock('../lib/primaryPasskeySigner.js', () => ({ applyDocWithPasskey: mocks.applyDocWithPasskey }));
vi.mock('../lib/toast.js', () => ({ toast: vi.fn() }));
vi.mock('@nidohq/passkey-sdk', async (orig) => ({
  ...(await orig<typeof import('@nidohq/passkey-sdk')>()),
  createSessionPasskey: mocks.createSessionPasskey,
}));

import { mountPolicyBuilder } from './PolicyBuilder.js';

const plain = adminBaseline({ verifier: contract(2), publicKeyHex: '04' + 'ab'.repeat(64), scope: 'self-admin' }, NETWORK_PASSPHRASE);
const hybrid = withMainPqKey(
  plain,
  'admin',
  { verifier: perch.TESTNET.mldsaVerifier!, verifierName: perch.TESTNET.mldsaVerifierName! },
  new Uint8Array(32).fill(0xc0),
);

/** The editor over an account whose applied document is `doc`, once its
 *  baseline has loaded. */
async function mount(doc: PolicyDoc): Promise<HTMLElement> {
  chain.doc = doc;
  const root = document.createElement('div');
  mountPolicyBuilder(root, { account: ACCOUNT });
  await vi.waitFor(() => expect(root.querySelector('#pol-adm-list .pol-signer-row')).not.toBeNull());
  return root;
}

const shown = (root: HTMLElement, sel: string) => {
  const el = root.querySelector<HTMLElement>(sel);
  return el !== null && !el.hidden;
};

async function submitAdminForm(root: HTMLElement): Promise<void> {
  root.querySelector<HTMLFormElement>('#pol-admin-wrap form')!.dispatchEvent(new Event('submit', { cancelable: true }));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('policy editor: the Admin keys tab', () => {
  beforeEach(() => {
    mocks.createSessionPasskey.mockReset();
    mocks.applyDocWithPasskey.mockReset();
  });

  it('on a post-quantum account shows the note in place of the add form', async () => {
    const root = await mount(hybrid);
    expect(root.querySelector('#pol-adm-hybrid-note')?.textContent).toBe(HYBRID_ADMIN_NOTE);
    expect(shown(root, '#pol-adm-hybrid-note')).toBe(true);
    expect(shown(root, '#pol-adm-add')).toBe(false);
    expect(shown(root, '#pol-adm-submit')).toBe(false);
  });

  it('on a post-quantum account a submit creates no passkey and applies nothing', async () => {
    const root = await mount(hybrid);
    await submitAdminForm(root);
    expect(mocks.createSessionPasskey).not.toHaveBeenCalled();
    expect(mocks.applyDocWithPasskey).not.toHaveBeenCalled();
    expect(root.querySelector('#pol-adm-errors')?.textContent).toBe(HYBRID_ADMIN_NOTE);
  });

  it('on a passkey-only account still offers and enrols another admin key', async () => {
    mocks.createSessionPasskey.mockResolvedValue({ publicKey: Uint8Array.from([4, ...new Uint8Array(64).fill(0xcd)]) });
    mocks.applyDocWithPasskey.mockResolvedValue({ hash: 'h', revision: 2n });
    const root = await mount(plain);
    expect(shown(root, '#pol-adm-hybrid-note')).toBe(false);
    expect(shown(root, '#pol-adm-add')).toBe(true);
    expect(shown(root, '#pol-adm-submit')).toBe(true);
    await submitAdminForm(root);
    await vi.waitFor(() => expect(mocks.applyDocWithPasskey).toHaveBeenCalledOnce());
    const applied = mocks.applyDocWithPasskey.mock.calls[0]![0].doc as PolicyDoc;
    expect(applied.rules.map((r) => r.name)).toEqual(['admin', 'admin-2']);
  });
});
