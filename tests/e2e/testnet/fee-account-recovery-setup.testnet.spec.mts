import { randomBytes } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { Account, Address, Asset, Contract, Networks, TransactionBuilder, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { accountUrl, perch } from '@nidohq/passkey-sdk';

// Real-chain, quarantined with the testnet tier. A new passkey-only Nido
// (virtual authenticator without PRF) on a testnet build with the fee
// account on, then recovery set up from /security/recovery/. That setup is
// the account's first policy document, and its network fee (about 5.4 XLM on
// testnet, nearly all rent for the entries it creates) is more than a fee
// account ever holds: a refill tops it up to its budget's 5 XLM target and
// no further. The wallet sees that before the passkey prompt and sends this
// one action through the relayer, so recovery is saved and the fee account
// pays nothing.
//
// Needs a testnet build with the fee account on (`PUBLIC_FEE_ACCOUNT=true`)
// and the relayer (`PUBLIC_RELAYER_URL`), as fee-account-finalize does.

const PORT = Number(process.env.E2E_PORT || 4399);
const accountOrigin = (account: string) =>
  process.env.NIDO_E2E_HOST
    ? `https:${accountUrl(process.env.NIDO_E2E_HOST, account, '')}`
    : `http:${accountUrl(`nido.localhost:${PORT}`, account, '')}`;
const RPC = 'https://soroban-testnet.stellar.org';
const DUMMY_SOURCE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const XLM_SAC = Asset.native().contractId(Networks.TESTNET);
const BUDGETS = 'CBZB3ZGEFD3VFXPNKVNUIDUHQXHR7HJFAI3XSPMSUXRAEXX2LHWZZUOH';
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
const balance = async (a: string) => BigInt((await read(XLM_SAC, 'balance', [Address.fromString(a).toScVal()])) as bigint);

test.describe('@testnet fee account: an action that costs more than the fee account holds', () => {
  test.describe.configure({ timeout: 900_000 });

  test('setting up recovery on a passkey-only Nido goes through the relayer, and the fee account pays nothing', async ({ page }) => {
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
    const relayed: string[] = [];
    page.on('response', async (r) => {
      if (!r.url().endsWith('/relay')) return;
      const h = (await r.json().catch(() => null))?.data?.hash;
      if (typeof h === 'string' && h) relayed.push(h);
    });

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
    await page.locator('#pq-without').click();
    await expect(page.locator('#done-section')).toBeVisible({ timeout: 400_000 });

    const record = await page.evaluate(
      ([a, b]) => {
        const key = Object.keys(localStorage).find((k) => k.startsWith(`nido:testnet:fee-account:${b}:${a}:`));
        return key ? (JSON.parse(localStorage.getItem(key)!) as { feeAccount: string; index: number | null }) : null;
      },
      [account, BUDGETS] as const,
    );
    expect(record?.index).toBe(0);
    const f = record!.feeAccount;
    const before = await balance(f);
    const relayedBefore = relayed.length;

    await page.goto(`${accountOrigin(account)}/security/recovery/`, { waitUntil: 'networkidle' });
    await page.locator('input[name="profile"][value="loss"]').check();
    await page.locator('input[name="mode"][value="zk-only"]').check();
    await page.locator('select[name="timing"]').selectOption('quick');
    await page.getByRole('button', { name: /Create my recovery kit/ }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Download recovery kit' }).click();
    await download;
    await page.locator('[data-kit-saved]').check();
    await page.getByRole('button', { name: /Turn on recovery/ }).click();
    await expect(page.getByText('Recovery saved')).toBeVisible({ timeout: 300_000 });

    expect(relayed.length).toBeGreaterThan(relayedBefore);
    expect(await balance(f)).toBe(before);
  });
});
