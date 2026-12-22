import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { test, expect, type CDPSession, type Page } from '@playwright/test';
import { passFundStep } from '../../support/fundStep.mts';
import { Account, Address, Contract, Networks, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { accountUrl, perch } from '@nidohq/passkey-sdk';

// Real-chain, quarantined with the testnet tier: a dApp running
// @nidohq/wallet-sdk asks a new Nido, through submitOperations, to make one
// contract call (a status message the account authors). The signing window
// builds the transaction from the account's fee account F, signs the
// account's authorization with the passkey, hands the request over to the
// dApp's SDK, and submits it from F. The dApp then follows it with
// getOperationsStatus until it reads success, and the chain shows F as the
// transaction's source and fee payer.
//
// The account is created through /new-account/ with Chromium's virtual
// authenticator; the passkey has no PRF, so F's key is one this browser
// keeps. A virtual authenticator belongs to one tab, so the request window
// gets its own, holding the same passkey.
//
// Needs a testnet build with the fee account on, for example:
//   PUBLIC_STELLAR_NETWORK=testnet PUBLIC_FEE_ACCOUNT=true \
//   PUBLIC_RELAYER_URL=https://nido.fly.dev \
//   PUBLIC_RELAYER_SIM_SOURCE=GCYVFKNTVZA5AY3KJWPW4NU4247UDDFFOCT4C3WCOKUDQQABIZRZ46I3 \
//   npx astro build --root ./packages/frontend

const PORT = Number(process.env.E2E_PORT || 4399);
const BASE = `http://nido.localhost:${PORT}`;
const DAPP = `http://dapp.localhost:${PORT}`;
const RPC = 'https://soroban-testnet.stellar.org';
const HORIZON = 'https://horizon-testnet.stellar.org';
const FEE_BUDGETS = 'CBZB3ZGEFD3VFXPNKVNUIDUHQXHR7HJFAI3XSPMSUXRAEXX2LHWZZUOH';
const DUMMY_SOURCE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const REGISTRY = 'CDBL7MNO7UI5OAAIC67UIWKQ4P3S6RVQSFCQXUHUW6TOFCXSYRPNHY4S';
const STATUS_FALLBACK = 'CD5FK6CQ7QIZ5ONARG36Y53ERI5PIBGELSJUTD7OXYLK6EQAS4N3TFBV';
const T = perch.TESTNET;
const server = new rpc.Server(RPC);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

/** A blank page at `dappOrigin` running @nidohq/wallet-sdk from source. As
 *  tests/support/walletSdk.ts does for the fast tier, which an ES module
 *  spec like this one cannot load. */
async function openDappPage(page: Page, dappOrigin: string): Promise<void> {
  const url = `${dappOrigin}/wallet-sdk-dapp/`;
  await page.route(url, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>dApp</title><body>dApp</body>' }),
  );
  await page.goto(url, { waitUntil: 'load' });
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('../../../packages/wallet-sdk/src/index.ts', import.meta.url))],
    bundle: true,
    format: 'iife',
    globalName: 'NidoWalletSdk',
    platform: 'browser',
    target: 'es2020',
    write: false,
    legalComments: 'none',
    inject: [fileURLToPath(new URL('../../support/walletSdkBuffer.ts', import.meta.url))],
  });
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
}

