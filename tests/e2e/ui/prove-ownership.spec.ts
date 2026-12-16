import { createHash } from 'node:crypto';
import { Address, Networks, StrKey, xdr } from '@stellar/stellar-sdk';
import type { BrowserContext, Page } from '@playwright/test';
import { test, expect, SEED_HEX } from '../../support/fixtures';
import { getInitScript } from '../../support/auth/bundle';
import { credentialIdForLabel, privateKeyForCredentialId, publicKeyFromPrivate } from '../../support/auth/vault';
import { ACCOUNT, APEX, RELAYER_URL, accountOrigin, mockSetupChain, type SetupChain } from '../../support/setupFlowMock';
import { emulateWebKitPartitioning } from '../../support/webkitPartitioning';

// An account this browser did not set up becomes owned here with one passkey
// approval: the apex issues a challenge, the account's own sign page
// (/sign/prove/) signs it with the passkey, and the apex checks the signed
// entry against the account's rule 0 as the chain stores it. Nothing is
// submitted. Runs on the wallet built for mainnet (setupFlowMock.ts), with
// the account deployed on the mocked chain and its admin passkey the in-page
// test authenticator's resident credential: a passkey synced from another
// device, which this browser's storage knows nothing of.

const DAPP = 'https://app.example';
const CONNECT = `https://${APEX}/connect/?dapp=${encodeURIComponent(DAPP)}&return=${encodeURIComponent(`${DAPP}/cb`)}`;
const seed = Buffer.from(SEED_HEX, 'hex');

// The proof's signing domain and authorization payload, as
// packages/frontend/src/lib/registry/ownershipProof.ts builds them.
const PROOF_SIGNING_DOMAIN = 'Nido ownership proof (v1):\n';
const sha256 = (b: string | Buffer) => createHash('sha256').update(b).digest();
function proofPreimage(network: string, account: string, nonce: bigint, expirationLedger: number): string {
  const target = StrKey.encodeContract(sha256('nido/registry/prove-ownership/v1'));
  return xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({
      networkId: sha256(network),
      nonce,
      signatureExpirationLedger: expirationLedger,
      invocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: Address.fromString(account).toScAddress(),
            functionName: 'execute',
            args: [Address.fromString(target).toScVal(), xdr.ScVal.scvSymbol('prove_ownership'), xdr.ScVal.scvVec([])],
          }),
        ),
        subInvocations: [],
      }),
    }),
  ).toXDR('base64');
}

async function syncedPasskey(): Promise<{ credentialIdB64u: string; publicKey: Buffer }> {
  const credentialId = await credentialIdForLabel(seed, 'default');
  const publicKey = Buffer.from(publicKeyFromPrivate(await privateKeyForCredentialId(seed, credentialId)));
  return { credentialIdB64u: Buffer.from(credentialId).toString('base64url'), publicKey };
}

/** The deployed account, with the synced passkey as its admin. Counts
 *  requests to the relayer, which nothing here may reach. */
async function mockAccount(context: BrowserContext): Promise<SetupChain & { relayed: () => number }> {
  const { publicKey } = await syncedPasskey();
  const chain = await mockSetupChain(context, { deployed: [ACCOUNT], adminKeys: { [ACCOUNT]: publicKey } });
  let relayed = 0;
  context.on('request', (r) => {
    if (r.url().startsWith(RELAYER_URL)) relayed++;
  });
  return Object.assign(chain, { relayed: () => relayed });
}

/** "Already have a Nido?" on the apex: the account becomes known here. */
async function noteOnApex(page: Page) {
  await page.goto(`https://${APEX}/`);
  const menu = page.locator('.mynido').filter({ has: page.locator('[data-mynido-trigger]:visible') }).first();
  await menu.locator('[data-mynido-trigger]').click();
  await menu.locator('.mn-existing-input').fill(ACCOUNT);
  await menu.locator('.mn-existing button[type=submit]').click();
  await page.waitForURL(`${accountOrigin(ACCOUNT)}/**`, { timeout: 30_000 });
}

async function openChooser(page: Page) {
  await page.goto(CONNECT);
  await expect(page.locator('#accounts-checking')).toBeHidden({ timeout: 20_000 });
}

/** On the account's /sign/prove/ page: it names the Nido and the site that
 *  asked, and only the click on "Set up this Nido here" starts the passkey. */
