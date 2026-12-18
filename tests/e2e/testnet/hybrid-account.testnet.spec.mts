import { createPrivateKey, hkdfSync, randomBytes } from 'node:crypto';
import { test, expect, type CDPSession, type Page } from '@playwright/test';
import { passFundStep } from '../../support/fundStep.mts';
import { Address, Contract, Keypair, nativeToScVal, rpc, TransactionBuilder, xdr, type FeeBumpTransaction, type Operation } from '@stellar/stellar-sdk';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { p256 } from '@noble/curves/nist.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  accountUrl,
  buildAuthHash,
  computeAuthDigest,
  getAuthEntry,
  injectAuthPayloadXdr,
  operationWithoutAuth,
  perch,
} from '@nidohq/passkey-sdk';

// Real-chain, quarantined with the testnet tier. A new Nido on testnet through
// the real /new-account/ flow, with Chromium's virtual authenticator as the
// passkey (nidohq/nido#409):
//
// - with PRF: the account comes out hybrid, its admin rule all[passkey,
//   ML-DSA] under perch-mldsa-verifier from perch/verifiers, and the key the
//   chain holds is the one HKDF derives from the passkey's PRF output. A
//   passkey-only, an ML-DSA-only and a tampered signature are each refused
//   (enforce simulation); a transfer signed in the wallet goes through the
//   relayer and lands, with both signatures in its authorization. A
//   post-quantum approval that closes, before deploy or during it, offers
//   "Try again" and "Continue without it".
// - with PRF, "Continue without it" after a closed prompt makes a
//   passkey-only account.
// - without PRF: the wallet offers a phone, and "continue without it" makes
//   today's passkey-only account.
//
// Needs a testnet build with the relayer, as the preview deploy has:
//   PUBLIC_STELLAR_NETWORK=testnet PUBLIC_RELAYER_URL=https://nido.fly.dev \
//   PUBLIC_RELAYER_SIM_SOURCE=GCYVFKNTVZA5AY3KJWPW4NU4247UDDFFOCT4C3WCOKUDQQABIZRZ46I3 \
//   npx astro build --root ./packages/frontend
// Friendbot funds the throwaway payer; the relayer's treasury funds the
// account as setup always does. NIDO_E2E_HOST=<n>.test.nido.fyi runs it
// against a PR's deployed preview (over https) instead of the local build.

const PORT = Number(process.env.E2E_PORT || 4399);
/** The account's origin, as the wallet itself names it: `<c>.nido.localhost`
 *  locally, `<c>--<n>.test.nido.fyi` on a preview. */
const accountOrigin = (account: string) =>
  process.env.NIDO_E2E_HOST
    ? `https:${accountUrl(process.env.NIDO_E2E_HOST, account, '')}`
    : `http:${accountUrl(`nido.localhost:${PORT}`, account, '')}`;
const RPC = 'https://soroban-testnet.stellar.org';
const HORIZON = 'https://horizon-testnet.stellar.org';
const T = perch.TESTNET;
const server = new rpc.Server(RPC);
const NATIVE_SAC = (await import('@stellar/stellar-sdk')).Asset.native().contractId(T.network);
const PRF_SALT = new TextEncoder().encode('nido/mldsa/main/prf/v1');
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

async function friendbot(kp: Keypair): Promise<void> {
  const resp = await fetch(`https://friendbot.stellar.org?addr=${kp.publicKey()}`);
  if (!resp.ok) throw new Error(`friendbot: ${resp.status}`);
}

/** The address Nido's factory gives `setupPk`. */
async function addressFor(setupPk: xdr.ScVal, payer: Keypair): Promise<string> {
  const source = await server.getAccount(payer.publicKey());
  const tx = new TransactionBuilder(source, { fee: '100', networkPassphrase: T.network })
    .addOperation(new Contract(T.factory).call('get_c_address', setupPk))
    .setTimeout(0)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  return Address.fromScVal(sim.result!.retval).toString();
}

async function virtualAuthenticator(page: Page, prf: boolean): Promise<{ cdp: CDPSession; id: string }> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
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
  return { cdp, id: authenticatorId };
}

/** Run the new-account page for a fresh setup key, up to its "Continue"
 *  (`beforeContinue` runs just before that tap). */
async function createNido(page: Page, payer: Keypair, beforeContinue?: () => Promise<void>): Promise<string> {
  const setup = new Uint8Array(randomBytes(32));
  const account = await addressFor(xdr.ScVal.scvBytes(perch.setupPublicKey(setup)), payer);
  await page.goto(`${accountOrigin(account)}/new-account/#salt=${hex(setup)}`);
  await page.locator('#register-btn').click();
  await expect(page.locator('#recovery-enroll-section')).toBeVisible({ timeout: 30_000 });
  await beforeContinue?.();
  await page.locator('#enroll-continue').click();
  return account;
}

