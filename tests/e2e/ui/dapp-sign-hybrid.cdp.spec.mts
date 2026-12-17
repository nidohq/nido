import { hkdfSync } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import { Address, StrKey, hash, xdr } from '@stellar/stellar-sdk';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { computeAuthDigest } from '@nidohq/passkey-sdk';
import { accountViews, deployment, deploymentViews, mockPerchChain } from '../../support/perchRpcMock.mts';

// A dApp's signAuthEntry for a hybrid account (all[passkey, ML-DSA]), with a
// real (virtual) authenticator that answers PRF, over a mocked chain: one
// passkey prompt, and the app gets a `nido-auth-payload` envelope holding the
// complete AuthPayload with both signatures over the entry's digest.
// tests/e2e/testnet/hybrid-auth-entry.testnet.spec.mts lands one on testnet.
//
// Needs `packages/frontend/dist-perch` (see guardian-consent.spec.mts).

const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 44));
const MLDSA = StrKey.encodeContract(Buffer.alloc(32, 45));
const APP = StrKey.encodeContract(Buffer.alloc(32, 46));
const ORIGIN = `http://${ACCOUNT.toLowerCase()}.nido.localhost:4397`;
const DAPP = 'https://dapp.example';
const PRF_SALT = new TextEncoder().encode('nido/mldsa/main/prf/v1');
const LEDGER = 1_000;
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

/** A resident passkey with PRF on this page's rpId, stored as the account's
 *  own; its public key and its PRF output for the ML-DSA salt. */
async function hybridPasskey(page: Page): Promise<{ publicKey: string; prf: Uint8Array }> {
  const client = await page.context().newCDPSession(page);
  await client.send('WebAuthn.enable');
  await client.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
      hasPrf: true,
    },
  });
  const out = await page.evaluate(
    async ({ account, salt }) => {
      const created = (await navigator.credentials.create({
        publicKey: {
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          rp: { name: 'Nido', id: window.location.hostname },
          user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'nido', displayName: 'Nido' },
          pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
          authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
          extensions: { prf: {} } as AuthenticationExtensionsClientInputs,
        },
      })) as PublicKeyCredential;
      const raw = new Uint8Array(created.rawId);
      const spki = new Uint8Array((created.response as AuthenticatorAttestationResponse).getPublicKey()!);
      const publicKey = Array.from(spki.slice(-65), (b) => b.toString(16).padStart(2, '0')).join('');
      const id = btoa(String.fromCharCode(...raw)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      localStorage.setItem(`passkey:${account}:credentialId`, id);
      localStorage.setItem(`passkey:${account}:publicKey`, publicKey);
      const got = (await navigator.credentials.get({
        publicKey: {
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          allowCredentials: [{ id: raw, type: 'public-key' }],
          userVerification: 'required',
          extensions: { prf: { eval: { first: new Uint8Array(salt) } } } as AuthenticationExtensionsClientInputs,
        },
      })) as PublicKeyCredential;
      const first = (got.getClientExtensionResults() as { prf?: { results?: { first?: ArrayBuffer } } }).prf!.results!.first!;
      return { publicKey, prf: Array.from(new Uint8Array(first)) };
    },
    { account: ACCOUNT, salt: Array.from(PRF_SALT) },
  );
  return { publicKey: out.publicKey, prf: new Uint8Array(out.prf) };
}