async function approveProof(page: Page) {
  await page.waitForURL(`${accountOrigin(ACCOUNT)}/sign/prove/?**`, { timeout: 30_000 });
  await expect(page.getByRole('heading', { name: 'Set up this Nido here?' })).toBeVisible();
  await expect(page.locator('#prove-account')).toHaveText(ACCOUNT);
  await expect(page.locator('#prove-asker-row')).toHaveText(APEX);
  const setUp = page.getByRole('button', { name: 'Set up this Nido here' });
  await expect(setUp).toBeEnabled({ timeout: 20_000 });
  await setUp.click();
}

/** Counts passkey prompts (WebAuthn `get` calls) on every page of `context`. */
async function countPasskeyPrompts(context: BrowserContext) {
  await context.addInitScript(() => {
    // Wrap the container's own `get`: the test authenticator patches the
    // prototype where the engine has one, and defines its own container
    // (with `get` on it) where it has none (Linux WebKit).
    const container = navigator.credentials as (CredentialsContainer & { get: (...a: unknown[]) => unknown }) | undefined;
    if (!container?.get) return;
    const get = container.get.bind(container);
    container.get = function (...args: unknown[]) {
      sessionStorage.setItem('__prompts', String(Number(sessionStorage.getItem('__prompts') ?? '0') + 1));
      return get(...args);
    } as never;
  });
}

function expectNothingSubmitted(chain: SetupChain & { relayed: () => number }) {
  expect(chain.rpcMethods).not.toContain('sendTransaction');
  expect(chain.relayed()).toBe(0);
}

for (const webkit of [false, true]) {
  test.describe(`@fast ownership proof${webkit ? ' (WebKit storage)' : ''}`, () => {
    test.describe.configure({ timeout: 90_000 });

    test('a synced passkey sets up an account this browser never set up, and the dApp chooser offers it', async ({
      context,
      page,
    }) => {
      if (webkit) await emulateWebKitPartitioning(context);
      const chain = await mockAccount(context);
      await noteOnApex(page);

      await openChooser(page);
      await expect(page.locator('#accounts-list .account-row')).toHaveCount(0);
      const known = page.locator('#known-list .account-row');
      await expect(known).toHaveCount(1);
      await expect(known).toContainText('Not set up on this device');

      await known.getByRole('button', { name: 'Set up here' }).click();
      await approveProof(page);

      // Back on the chooser it started from, with the account offered.
      await page.waitForURL(CONNECT, { timeout: 30_000 });
      await expect(page.locator('#accounts-checking')).toBeHidden({ timeout: 20_000 });
      const rows = page.locator('#accounts-list .account-row');
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText(ACCOUNT);
      await expect(page.locator('#known-list .account-row')).toHaveCount(0);

      // The same approval set up this device to sign for the account.
      const { publicKey } = await syncedPasskey();
      await page.goto(`${accountOrigin(ACCOUNT)}/__blank`);
      expect(await page.evaluate((id) => localStorage.getItem(`passkey:${id}:publicKey`), ACCOUNT)).toBe(
        publicKey.toString('hex'),
      );
      expectNothingSubmitted(chain);
    });
  });
}

test.describe('@fast ownership proof from the account page', () => {
  test.describe.configure({ timeout: 90_000 });

  test('the refused sign-in notice adds the account with its passkey and returns', async ({ context, page }) => {
    await emulateWebKitPartitioning(context);
    const chain = await mockAccount(context);
    const { credentialIdB64u, publicKey } = await syncedPasskey();
    // Active on its own origin with the passkey record; the apex holds no row.
    await page.goto(`${accountOrigin(ACCOUNT)}/__blank`);
    await page.evaluate(
      ({ id, cred, key }) => {
        localStorage.setItem('nido:mainnet:accounts', JSON.stringify([id]));
        localStorage.setItem(`passkey:${id}:credentialId`, cred);
        localStorage.setItem(`passkey:${id}:publicKey`, key);
      },
      { id: ACCOUNT, cred: credentialIdB64u, key: publicKey.toString('hex') },
    );

    await page.goto(`${accountOrigin(ACCOUNT)}/account/`);
    const notice = page.locator('.signin-notice');
    const add = notice.locator('button');
    await expect(add).toHaveText('Add it', { timeout: 30_000 });
    await add.click();
    await expect(add).toHaveText('Add with passkey', { timeout: 30_000 });
    await add.click();
    await approveProof(page);

    await page.waitForURL(`${accountOrigin(ACCOUNT)}/account/`, { timeout: 30_000 });
    const confirmed = () =>
      page.evaluate((id) => localStorage.getItem(`nido:mainnet:bridge:confirmed:${id}`), ACCOUNT);
    await expect.poll(confirmed, { timeout: 30_000 }).toBe('active');
    await expect(notice).toBeHidden();

    await openChooser(page);
    await expect(page.locator('#accounts-list .account-row')).toHaveCount(1);
    expectNothingSubmitted(chain);
  });
});