/** The next passkey prompt closes, as the browser reports it when the user
 *  dismisses it: `get()` rejects with NotAllowedError, once. */
async function closeNextPrompt(page: Page): Promise<void> {
  await page.evaluate(() => {
    const creds = navigator.credentials;
    const get = creds.get.bind(creds);
    creds.get = (options) => {
      creds.get = get;
      return Promise.reject(new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError'));
    };
  });
}

async function adminSigners(account: string): Promise<perch.SignerKey[]> {
  const config = await perch.readConfiguration({ account, rpcUrl: RPC, networkPassphrase: T.network });
  return config.rules.find((r) => r.name === 'admin' && !r.recovery)!.signers;
}

/** `execute(native XLM, transfer, [account, to, amount])`, signed by
 *  `parts` under the admin rule and simulated in enforce mode: the
 *  simulation's error, or `null` when the account accepts it. */
async function enforce(
  account: string,
  payer: Keypair,
  to: string,
  sign: (digest: Uint8Array) => { signer: perch.SignerKey; signature: Uint8Array }[],
): Promise<string | null> {
  const op = new Contract(account).call(
    'execute',
    Address.fromString(NATIVE_SAC).toScVal(),
    xdr.ScVal.scvSymbol('transfer'),
    xdr.ScVal.scvVec([
      Address.fromString(account).toScVal(),
      Address.fromString(to).toScVal(),
      nativeToScVal(1_000_000n, { type: 'i128' }),
    ]),
  );
  const source = await server.getAccount(payer.publicKey());
  const simTx = new TransactionBuilder(source, { fee: '10000000', networkPassphrase: T.network })
    .addOperation(operationWithoutAuth(op))
    .setTimeout(0)
    .build();
  const sim = await server.simulateTransaction(simTx, undefined, undefined, false);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  const payload = buildAuthHash(getAuthEntry(sim), T.network, sim.latestLedger, 120);
  const config = await perch.readConfiguration({ account, rpcUrl: RPC, networkPassphrase: T.network });
  const ruleId = config.rules.find((r) => r.name === 'admin' && !r.recovery)!.id;
  const scheme = await perch.authDigestScheme({ account, rpcUrl: RPC, networkPassphrase: T.network });
  const digest = new Uint8Array(computeAuthDigest(account, payload, [ruleId], scheme));
  const authPayload = perch.buildAuthPayload({ account, revision: config.revision, ruleIds: [ruleId] }, sign(digest));
  const signed = injectAuthPayloadXdr(rpc.assembleTransaction(simTx, sim).build(), authPayload, sim.latestLedger, 120);
  const enforced = await server.simulateTransaction(signed, undefined, 'enforce', false);
  return rpc.Api.isSimulationError(enforced) ? enforced.error : null;
}

const scMapBytes = (entries: [string, Uint8Array][]) =>
  new Uint8Array(
    xdr.ScVal.scvMap(
      entries.map(([k, v]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: xdr.ScVal.scvBytes(Buffer.from(v)) })),
    ).toXDR(),
  );

test.beforeEach(async ({ page }) => passFundStep(page));

