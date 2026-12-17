import { randomBytes } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import { Account, Address, Asset, Contract, Networks, TransactionBuilder, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { accountUrl, perch } from '@nidohq/passkey-sdk';

// Real-chain, quarantined with the testnet tier. A new passkey-only Nido
// (virtual authenticator without PRF, so its fee account F's key is kept in
// the browser) on a testnet build with the fee account on. Setting it up has
// F approve the account for all F holds, signed by F with no passkey prompt.
// A recovery is stood in for: this browser forgets F's key and record and
// marks the fee account's move pending, as completing a recovery does, so
// the Fees page's move makes a new F. The move must first take back what the
// replaced F holds above its reserve into the account, through that
// allowance and authorized by the passkey, then close F's entry.
//
// Needs a testnet build with the fee account on (`PUBLIC_FEE_ACCOUNT=true`),
// as fee-account-finalize.testnet.spec.mts does.

const PORT = Number(process.env.E2E_PORT || 4399);
const accountOrigin = (account: string) =>
  process.env.NIDO_E2E_HOST
    ? `https:${accountUrl(process.env.NIDO_E2E_HOST, account, '')}`
    : `http:${accountUrl(`nido.localhost:${PORT}`, account, '')}`;
const RPC = 'https://soroban-testnet.stellar.org';
const DUMMY_SOURCE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const XLM_SAC = Asset.native().contractId(Networks.TESTNET);
const BUDGETS = 'CBZB3ZGEFD3VFXPNKVNUIDUHQXHR7HJFAI3XSPMSUXRAEXX2LHWZZUOH';
const RESERVE = 10_000_000n;
const ALL = 9_223_372_036_854_775_807n;
const T = perch.TESTNET;
const server = new rpc.Server(RPC);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const addr = (a: string) => Address.fromString(a).toScVal();

async function read(contract: string, fn: string, args: xdr.ScVal[]): Promise<unknown> {
  const tx = new TransactionBuilder(new Account(DUMMY_SOURCE, '0'), { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(contract).call(fn, ...args))
    .setTimeout(0)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${fn}: ${sim.error}`);
  return scValToNative(sim.result!.retval);
}
const balance = async (a: string) => BigInt(await read(XLM_SAC, 'balance', [addr(a)]) as bigint);
const allows = async (from: string, spender: string) => BigInt(await read(XLM_SAC, 'allowance', [addr(from), addr(spender)]) as bigint);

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
}

/** The fee account this browser has recorded for `account`. */
const recordedF = (page: Page, account: string) =>
  page.evaluate(([a, b]) => {
    const key = Object.keys(localStorage).find((k) => k.startsWith(`nido:testnet:fee-account:${b}:${a}:`));
    return key ? (JSON.parse(localStorage.getItem(key)!) as { feeAccount: string }).feeAccount : null;
  }, [account, BUDGETS] as const);

test.describe('@testnet fee account: taking back a replaced fee account after a recovery', () => {
  test.describe.configure({ timeout: 900_000 });

  test("F lets the account take back all it holds, and the move reclaims the replaced F's balance", async ({ page }) => {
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
    await page.locator('#pq-without').click();
    await expect(page.locator('#done-section')).toBeVisible({ timeout: 300_000 });

    // Setup: F allows the account all it holds.
    const old = await recordedF(page, account);
    expect(old).toMatch(/^G[A-Z2-7]{55}$/);
    expect(await allows(old!, account)).toBe(ALL);
    const held = await balance(old!);
    expect(held).toBeGreaterThan(RESERVE);

    // The stood-in recovery: F's key and record are gone here, and the move
    // is pending for the one entry the account had.
    await page.evaluate(([a, b]) => {
      for (const k of Object.keys(localStorage)) {
        if (k.startsWith(`nido:testnet:fee-account:${b}:${a}:`) || k.startsWith(`nido:testnet:fee-account-secret:${a}:`)) {
          localStorage.removeItem(k);
        }
      }
      localStorage.setItem(`nido:testnet:fee-account-move:${b}:${a}`, '1');
    }, [account, BUDGETS] as const);

    await page.goto(`${accountOrigin(account)}/fees/`);
    await page.locator('#fees-move').click();
    await expect(page.getByText(/Your fee account moved to this passkey, and [0-9.]+ XLM came back from the replaced one/)).toBeVisible({
      timeout: 300_000,
    });

    // The replaced F keeps its reserve alone, and the new F allows the account all it holds.
    expect(await balance(old!)).toBe(RESERVE);
    const next = await recordedF(page, account);
    expect(next).not.toBe(old);
    expect(await allows(next!, account)).toBe(ALL);
    const status = (await read(BUDGETS, 'status', [addr(account), xdr.ScVal.scvU32(0)])) as { closed: boolean };
    expect(status.closed).toBe(true);
    console.log(`RECLAIM account=${account} old=${old} held=${held} next=${next}`);
  });
});