test.describe('@fast ownership proof confirmation', () => {
  test.describe.configure({ timeout: 90_000 });

  test('a link alone raises no passkey prompt, and Cancel returns to the apex with nothing added', async ({
    context,
    page,
  }) => {
    await countPasskeyPrompts(context);
    const chain = await mockAccount(context);
    await noteOnApex(page);
    await openChooser(page);
    await page.locator('#known-list').getByRole('button', { name: 'Set up here' }).click();

    await page.waitForURL(`${accountOrigin(ACCOUNT)}/sign/prove/?**`, { timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'Set up this Nido here' })).toBeEnabled({ timeout: 20_000 });
    await page.waitForTimeout(1_000);
    // The counter is in place on this page, and nothing has prompted.
    expect(await page.evaluate(() => String(navigator.credentials.get).includes('__prompts'))).toBe(true);
    expect(await page.evaluate(() => sessionStorage.getItem('__prompts'))).toBeNull();

    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.waitForURL(`https://${APEX}/`, { timeout: 30_000 });
    await openChooser(page);
    await expect(page.locator('#accounts-list .account-row')).toHaveCount(0);
    await expect(page.locator('#known-list .account-row')).toHaveCount(1);
    expectNothingSubmitted(chain);
  });
});

test.describe('@fast ownership proof refusals', () => {
  test.describe.configure({ timeout: 90_000 });

  test('a proof over a challenge this browser never issued, carried in by a link, adds nothing', async ({
    browser,
    context,
    page,
  }) => {
    // Another browser starts a proof and signs it for real; its answer is
    // held before its apex can use it.
    const other = await browser.newContext();
    await other.addInitScript({ content: `window.__TEST_AUTH_CONFIG__=${JSON.stringify({ seedHex: SEED_HEX })};` });
    await other.addInitScript({ content: await getInitScript() });
    await mockAccount(other);
    await other.route(`https://${APEX}/prove/`, (route) =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>held</title>' }),
    );
    const otherPage = await other.newPage();
    await noteOnApex(otherPage);
    await openChooser(otherPage);
    await otherPage.locator('#known-list').getByRole('button', { name: 'Set up here' }).click();
    await approveProof(otherPage);
    await otherPage.waitForURL(/\/prove\/#nonce=[0-9a-f]{16}&proof=/, { timeout: 30_000 });
    const crafted = otherPage.url();
    await other.close();

    // This browser knows the account but never issued that challenge.
    const chain = await mockAccount(context);
    await noteOnApex(page);
    await page.goto(crafted);
    await expect(page.locator('#prove-title')).toHaveText('That link looks off', { timeout: 30_000 });
    expect(new URL(page.url()).hash).toBe('');

    await openChooser(page);
    await expect(page.locator('#accounts-list .account-row')).toHaveCount(0);
    await expect(page.locator('#known-list .account-row')).toHaveCount(1);
    expectNothingSubmitted(chain);
  });

  test("a dApp can't have the account sign the proof's shape or under its domain", async ({ context, page }) => {
    await mockAccount(context);
    const { credentialIdB64u, publicKey } = await syncedPasskey();
    await page.goto(`${accountOrigin(ACCOUNT)}/__blank`);
    await page.evaluate(
      ({ id, cred, key }) => {
        localStorage.setItem(`passkey:${id}:credentialId`, cred);
        localStorage.setItem(`passkey:${id}:publicKey`, key);
      },
      { id: ACCOUNT, cred: credentialIdB64u, key: publicKey.toString('hex') },
    );
    const sign = (params: Record<string, string>) =>
      `${accountOrigin(ACCOUNT)}/sign/?${new URLSearchParams({ ...params, dapp: DAPP, return: `${DAPP}/cb` })}`;
    const entry = proofPreimage(Networks.PUBLIC, ACCOUNT, 0xaan, 1_050);

    for (const url of [
      sign({ kind: 'message', message: `${PROOF_SIGNING_DOMAIN}${'00'.repeat(32)}` }),
      sign({ kind: 'authEntry', authEntry: entry }),
    ]) {
      await page.goto(url);
      await expect(page.locator('#error-box')).toContainText('shaped like a Nido ownership proof', { timeout: 20_000 });
      await expect(page.locator('#approve')).toBeDisabled();
    }
  });
});
