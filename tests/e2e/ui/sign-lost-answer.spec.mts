import { test, expect } from '@playwright/test';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { buildPolicyDoc, canonicalJson, docHash, parsePolicyDocJson, type PolicyDoc } from '@nidohq/passkey-sdk';
import { accountViews, deployment, deploymentViews, mockPerchChain, type Invocation } from '../../support/perchRpcMock.mts';
import { createShimPasskey, installPasskeyShim } from '../../support/passkeyShim.mts';

// /sign/ through the real signing path (the passkey ceremony, the signed
// authorization, the account's submit) against a build with a Perch
// deployment and a mocked chain (tests/support/perchRpcMock.mts), when the
// answer to the first request carrying the signed authorization (the enforce
// simulation) is lost. The chain may hold a usable authorization, so the
// page must have recorded it before that request and keep Approve off until
// it settles, after a reload too.
//
// Needs `packages/frontend/dist-perch`:
//   PUBLIC_STELLAR_NETWORK=testnet \
//   PUBLIC_PERCH_DEPLOYMENT="$(cat tests/support/perch-fixture-deployment.json)" \
//     npx astro build --root ./packages/frontend --outDir ./dist-perch

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const ACCOUNT = contract(31);
const GAME = contract(42);
const APP_KEY = '04' + 'cd'.repeat(64);
const WALLET = `http://${ACCOUNT.toLowerCase()}.nido.localhost:4397`;
const DAPP = 'http://dapp.localhost:4397';

const adminDoc = (key: string): PolicyDoc =>
  buildPolicyDoc({
    network: deployment.network,
    signers: [{ id: 'admin', kind: 'passkey', verifier: deployment.webauthnVerifier, publicKey: key }],
    permissions: [{ name: 'admin', on: 'self-admin', by: ['admin'] }],
  });

function grantUrl(): string {
  const p = new URLSearchParams({
    origin: DAPP,
    return: `${DAPP}/play`,
    pubkey: APP_KEY,
    duration: '24h',
    'grant.0.label': 'guess',
    'grant.0.target': GAME,
    'grant.0.functions': 'guess',
    'grant.0.limit': 'none',
  });
  return `${WALLET}/security/delegate-doc/?${p}`;
}

test.describe('sign: a lost answer after the approval was signed @fast', () => {
  test('the approval is recorded before it is sent, and Approve stays off, after a reload too', async ({ context, page }) => {
    await installPasskeyShim(context);
    await page.route(`${WALLET}/blank`, (route) => route.fulfill({ contentType: 'text/html', body: '' }));
    await page.goto(`${WALLET}/blank`);
    const { publicKeyHex, credentialIdB64u } = await createShimPasskey(page);
    await page.unroute(`${WALLET}/blank`);
    const owner = adminDoc(publicKeyHex);
    const submitter = Keypair.random();
    const submitted: Invocation[] = [];
    const enforce = { received: 0, loseAnswer: true };
    await mockPerchChain(
      page,
      {
        ...deploymentViews(),
        ...accountViews(ACCOUNT, {
          canonical: canonicalJson(owner),
          rules: [
            {
              context_type: { tag: 'CallContract', values: [ACCOUNT] },
              id: 0,
              name: 'admin',
              policies: [],
              recovery: false,
              signers: [{ tag: 'External', values: [deployment.webauthnVerifier, Buffer.from(publicKeyHex, 'hex')] }],
              valid_until: undefined,
            },
          ],
        }),
        [`${ACCOUNT}:applied_doc_hash`]: Buffer.from(docHash(owner), 'hex'),
        [`${ACCOUNT}:apply_doc`]: ([json]: unknown[]) =>
          Buffer.from(docHash(parsePolicyDocJson(Buffer.from(json as Uint8Array).toString('utf8'))), 'hex'),
      },
      { selfAuthorizing: [ACCOUNT], classicAccounts: [submitter.publicKey()], submitted, enforce },
    );
    await page.route(`${DAPP}/**`, (route) => route.fulfill({ contentType: 'text/html', body: '<title>Guess</title>' }));

    await page.goto(`${WALLET}/security/`);
    await page.evaluate(
      ([acc, cid, pk, secret]) => {
        localStorage.setItem(`passkey:${acc}:credentialId`, cid!);
        localStorage.setItem(`passkey:${acc}:publicKey`, pk!);
        localStorage.setItem('nido:testnet:name-keypair', secret!);
      },
      [ACCOUNT, credentialIdB64u, publicKeyHex, submitter.secret()],
    );

    await page.goto(grantUrl());
    await expect(page.locator('#doc-hash')).toHaveText(/^[0-9a-f]{64}$/);
    await page.locator('#approve').click();
    await page.waitForURL(/\/sign\/\?req=/);
    await expect(page.locator('#approve')).toBeEnabled();
    await page.locator('#approve').click();

    // The signed authorization reached the chain once, and its answer was lost.
    await expect.poll(() => enforce.received).toBe(1);
    const notice = page.getByText(/Approve stays off until it has expired unused/);
    await expect(notice).toBeVisible();
    await expect(page.locator('#approve')).toBeDisabled();
    const pendingKey = `nido:testnet:sign-pending-auth:${ACCOUNT}`;
    const record = await page.evaluate((key) => localStorage.getItem(key), pendingKey);
    expect(JSON.parse(record!)).toMatchObject({ account: ACCOUNT, expirationLedger: 1_020 });
    expect(submitted).toEqual([]);

    // After a reload the page still waits for it.
    await page.reload();
    await expect(notice).toBeVisible();
    await expect(page.locator('#approve')).toBeDisabled();
    expect(await page.evaluate((key) => localStorage.getItem(key), pendingKey)).toBe(record);
    expect(enforce.received).toBe(1);
    expect(submitted).toEqual([]);
  });
});
