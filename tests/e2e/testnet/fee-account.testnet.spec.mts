import { randomBytes } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import { passFundStep } from '../../support/fundStep.mts';
import { Account, Address, Contract, Keypair, Networks, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { accountUrl, perch } from '@nidohq/passkey-sdk';

// Real-chain, quarantined with the testnet tier. A new Nido on a testnet
// build with the fee account on (#432): from creation on, its fee account F
// pays for everything the account submits, so the page never calls the
// relayer. The account is created through the real /new-account/ flow with
// Chromium's virtual authenticator as the passkey (with PRF), then sends XLM
// and applies a policy document (a session key). Every request the pages make
// is recorded, and none may go to the relayer host.
//
// Needs a testnet build with the flag, and the relayer configured as testnet
// builds have it (accounts that never turned the fee account on still use
// it), for example:
//   PUBLIC_STELLAR_NETWORK=testnet PUBLIC_FEE_ACCOUNT=true \
//   PUBLIC_RELAYER_URL=https://nido.fly.dev \
//   PUBLIC_RELAYER_SIM_SOURCE=GCYVFKNTVZA5AY3KJWPW4NU4247UDDFFOCT4C3WCOKUDQQABIZRZ46I3 \
//   npx astro build --root ./packages/frontend
// NIDO_E2E_HOST=<n>.test.nido.fyi runs it against a PR's deployed preview.
//
// Not covered: claiming a name, whose entry button the account page does not
// show for now (tests/e2e/ui/account-ui.spec.ts).

const PORT = Number(process.env.E2E_PORT || 4399);
const accountOrigin = (account: string) =>
  process.env.NIDO_E2E_HOST
    ? `https:${accountUrl(process.env.NIDO_E2E_HOST, account, '')}`
    : `http:${accountUrl(`nido.localhost:${PORT}`, account, '')}`;
const RELAYER_HOST = new URL(process.env.NIDO_RELAYER_URL || 'https://nido.fly.dev').host;
const RPC = 'https://soroban-testnet.stellar.org';
const HORIZON = 'https://horizon-testnet.stellar.org';
// The testnet fee-budget instance the build pins (lib/feeAccount/config.ts).
const FEE_BUDGETS = 'CBZB3ZGEFD3VFXPNKVNUIDUHQXHR7HJFAI3XSPMSUXRAEXX2LHWZZUOH';
const DUMMY_SOURCE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const DUMMY_SESSION_KEY = 'GAMPJROHOAW662FINQ4XQOY2ULX5IEGYXCI4SMZYE75EHQBR6PSTJG3M';
// The registry that names the status-message contract a dApp calls, and that
// contract's address if the registry has none.
const REGISTRY = 'CDBL7MNO7UI5OAAIC67UIWKQ4P3S6RVQSFCQXUHUW6TOFCXSYRPNHY4S';
const STATUS_FALLBACK = 'CD5FK6CQ7QIZ5ONARG36Y53ERI5PIBGELSJUTD7OXYLK6EQAS4N3TFBV';
// The dApp /sign/ returns to; the test answers its requests itself.
const DAPP = 'https://dapp.example';
const T = perch.TESTNET;
const server = new rpc.Server(RPC);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

async function friendbot(kp: Keypair): Promise<void> {
  const resp = await fetch(`https://friendbot.stellar.org?addr=${kp.publicKey()}`);
  if (!resp.ok) throw new Error(`friendbot: ${resp.status}`);
}

/** A read-only contract call's native return value. */
async function read(contract: string, fn: string, args: xdr.ScVal[]): Promise<unknown> {
  const tx = new TransactionBuilder(new Account(DUMMY_SOURCE, '0'), { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(contract).call(fn, ...args))
    .setTimeout(0)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${fn}: ${sim.error}`);
  return scValToNative(sim.result!.retval);
}

/** The address Nido's factory gives `setupPk`. */
async function addressFor(setupPk: xdr.ScVal): Promise<string> {
  return Address.fromString(String(await read(T.factory, 'get_c_address', [setupPk]))).toString();
}

/** XLM a G account holds, from Horizon. */
async function xlmOf(account: string): Promise<number> {
  const resp = await fetch(`${HORIZON}/accounts/${account}`);
  if (!resp.ok) return 0;
  const body = (await resp.json()) as { balances: { asset_type: string; balance: string }[] };
  return Number(body.balances.find((b) => b.asset_type === 'native')?.balance ?? 0);
}

/** The status-message contract, by its registry name. */
async function statusMessageContract(): Promise<string> {
  try {
    const id = await read(REGISTRY, 'fetch_contract_id', [nativeToScVal('status-message', { type: 'string' })]);
    if (typeof id === 'string' && id) return id;
  } catch {
    /* the fallback below */
  }
  return STATUS_FALLBACK;
}

/** A confirmed transaction's source and fee payer, from Horizon. */
async function payerOf(hash: string): Promise<{ source: string; feeAccount: string; successful: boolean }> {
  const resp = await fetch(`${HORIZON}/transactions/${hash}`);
  if (!resp.ok) throw new Error(`horizon transaction ${hash}: ${resp.status}`);
  const body = (await resp.json()) as { source_account: string; fee_account: string; successful: boolean };
  return { source: body.source_account, feeAccount: body.fee_account, successful: body.successful };
}

/** The fee-account record this browser keeps for `account`'s passkey. */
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

async function virtualAuthenticator(page: Page, prf = true): Promise<void> {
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
      hasPrf: prf,
    },
  });
}

test.beforeEach(async ({ page }) => passFundStep(page));

test.describe('@testnet fee account: a new Nido never calls the relayer', () => {
  test.describe.configure({ timeout: 900_000 });

  test('creation, a send and a policy document are all paid by the fee account', async ({ page }) => {
    const toRelayer: string[] = [];
    page.on('request', (r) => {
      if (new URL(r.url()).host === RELAYER_HOST) toRelayer.push(`${r.method()} ${r.url()}`);
    });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const dest = Keypair.random();
    await friendbot(dest);
    await virtualAuthenticator(page);

    // 1. Create the Nido. With the flag, F is created by Friendbot and pays
    //    for create_account, the first document and the starting balance.
    const setup = new Uint8Array(randomBytes(32));
    const account = await addressFor(xdr.ScVal.scvBytes(perch.setupPublicKey(setup)));
    const origin = accountOrigin(account);
    await page.goto(`${origin}/new-account/#salt=${hex(setup)}`);
    await page.locator('#register-btn').click();
    await expect(page.locator('#recovery-enroll-section')).toBeVisible({ timeout: 60_000 });
    await page.locator('#enroll-continue').click();
    await expect(page.locator('#done-section')).toBeVisible({ timeout: 300_000 });

    // The account's fee account is enrolled: the record names F and its
    // entry, and that entry is live on chain for F.
    const record = await feeRecord(page, account);
    expect(record?.feeAccount).toMatch(/^G[A-Z2-7]{55}$/);
    expect(record?.index).not.toBeNull();
    const entry = (await read(FEE_BUDGETS, 'status', [
      Address.fromString(account).toScVal(),
      nativeToScVal(record!.index, { type: 'u32' }),
    ])) as { closed: boolean; config: { fee: string } };
    expect(entry.closed).toBe(false);
    expect(entry.config.fee).toBe(record!.feeAccount);

    // 2. Send 1 XLM to a G account.
    const before = await xlmOf(dest.publicKey());
    await page.goto(`${origin}/transfer/`, { waitUntil: 'domcontentloaded' });
    await page.locator('#to-input').fill(dest.publicKey());
    await expect(page.locator('#asset-select')).toBeEnabled({ timeout: 60_000 });
    await page.locator('#amount-input').fill('1');
    await page.locator('#review-btn').click();
    await expect(page.locator('#confirm-btn')).toBeVisible({ timeout: 60_000 });
    await page.locator('#confirm-btn').click();
    // /sign/ owns the passkey ceremony and the submit, then returns to the
    // account page with the transaction's hash.
    await page.waitForURL('**/sign/?req=**', { timeout: 60_000 });
    await expect(page.locator('#approve')).toBeEnabled({ timeout: 60_000 });
    await page.locator('#approve').click();
    await page.waitForURL(/\/account\/\?txhash=[0-9a-f]{64}$/i, { timeout: 180_000 });
    await expect.poll(() => xlmOf(dest.publicKey()), { timeout: 60_000 }).toBeGreaterThanOrEqual(before + 1);

    // 3. Apply a policy document: add a session key scoped to one contract.
    //    A new Nido is post-quantum, so its policy page takes no further admin
    //    key; a session rule is the document change it offers.
    const docBefore = await read(account, 'applied_doc_hash', []);
    await page.goto(`${origin}/account/policy/`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#pol-doc-section')).toBeVisible({ timeout: 60_000 });
    await page.locator('#pol-tab-session').click();
    await page.locator('input[name="doc-signer"]').fill(DUMMY_SESSION_KEY);
    await page.locator('input[name="doc-contract"]').fill(T.factory);
    await page.locator('#pol-doc-submit').click();
    await expect(page.locator('#nido-toast-msg').filter({ hasText: 'Policy document applied.' })).toBeVisible({ timeout: 180_000 });
    expect(Buffer.from((await read(account, 'applied_doc_hash', [])) as Uint8Array).toString('hex')).not.toBe(
      Buffer.from(docBefore as Uint8Array).toString('hex'),
    );

    expect(toRelayer).toEqual([]);
    expect(errors.filter((e) => /is not defined|Unexpected token/.test(e))).toEqual([]);
  });

  // A dApp's transaction calls another contract with the account's
  // authorization. /sign/ signs under the rule holding the passkey, which on a
  // new Nido is its admin rule, scoped to the account itself (#331), so the
  // final simulation refuses the signature with Error(Auth, InvalidAction)
  // whoever pays. This case runs once new accounts' admin rule covers any
  // contract.
  test.fixme("a dApp's transaction signed on /sign/ is paid by the fee account", async ({ page }) => {
    const toRelayer: string[] = [];
    page.on('request', (r) => {
      if (new URL(r.url()).host === RELAYER_HOST) toRelayer.push(`${r.method()} ${r.url()}`);
    });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route(`${DAPP}/**`, (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<p>dApp</p>' }));
    // A passkey without PRF: a passkey-only Nido whose fee account's key
    // this browser keeps.
    await virtualAuthenticator(page, false);

    const setup = new Uint8Array(randomBytes(32));
    const account = await addressFor(xdr.ScVal.scvBytes(perch.setupPublicKey(setup)));
    const origin = accountOrigin(account);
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

    // The dApp builds a status message the account authors, for its own
    // funded source; Nido submits it from F and returns the hash.
    const dapp = Keypair.random();
    await friendbot(dapp);
    const statusId = await statusMessageContract();
    const tx = new TransactionBuilder(await server.getAccount(dapp.publicKey()), {
      fee: '10000000',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        new Contract(statusId).call(
          'udpate_message',
          nativeToScVal(`fee account e2e ${Date.now()}`, { type: 'string' }),
          Address.fromString(account).toScVal(),
        ),
      )
      .setTimeout(0)
      .build();
    const dappBefore = await xlmOf(dapp.publicKey());
    await page.goto(
      `${origin}/sign/?kind=tx&xdr=${encodeURIComponent(tx.toXDR())}` +
        `&network=${encodeURIComponent(Networks.TESTNET)}` +
        `&dapp=${encodeURIComponent(DAPP)}&return=${encodeURIComponent(`${DAPP}/cb`)}`,
      { waitUntil: 'domcontentloaded' },
    );
    await expect(page.locator('#approve')).toBeEnabled({ timeout: 60_000 });
    await page.locator('#approve').click();
    await page.waitForURL(`${DAPP}/cb?nido_submitted=**`, { timeout: 180_000 });
    const hash = new URL(page.url()).searchParams.get('nido_submitted');
    expect(hash).toMatch(/^[0-9a-f]{64}$/i);
    const paid = await payerOf(hash!);
    expect(paid.successful).toBe(true);
    expect(paid.source).toBe(record!.feeAccount);
    expect(paid.feeAccount).toBe(record!.feeAccount);
    // The dApp's own source paid nothing.
    expect(await xlmOf(dapp.publicKey())).toBe(dappBefore);

    expect(toRelayer).toEqual([]);
    expect(errors.filter((e) => /is not defined|Unexpected token/.test(e))).toEqual([]);
  });
});