test.describe('@testnet hybrid post-quantum account (virtual authenticator)', () => {
  test.describe.configure({ timeout: 600_000 });

  test('a PRF passkey makes an all[pk, pq] account whose call lands through the relayer', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const relayed: string[] = [];
    page.on('response', async (r) => {
      if (!r.url().endsWith('/relay')) return;
      const body = await r.json().catch(() => null);
      const h = body?.data?.hash ?? body?.data?.result?.hash;
      if (typeof h === 'string' && h) relayed.push(h);
    });
    const payer = Keypair.random();
    const dest = Keypair.random();
    await Promise.all([friendbot(payer), friendbot(dest)]);
    const { cdp, id } = await virtualAuthenticator(page, true);

    // 1. The first read's prompt closes: only "Try again".
    const account = await createNido(page, payer, () => closeNextPrompt(page));
    await expect(page.locator('#pq-section')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('#pq-title')).toHaveText('Add post-quantum protection');
    await expect(page.locator('#pq-primary')).toHaveText('Try again');
    await expect(page.locator('#pq-without')).toHaveText('Continue without it');
    await page.locator('#pq-primary').click();

    // 2. The prompt approving the first document closes: both again.
    await expect(page.locator('#deploy-section')).toBeVisible({ timeout: 60_000 });
    await closeNextPrompt(page);
    await expect(page.locator('#pq-retry')).toBeVisible({ timeout: 180_000 });
    await expect(page.locator('#pq-retry button')).toHaveCount(2);
    await expect(page.locator('#pq-retry-btn')).toHaveText('Try again');
    await expect(page.locator('#pq-retry-without')).toHaveText('Continue without it');
    await expect(page.locator('#done-section')).toBeHidden();
    await page.locator('#pq-retry-btn').click();

    await expect(page.locator('#check-pq')).toBeVisible({ timeout: 120_000 });
    await expect(page.locator('#done-section')).toBeVisible({ timeout: 240_000 });
    await expect(page.locator('#check-pq')).toHaveClass(/is-done/);
    const doneAt = Date.now();

    // On chain: the admin rule is the passkey AND the ML-DSA key, under the
    // verifier perch/verifiers publishes.
    const signers = await adminSigners(account);
    expect(signers.map((s) => (s.kind === 'external' ? s.verifier : s.address))).toEqual([T.webauthnVerifier, T.mldsaVerifier]);
    const commitment = (signers[1] as { key: Uint8Array }).key;

    // The derived key: HKDF-SHA256 of this passkey's PRF output, info
    // "nido/mldsa/main/v1", then ML-DSA-65 keygen; the chain holds its hash.
    const prfHex = await page.evaluate(async ({ salt, account }) => {
      const id = localStorage.getItem(`passkey:${account}:credentialId`)!;
      const raw = Uint8Array.from(atob(id.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
      const cred = (await navigator.credentials.get({
        publicKey: {
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          allowCredentials: [{ id: raw, type: 'public-key' }],
          userVerification: 'required',
          extensions: { prf: { eval: { first: new Uint8Array(salt) } } } as AuthenticationExtensionsClientInputs,
        },
      })) as PublicKeyCredential;
      const first = (cred.getClientExtensionResults() as { prf?: { results?: { first?: ArrayBuffer } } }).prf?.results?.first;
      return Array.from(new Uint8Array(first!), (b) => b.toString(16).padStart(2, '0')).join('');
    }, { salt: Array.from(PRF_SALT), account });
    const seed = new Uint8Array(hkdfSync('sha256', Buffer.from(prfHex, 'hex'), new Uint8Array(0), 'nido/mldsa/main/v1', 32));
    const pq = ml_dsa65.keygen(seed);
    expect(hex(sha256(pq.publicKey))).toBe(hex(commitment));

    // The passkey's own key, from the virtual authenticator.
    const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId: id });
    const jwk = createPrivateKey({ key: Buffer.from(credentials[0]!.privateKey, 'base64'), format: 'der', type: 'pkcs8' }).export({ format: 'jwk' });
    const d = Buffer.from(jwk.d!, 'base64url');
    const passkeyKey = (signers[0] as { key: Uint8Array }).key;
    const passkeyPart = (digest: Uint8Array) => {
      const challenge = Buffer.from(digest).toString('base64url');
      const clientData = new TextEncoder().encode(`{"type":"webauthn.get","challenge":"${challenge}","origin":"https://nido.fyi","crossOrigin":false}`);
      const authData = new Uint8Array(37);
      authData[32] = 0x1d;
      const msg = new Uint8Array([...authData, ...sha256(clientData)]);
      const sig = p256.sign(sha256(msg), d, { prehash: false, lowS: true });
      return {
        signer: { kind: 'external' as const, verifier: T.webauthnVerifier, key: passkeyKey },
        signature: scMapBytes([['authenticator_data', authData], ['client_data', clientData], ['signature', sig]]),
      };
    };
    const pqPart = (digest: Uint8Array, tamper = false) => {
      const sig = ml_dsa65.sign(digest, pq.secretKey, { context: new TextEncoder().encode('nido-mldsa-v1') });
      if (tamper) sig[100] ^= 1;
      return {
        signer: { kind: 'external' as const, verifier: T.mldsaVerifier!, key: commitment },
        signature: scMapBytes([['public_key', pq.publicKey], ['signature', sig]]),
      };
    };

    // Each half alone, and a tampered ML-DSA signature, are refused; both pass.
    expect(await enforce(account, payer, dest.publicKey(), (g) => [passkeyPart(g)])).toMatch(/Error\(Auth, InvalidAction\)/);
    expect(await enforce(account, payer, dest.publicKey(), (g) => [pqPart(g)])).toMatch(/Error\(Auth, InvalidAction\)/);
    expect(await enforce(account, payer, dest.publicKey(), (g) => [passkeyPart(g), pqPart(g, true)])).toMatch(/Error\(Auth, InvalidAction\)/);
    expect(await enforce(account, payer, dest.publicKey(), (g) => [passkeyPart(g), pqPart(g)])).toBeNull();

    // A transfer signed in the wallet (one passkey prompt for both
    // signatures), through the relayer. Calls on one account a few seconds
    // apart can meet the relayer's per-contract channel share.
    await page.waitForTimeout(Math.max(0, 35_000 - (Date.now() - doneAt)));
    const before = relayed.length;
    await page.goto(`${accountOrigin(account)}/transfer/`);
    await expect(page.locator('#asset-balance')).toContainText('Balance', { timeout: 60_000 });
    await page.locator('#to-input').fill(dest.publicKey());
    await expect(page.locator('#to-resolve')).toContainText('✓', { timeout: 30_000 });
    await page.locator('#amount-input').fill('1');
    await page.locator('#review-btn').click();
    await expect(page.locator('#confirm-btn')).toBeVisible({ timeout: 60_000 });
    await page.locator('#confirm-btn').click();
    await page.waitForURL(/\/sign\//, { timeout: 30_000 });
    await page.locator('#approve').click();
    await page.waitForURL(/\/account\//, { timeout: 180_000 });

    const hash = relayed.slice(before).at(-1)!;
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    const got = await server.getTransaction(hash);
    expect(got.status).toBe('SUCCESS');
    const tx = await (await fetch(`${HORIZON}/transactions/${hash}`)).json();
    expect(tx.successful).toBe(true);
    // Fee-bumped by the relayer, not paid by the account or this test.
    expect(tx.fee_account).not.toBe(payer.publicKey());
    // The account's authorization carries both signers.
    const landed = TransactionBuilder.fromXDR(tx.envelope_xdr, T.network) as FeeBumpTransaction;
    const op = landed.innerTransaction.operations[0] as Operation.InvokeHostFunction;
    const creds = op.auth![0]!.credentials;
    if (creds.type !== 'sorobanCredentialsAddress' && creds.type !== 'sorobanCredentialsAddressV2') throw new Error(creds.type);
    const payload = (creds.type === 'sorobanCredentialsAddress' ? creds.address : creds.addressV2).signature;
    if (payload.type !== 'scvMap') throw new Error(payload.type);
    const signersVal = payload.map!.find((e) => e.key.type === 'scvSymbol' && e.key.sym.toString() === 'signers')!.val;
    expect(signersVal.type === 'scvMap' ? signersVal.map!.length : 0).toBe(2);
    expect(Buffer.from(tx.envelope_xdr, 'base64').length).toBeGreaterThan(6_000);
    console.log(`hybrid account ${account}; wallet transfer ${hash}; fee charged ${tx.fee_charged} stroops; envelope ${Buffer.from(tx.envelope_xdr, 'base64').length} B`);
    expect(errors).toEqual([]);
  });

  test('a passkey without PRF is offered a phone, then makes a passkey-only account', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const payer = Keypair.random();
    await friendbot(payer);
    await virtualAuthenticator(page, false);

    const account = await createNido(page, payer);
    await expect(page.locator('#pq-section')).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('#pq-title')).toHaveText('Add post-quantum protection with your phone?');
    await expect(page.locator('#pq-primary')).toBeVisible();
    await page.locator('#pq-without').click();
    await expect(page.locator('#done-section')).toBeVisible({ timeout: 240_000 });
    await expect(page.locator('#check-pq')).toBeHidden();

    const signers = await adminSigners(account);
    expect(signers.map((s) => (s.kind === 'external' ? s.verifier : s.address))).toEqual([T.webauthnVerifier]);
    expect(await page.evaluate((a) => localStorage.getItem(`nido:testnet:pq-main:${a}`), account)).toBeNull();
    console.log(`passkey-only account ${account}`);
    expect(errors).toEqual([]);
  });

  test('with PRF, "Continue without it" after a closed prompt makes a passkey-only account', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const payer = Keypair.random();
    await friendbot(payer);
    await virtualAuthenticator(page, true);

    const account = await createNido(page, payer, () => closeNextPrompt(page));
    await expect(page.locator('#pq-section')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('#pq-primary')).toHaveText('Try again');
    await page.locator('#pq-without').click();
    await expect(page.locator('#done-section')).toBeVisible({ timeout: 240_000 });
    await expect(page.locator('#check-pq')).toBeHidden();

    const signers = await adminSigners(account);
    expect(signers.map((s) => (s.kind === 'external' ? s.verifier : s.address))).toEqual([T.webauthnVerifier]);
    expect(await page.evaluate((a) => localStorage.getItem(`nido:testnet:pq-main:${a}`), account)).toBeNull();
    console.log(`passkey-only account (continued without the key) ${account}`);
    expect(errors).toEqual([]);
  });
});