async function read(contract: string, fn: string, args: xdr.ScVal[]): Promise<unknown> {
  const tx = new TransactionBuilder(new Account(DUMMY_SOURCE, '0'), { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(contract).call(fn, ...args))
    .setTimeout(0)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${fn}: ${sim.error}`);
  return scValToNative(sim.result!.retval);
}

async function statusMessageContract(): Promise<string> {
  try {
    const id = await read(REGISTRY, 'fetch_contract_id', [nativeToScVal('status-message', { type: 'string' })]);
    if (typeof id === 'string' && id) return id;
  } catch {
    /* the fallback below */
  }
  return STATUS_FALLBACK;
}

async function payerOf(hash: string): Promise<{ source: string; feeAccount: string; successful: boolean }> {
  const resp = await fetch(`${HORIZON}/transactions/${hash}`);
  if (!resp.ok) throw new Error(`horizon transaction ${hash}: ${resp.status}`);
  const body = (await resp.json()) as { source_account: string; fee_account: string; successful: boolean };
  return { source: body.source_account, feeAccount: body.fee_account, successful: body.successful };
}

async function feeRecord(page: Page, account: string): Promise<{ feeAccount: string; index: number | null } | null> {
  return page.evaluate(
    ([acct, budgets]) => {
      const passkey = localStorage.getItem(`passkey:${acct}:publicKey`);
      const raw = passkey && localStorage.getItem(`nido:testnet:fee-account:${budgets}:${acct}:${passkey.toLowerCase()}`);
      return raw ? (JSON.parse(raw) as { feeAccount: string; index: number | null }) : null;
    },
    [account, FEE_BUDGETS] as const,
  );
}

const AUTHENTICATOR = {
  protocol: 'ctap2',
  transport: 'internal',
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: true,
  automaticPresenceSimulation: true,
  hasPrf: false,
} as const;

async function virtualAuthenticator(page: Page): Promise<{ cdp: CDPSession; authenticatorId: string }> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: AUTHENTICATOR });
  return { cdp, authenticatorId };
}

/** Give `page` its own virtual authenticator holding the passkeys of `from`. */
async function sharePasskeys(from: { cdp: CDPSession; authenticatorId: string }, page: Page): Promise<void> {
  const { credentials } = await from.cdp.send('WebAuthn.getCredentials', { authenticatorId: from.authenticatorId });
  const to = await virtualAuthenticator(page);
  for (const credential of credentials) {
    await to.cdp.send('WebAuthn.addCredential', { authenticatorId: to.authenticatorId, credential });
  }
}

test.beforeEach(async ({ page }) => passFundStep(page));

test.describe('@testnet a dApp submits operations through the wallet SDK', () => {
  test.describe.configure({ timeout: 900_000 });
  test.skip(({ browserName }) => browserName !== 'chromium', 'the virtual authenticator is a Chromium (CDP) feature');

  test('submitOperations is paid by the fee account and getOperationsStatus follows it to success', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const main = await virtualAuthenticator(page);

    // 1. A new Nido with its fee account.
    const setup = new Uint8Array(randomBytes(32));
    const account = Address.fromString(String(await read(T.factory, 'get_c_address', [xdr.ScVal.scvBytes(perch.setupPublicKey(setup))]))).toString();
    const origin = `http:${accountUrl(`nido.localhost:${PORT}`, account, '')}`;
    await page.goto(`${origin}/new-account/#salt=${hex(setup)}`);
    await page.locator('#register-btn').click();
    const enroll = page.locator('#recovery-enroll-section');
    const pq = page.locator('#pq-section');
    await expect(enroll.or(pq).first()).toBeVisible({ timeout: 60_000 });
    if (await enroll.isVisible()) await page.locator('#enroll-continue').click();
    await expect(pq).toBeVisible({ timeout: 60_000 });
    await page.locator('#pq-without').click();
    await expect(page.locator('#done-section')).toBeVisible({ timeout: 300_000 });
    const record = await feeRecord(page, account);
    expect(record?.feeAccount).toMatch(/^G[A-Z2-7]{55}$/);

    // 2. The dApp asks for one contract call the account authorizes.
    const statusId = await statusMessageContract();
    const message = `wallet sdk e2e ${Date.now()}`;
    const operation = new Contract(statusId)
      .call('udpate_message', nativeToScVal(message, { type: 'string' }), Address.fromString(account).toScVal())
      .toXDR('base64');
    await openDappPage(page, DAPP);
    const popup = page.waitForEvent('popup');
    const submitted = page.evaluate(
      ({ base, account, operation }) => {
        const sdk = (window as any).NidoWalletSdk;
        const w = new sdk.NidoWallet({ base, networkPassphrase: 'Test SDF Network ; September 2015' });
        return w.submitOperations([operation], { address: account, requestId: 'status-1' });
      },
      { base: BASE, account, operation },
    );
    const win = await popup;
    win.on('pageerror', (e) => errors.push(`window: ${e.message}`));
    await sharePasskeys(main, win);
    await expect(win.locator('#auth-tree')).toBeVisible({ timeout: 120_000 });
    await expect(win.locator('#approve')).toBeEnabled({ timeout: 60_000 });
    await win.locator('#approve').click();

    // 3. The SDK answers with the requestId once the transaction is sent.
    expect(await submitted).toEqual({ requestId: 'status-1' });

    // 4. The dApp follows it to success, from its own record and the chain.
    type Status = { status?: string; txHash?: string; error?: { code: number; message: string } };
    const status = () =>
      page.evaluate((base) => {
        const sdk = (window as any).NidoWalletSdk;
        return new sdk.NidoWallet({ base, networkPassphrase: 'Test SDF Network ; September 2015' }).getOperationsStatus('status-1');
      }, BASE) as Promise<Status>;
    let last: Status = {};
    await expect
      .poll(
        async () => {
          last = await status();
          expect(last.status, JSON.stringify(last)).not.toBe('failed');
          return last.status;
        },
        { timeout: 180_000, intervals: [3_000] },
      )
      .toBe('success');
    expect(last.txHash).toMatch(/^[0-9a-f]{64}$/);
    // Final statuses are kept.
    expect(await status()).toEqual(last);

    // 5. The chain: F was the source and paid, and the message is the account's.
    const paid = await payerOf(last.txHash!);
    expect(paid.successful).toBe(true);
    expect(paid.source).toBe(record!.feeAccount);
    expect(paid.feeAccount).toBe(record!.feeAccount);
    expect(await read(statusId, 'get_message', [Address.fromString(account).toScVal()])).toBe(message);

    // The window stays open after the success: the app may reuse it for its
    // next request, so it never closes itself.
    await expect(win.getByText('Done. You can close this window.')).toBeVisible({ timeout: 60_000 });
    expect(win.isClosed()).toBe(false);

    // The same requestId cannot be used again.
    const again = (await page.evaluate(
      ({ base, account, operation }) => {
        const sdk = (window as any).NidoWalletSdk;
        const w = new sdk.NidoWallet({ base, networkPassphrase: 'Test SDF Network ; September 2015' });
        return w.submitOperations([operation], { address: account, requestId: 'status-1' });
      },
      { base: BASE, account, operation },
    )) as { error?: { code: number; ext?: string[] } };
    expect(again.error?.code).toBe(-3);
    expect(again.error?.ext).toContain('nido:duplicate-request-id');

    expect(errors.filter((e) => /is not defined|Unexpected token/.test(e))).toEqual([]);
  });
});
