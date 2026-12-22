import { randomBytes } from 'node:crypto';
import { test, expect, type Page, type TestInfo } from '@playwright/test';
import { passFundStep } from '../../support/fundStep.mts';
import {
  Account,
  Address,
  Asset,
  Contract,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { accountUrl, perch } from '@nidohq/passkey-sdk';

// Real-chain, quarantined with the testnet tier. The Fees page moves what a
// Nido's fee account F holds beyond what it keeps back to the Nido: the 7 XLM
// its live budget refills it to, which includes F's minimum balance, and a
// 0.1 XLM fee buffer (lib/feeAccount/sweep.ts). The Nido is created through the real
// /new-account/ flow with Chromium's virtual authenticator as the passkey
// (with PRF); a throwaway Friendbot account sends F 5 XLM more; the page
// shows what moves and what stays, F sends it, and the button turns off.
//
// Needs a testnet build with the fee account on, as fee-account.testnet.spec.mts
// describes. Screenshots of each step are attached to the test's report.

const PORT = Number(process.env.E2E_PORT || 4399);
const accountOrigin = (account: string) =>
  process.env.NIDO_E2E_HOST
    ? `https:${accountUrl(process.env.NIDO_E2E_HOST, account, '')}`
    : `http:${accountUrl(`nido.localhost:${PORT}`, account, '')}`;
const RPC = 'https://soroban-testnet.stellar.org';
const HORIZON = 'https://horizon-testnet.stellar.org';
const FEE_BUDGETS = 'CBZB3ZGEFD3VFXPNKVNUIDUHQXHR7HJFAI3XSPMSUXRAEXX2LHWZZUOH';
const DUMMY_SOURCE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const NATIVE = Asset.native().contractId(Networks.TESTNET);
const XLM = 10_000_000n;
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

/** `address`'s native balance in stroops, its reserve included. */
async function stroopsOf(address: string): Promise<bigint> {
  return BigInt(String(await read(NATIVE, 'balance', [Address.fromString(address).toScVal()])));
}

/** Stroops as XLM, trailing zeros dropped, as the page writes them. */
function xlm(stroops: bigint): string {
  const frac = (stroops % XLM).toString().padStart(7, '0').replace(/0+$/, '');
  return `${stroops / XLM}${frac ? `.${frac}` : ''}`;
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

/** A throwaway Friendbot account pays `to` `amount` XLM. */
async function payFromFriendbot(to: string, amount: string): Promise<void> {
  const payer = Keypair.random();
  const funded = await fetch(`https://friendbot.stellar.org?addr=${payer.publicKey()}`);
  if (!funded.ok) throw new Error(`friendbot: ${funded.status}`);
  const tx = new TransactionBuilder(await server.getAccount(payer.publicKey()), {
    fee: '100000',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.payment({ destination: to, asset: Asset.native(), amount }))
    .setTimeout(60)
    .build();
  tx.sign(payer);
  const resp = await fetch(`${HORIZON}/transactions`, { method: 'POST', body: new URLSearchParams({ tx: tx.toXDR() }) });
  if (!resp.ok) throw new Error(`payment to the fee account: ${resp.status} ${await resp.text()}`);
}

async function virtualAuthenticator(page: Page): Promise<void> {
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
      hasPrf: true,
    },
  });
}

/** Attach the Fees page as it stands, at desktop and phone widths. */
async function shoot(page: Page, info: TestInfo, name: string): Promise<void> {
  const desktop = page.viewportSize();
  await info.attach(`${name}-desktop`, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await info.attach(`${name}-mobile`, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
  if (desktop) await page.setViewportSize(desktop);
}

test.beforeEach(async ({ page }) => passFundStep(page));

test.describe('@testnet fee account: moving its extra XLM to the Nido', () => {
  test.describe.configure({ timeout: 900_000 });

  test('shows what moves and what stays, sends it from F, then has nothing left to move', async ({ page }, info) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await virtualAuthenticator(page);

    const setup = new Uint8Array(randomBytes(32));
    const account = Address.fromString(
      String(await read(T.factory, 'get_c_address', [xdr.ScVal.scvBytes(perch.setupPublicKey(setup))])),
    ).toString();
    const origin = accountOrigin(account);
    await page.goto(`${origin}/new-account/#salt=${hex(setup)}`);
    await page.locator('#register-btn').click();
    await expect(page.locator('#recovery-enroll-section')).toBeVisible({ timeout: 60_000 });
    await page.locator('#enroll-continue').click();
    await expect(page.locator('#done-section')).toBeVisible({ timeout: 300_000 });
    const record = await feeRecord(page, account);
    expect(record?.index).not.toBeNull();
    const fee = record!.feeAccount;

    await payFromFriendbot(fee, '5');
    await page.goto(`${origin}/fees/`, { waitUntil: 'domcontentloaded' });
    const sweep = page.locator('#fees-sweep');
    await expect(sweep).toBeEnabled({ timeout: 60_000 });
    await expect(page.locator('#fees-sweep-note')).toBeHidden();
    await shoot(page, info, '1-sweep-offered');

    // The live budget refills F's whole balance to 7 XLM, more than its
    // 1 XLM minimum (two 0.5 XLM base reserves, no subentries): it keeps
    // that and the 0.1 XLM buffer.
    const keeps = 7n * XLM + XLM / 10n;
    const feeBefore = await stroopsOf(fee);
    const accountBefore = await stroopsOf(account);
    const amount = feeBefore - keeps;
    expect(amount).toBeGreaterThan(5n * XLM);
    await sweep.click();
    await expect(page.locator('#fees-sweep-confirm')).toBeVisible();
    await expect(page.locator('#fees-sweep-moves')).toHaveText(`${xlm(amount)} XLM moves from your fee account to your Nido.`);
    await expect(page.locator('#fees-sweep-stays')).toContainText(`${xlm(keeps)} XLM stays in your fee account`);
    await expect(page.locator('#fees-sweep-stays')).toContainText(
      '7 XLM it would top itself back up to from your Nido while its budget is live, which includes the 1 XLM the network requires it to hold',
    );
    await shoot(page, info, '2-sweep-confirm');

    await page.locator('#fees-sweep-go').click();
    await expect(page.locator('#nido-toast-msg').filter({ hasText: `Your fee account sent ${xlm(amount)} XLM to your Nido.` })).toBeVisible({
      timeout: 180_000,
    });
    // F paid the transfer's fee out of its buffer, and the Nido has the rest.
    const feeAfter = await stroopsOf(fee);
    expect(feeAfter).toBeLessThan(keeps);
    expect(feeAfter).toBeGreaterThan(keeps - XLM / 10n);
    expect(await stroopsOf(account)).toBe(accountBefore + amount);

    await expect(sweep).toBeDisabled({ timeout: 60_000 });
    await expect(page.locator('#fees-sweep-note')).toHaveText(
      'Nothing to move: your fee account holds only what it needs to keep paying fees.',
    );
    await page.locator('#nido-toast-msg').waitFor({ state: 'hidden', timeout: 15_000 }).catch(() => undefined);
    await shoot(page, info, '3-nothing-to-move');

    expect(errors.filter((e) => /is not defined|Unexpected token/.test(e))).toEqual([]);
  });
});
