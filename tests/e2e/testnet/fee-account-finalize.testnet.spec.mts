import { randomBytes } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import { passFundStep } from '../../support/fundStep.mts';
import { Account, Address, Asset, Contract, Networks, TransactionBuilder, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { accountUrl, perch } from '@nidohq/passkey-sdk';

// Real-chain, quarantined with the testnet tier. A new passkey-only Nido
// (virtual authenticator without PRF) on a testnet build with the fee
// account on. "Finalizing your wallet" opens the account's fee budget and
// approves its allowance with two passkey prompts that nothing taps for.
// Firefox refuses such a prompt at once with NotAllowedError ("CredentialsContainer
// request is not allowed.") when the page is not the active tab of the
// focused window; headless Chromium cannot lose focus, so this spec raises
// that same rejection from navigator.credentials.get while the user is
// "away". The page must then offer a tap to continue, not an error, and
// that tap must finish with exactly the two prompts.
//
// Needs a testnet build with the fee account on (`PUBLIC_FEE_ACCOUNT=true`),
// as fee-account.testnet.spec.mts does.

const PORT = Number(process.env.E2E_PORT || 4399);
const accountOrigin = (account: string) =>
  process.env.NIDO_E2E_HOST
    ? `https:${accountUrl(process.env.NIDO_E2E_HOST, account, '')}`
    : `http:${accountUrl(`nido.localhost:${PORT}`, account, '')}`;
const RPC = 'https://soroban-testnet.stellar.org';
const DUMMY_SOURCE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const XLM_SAC = Asset.native().contractId(Networks.TESTNET);
const T = perch.TESTNET;
const server = new rpc.Server(RPC);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

async function read(contract: string, fn: string, args: xdr.ScVal[]): Promise<unknown> {
  const tx = new TransactionBuilder(new Account(DUMMY_SOURCE, '0'), { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(contract).call(fn, ...args))
    .setTimeout(0)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${fn}: ${sim.error}`);
  return scValToNative(sim.result!.retval);
}

/** The virtual authenticator, without PRF, and a count of get() calls; a
 *  get() made while `__away` is set is refused as Firefox refuses it. */
async function passkeyWithoutPrf(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
      hasPrf: false,
    },
  });
  await page.addInitScript(() => {
    const w = window as unknown as { __gets: number; __away: boolean };
    const real = navigator.credentials.get.bind(navigator.credentials);
    w.__gets = 0;
    w.__away = false;
    navigator.credentials.get = (opts?: CredentialRequestOptions) => {
      if (w.__away) return Promise.reject(new DOMException('CredentialsContainer request is not allowed.', 'NotAllowedError'));
      w.__gets++;
      return real(opts);
    };
  });
}

const prompts = (page: Page) => page.evaluate(() => (window as unknown as { __gets: number }).__gets);
const away = (page: Page, v: boolean) => page.evaluate((x) => void ((window as unknown as { __away: boolean }).__away = x), v);

test.beforeEach(async ({ page }) => passFundStep(page));

test.describe('@testnet fee account: Finalizing after a refused passkey prompt', () => {
  test.describe.configure({ timeout: 900_000 });

  test('offers Continue with the confirmations left, and Continue finishes with two prompts', async ({ page }) => {
    await passkeyWithoutPrf(page);
    const setup = new Uint8Array(randomBytes(32));
    const account = Address.fromString(
      String(await read(T.factory, 'get_c_address', [xdr.ScVal.scvBytes(perch.setupPublicKey(setup))])),
    ).toString();
    await page.goto(`${accountOrigin(account)}/new-account/#salt=${hex(setup)}`);
    await page.locator('#register-btn').click();
    const enroll = page.locator('#recovery-enroll-section');
    const pq = page.locator('#pq-section');
    await expect(enroll.or(pq).first()).toBeVisible({ timeout: 60_000 });
    if (await enroll.isVisible()) await page.locator('#enroll-continue').click();
    await expect(pq).toBeVisible({ timeout: 60_000 });

    // Go on passkey-only, then leave the page while it deploys.
    await page.locator('#pq-without').click();
    await away(page, true);
    await expect(page.locator('#finalize-retry')).toBeVisible({ timeout: 300_000 });
    await expect(page.locator('#finalize-retry')).toHaveText('Continue');
    await expect(page.locator('#finalize-note')).toHaveText(
      "Your Nido is created and funded. Two passkey confirmations are left to set up the budget that pays its network fees. Tap Continue when you're ready.",
    );
    await expect(page.locator('#error-box')).toBeHidden();
    // Created and funded, as it says.
    expect(Number(await read(XLM_SAC, 'balance', [Address.fromString(account).toScVal()]))).toBeGreaterThan(0);

    await away(page, false);
    const before = await prompts(page);
    await page.locator('#finalize-retry').click();
    await expect(page.locator('#done-section')).toBeVisible({ timeout: 300_000 });
    expect((await prompts(page)) - before).toBe(2);
  });
});