/** A Soroban authorization preimage for `swap` on another contract. */
function preimage(): string {
  return xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({
      networkId: hash(Buffer.from(deployment.network)),
      nonce: xdr.Int64.fromString('5'),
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

const mapOf = (scv: xdr.ScVal) => xdr.expectUnionVariant(scv, 'scvMap').map ?? [];
const symOf = (e: xdr.ScMapEntry) => xdr.expectUnionVariant(e.key, 'scvSymbol').sym.toString();
const bytesOf = (scv: xdr.ScVal) => xdr.expectUnionVariant(scv, 'scvBytes').bytes.toBytes();
/** A verifier's `sig_data` map, field to bytes. */
const sigData = (bytes: Uint8Array) =>
  Object.fromEntries(mapOf(xdr.ScVal.fromXDR(Buffer.from(bytes))).map((e) => [symOf(e), bytesOf(e.val)]));

test('signAuthEntry on a hybrid account returns both signatures from one prompt', async ({ page }) => {
  let rules: unknown[] = [];
  let canonical = '';
  const views = accountViews(ACCOUNT, {});
  const configuration = views[`${ACCOUNT}:configuration`] as Record<string, unknown>;
  await mockPerchChain(
    page,
    {
      ...deploymentViews(),
      ...views,
      [`${ACCOUNT}:configuration`]: () => ({ ...configuration, rules }),
      [`${ACCOUNT}:document`]: () => [1n, Buffer.from(canonical, 'utf8')],
    },
    { deployedContracts: [ACCOUNT] },
  );
  await page.route(`${DAPP}/**`, (r) => r.fulfill({ status: 200, contentType: 'text/plain', body: 'ok' }));
  await page.goto(`${ORIGIN}/security/`);

  // The account: admin = all[this passkey, the ML-DSA key its PRF derives].
  const { publicKey, prf } = await hybridPasskey(page);
  const seed = new Uint8Array(hkdfSync('sha256', prf, new Uint8Array(0), 'nido/mldsa/main/v1', 32));
  const pq = ml_dsa65.keygen(seed);
  const commitment = sha256(pq.publicKey);
  rules = [
    {
      context_type: { tag: 'CallContract', values: [ACCOUNT] },
      id: 0,
      name: 'admin',
      policies: [],
      recovery: false,
      signers: [
        { tag: 'External', values: [deployment.webauthnVerifier, Buffer.from(publicKey, 'hex')] },
        { tag: 'External', values: [MLDSA, Buffer.from(commitment)] },
      ],
      valid_until: undefined,
    },
  ];
  canonical = JSON.stringify({
    network: deployment.network,
    rules: [{ name: 'admin', principals: { signers: ['admin', 'pq'], type: 'all' }, scope: { type: 'self-admin' } }],
    signers: [
      { id: 'admin', key: publicKey, verifier: deployment.webauthnVerifier, 'verifier-name': 'perch-webauthn-verifier@0.1.3' },
      { id: 'pq', key: hex(commitment), verifier: MLDSA, 'verifier-name': 'perch-mldsa-verifier@0.2.0' },
    ],
    version: 1,
  });

  let prompts = 0;
  await page.exposeFunction('__countPrompt', () => void prompts++);
  await page.addInitScript(() => {
    const creds = navigator.credentials;
    const get = creds.get.bind(creds);
    creds.get = (options) => {
      (window as unknown as { __countPrompt(): void }).__countPrompt();
      return get(options);
    };
  });
  const entry = preimage();
  const sign = new URL('/sign/', ORIGIN);
  sign.search = new URLSearchParams({ kind: 'authEntry', authEntry: entry, network: deployment.network, dapp: DAPP, return: `${DAPP}/cb` }).toString();
  await page.goto(sign.toString());
  await expect(page.locator('#approve')).toBeEnabled({ timeout: 20_000 });
  await page.locator('#approve').click();
  await page.waitForURL(`${DAPP}/cb?**`, { timeout: 30_000 });
  expect(prompts).toBe(1);

  const envelope = JSON.parse(Buffer.from(new URL(page.url()).searchParams.get('nido_signed')!, 'base64url').toString('utf8'));
  expect(envelope).toMatchObject({ type: 'nido-auth-payload', v: 1 });
  const payload = mapOf(xdr.ScVal.fromXDR(envelope.authPayload, 'base64'));
  const field = (name: string) => payload.find((e) => symOf(e) === name)!.val;
  expect(xdr.expectUnionVariant(field('context_rule_ids'), 'scvVec').vec!.map((v) => xdr.expectUnionVariant(v, 'scvU32').u32)).toEqual([0]);

  // Both signatures are over the entry's digest (the mocked account signs in
  // the oz_rule_ids dialect), from the passkey and from the key the chain
  // commits to.
  const digest = new Uint8Array(computeAuthDigest(ACCOUNT, new Uint8Array(hash(Buffer.from(entry, 'base64'))), [0], 'oz_rule_ids'));
  const signers = Object.fromEntries(
    mapOf(field('signers')).map((e) => {
      const [, verifier, key] = xdr.expectUnionVariant(e.key, 'scvVec').vec!;
      return [Address.fromScVal(verifier!).toString(), { key: hex(bytesOf(key!)), sig: sigData(bytesOf(e.val)) }];
    }),
  );
  expect(Object.keys(signers).sort()).toEqual([deployment.webauthnVerifier, MLDSA].sort());
  expect(signers[deployment.webauthnVerifier]!.key).toBe(publicKey);
  const clientData = JSON.parse(Buffer.from(signers[deployment.webauthnVerifier]!.sig.client_data!).toString('utf8'));
  expect(clientData.challenge).toBe(Buffer.from(digest).toString('base64url'));
  expect(signers[MLDSA]!.key).toBe(hex(commitment));
  const pqSig = signers[MLDSA]!.sig;
  expect(hex(pqSig.public_key!)).toBe(hex(pq.publicKey));
  expect(ml_dsa65.verify(pqSig.signature!, digest, pq.publicKey, { context: new TextEncoder().encode('nido-mldsa-v1') })).toBe(true);
});
