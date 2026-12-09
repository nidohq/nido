import { randomBytes } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import { Contract, Keypair, rpc, scValToNative, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { perch } from '@nidohq/passkey-sdk';

// Real-chain, quarantined with the testnet tier. The Security page's
// post-quantum backup key on a real Nido account (Nido's testnet factory,
// Perch account 0.6.0), with Chromium's virtual authenticator as a
// PRF-capable passkey. perch-mldsa-verifier is published in testnet's
// perch/verifiers, so the card offers the backup key with no setting: add it
// (the account document gains a self-admin rule naming the verifier from
// perch/verifiers, the seed sealed with the passkey's PRF secret), confirm
// its 24-word backup, have the account send 0 XLM to itself with the key
// alone signing under that rule and again with the passkey, see a tampered
// signature refused, and remove the key. Friendbot funds the setup payer and
// the page's own fee payer.

const PORT = Number(process.env.E2E_PORT || 4399);
const RPC = 'https://soroban-testnet.stellar.org';
const { TESTNET, setupPublicKey, signSetupBinding } = perch;

async function friendbot(kp: Keypair): Promise<void> {
  const resp = await fetch(`https://friendbot.stellar.org?addr=${kp.publicKey()}`);
  if (!resp.ok) throw new Error(`friendbot: ${resp.status}`);
}

/** Simulate, and with `payer` also sign and submit, `fn` on the factory. */
async function factoryCall(server: rpc.Server, payer: Keypair, fn: string, args: xdr.ScVal[], send: boolean): Promise<unknown> {
  const source = await server.getAccount(payer.publicKey());
  const tx = new TransactionBuilder(source, { fee: '10000000', networkPassphrase: TESTNET.network })
    .addOperation(new Contract(TESTNET.factory).call(fn, ...args))
    .setTimeout(120)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${fn}: ${sim.error}`);
  const value = scValToNative((sim as rpc.Api.SimulateTransactionSuccessResponse).result!.retval);
  if (!send) return value;
  const assembled = rpc.assembleTransaction(tx, sim).build();
  assembled.sign(payer);
  const sent = await server.sendTransaction(assembled);
  if (sent.status !== 'PENDING') throw new Error(`${fn}: ${sent.status}`);
  for (let i = 0; i < 40; i++) {
    const got = await server.getTransaction(sent.hash);
    if (got.status === 'SUCCESS') return value;
    if (got.status === 'FAILED') throw new Error(`${fn}: FAILED`);
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`${fn}: not confirmed`);
}

/** A passkey made on `page`'s origin: its credential id (base64url) and its
 *  65-byte public key (hex). */
async function makePasskey(page: Page): Promise<{ credentialId: string; publicKey: string }> {
  return page.evaluate(async () => {
    const cred = (await navigator.credentials.create({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rp: { name: 'Nido', id: window.location.hostname },
        user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'nido', displayName: 'Nido' },
        pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        extensions: { prf: {} } as AuthenticationExtensionsClientInputs,
      },
    })) as PublicKeyCredential;
    const spki = new Uint8Array((cred.response as AuthenticatorAttestationResponse).getPublicKey()!);
    const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    const b64u = btoa(String.fromCharCode(...new Uint8Array(cred.rawId))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return { credentialId: b64u, publicKey: hex(spki.slice(-65)) };
  });
}

test.describe('@testnet security page: post-quantum backup key', () => {
  test.describe.configure({ timeout: 300_000 });

  test('adds a backup key, signs an account call with it alone, and removes it', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'needs the CDP virtual authenticator');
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
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));

    // A Nido account: its address from a fresh setup key, its passkey made
    // on that address's own subdomain, then deployed by the factory.
    const server = new rpc.Server(RPC);
    const payer = Keypair.random();
    await friendbot(payer);
    const setup = new Uint8Array(randomBytes(32));
    const setupPk = xdr.ScVal.scvBytes(setupPublicKey(setup));
    const account = String(await factoryCall(server, payer, 'get_c_address', [setupPk], false));
    const origin = `http://${account.toLowerCase()}.nido.localhost:${PORT}`;
    await page.goto(`${origin}/__blank`);
    const passkey = await makePasskey(page);
    const key = Buffer.from(passkey.publicKey, 'hex');
    await factoryCall(
      server,
      payer,
      'create_account',
      [setupPk, xdr.ScVal.scvBytes(key), xdr.ScVal.scvBytes(signSetupBinding(setup, TESTNET.network, TESTNET.factory, key))],
      true,
    );
    await page.evaluate(
      ({ account, credentialId, publicKey }) => {
        localStorage.setItem(`passkey:${account}:credentialId`, credentialId);
        localStorage.setItem(`passkey:${account}:publicKey`, publicKey);
      },
      { account, ...passkey },
    );

    await page.goto(`${origin}/security/`);
    await expect(page.locator('#pq-body')).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('#pq-add')).toHaveText('Add a backup key');
    await expect(page.locator('#pq-test-note')).toBeHidden();
    await expect(page.locator('#pq-test-toggle-row')).toBeHidden();

    await page.locator('#pq-add').click();
    await expect(page.locator('#pq-phrase li')).toHaveCount(24, { timeout: 120_000 });
    await expect(page.locator('#pq-custody')).toHaveText('Encrypted with your passkey');
    await expect(page.locator('#pq-chip')).toHaveText('On');
    const verifierName = await page.locator('#pq-verifier').innerText();
    expect(verifierName).toMatch(/^perch-mldsa-verifier@\d+\.\d+\.\d+$/);

    // The account's own document names the verifier as perch/verifiers
    // publishes it, under a self-admin rule only the key satisfies.
    const { canonical } = await perch.readDocument({ account, rpcUrl: RPC, networkPassphrase: TESTNET.network });
    const doc = JSON.parse(canonical!) as {
      signers: { id: string; verifier?: string; 'verifier-name'?: string }[];
      rules: { name: string; scope: { type: string }; principals: { signers: string[] } }[];
    };
    const signer = doc.signers.find((s) => s.id === 'pq-backup');
    expect(signer?.['verifier-name']).toBe(verifierName);
    expect(doc.rules.find((r) => r.name === 'pq-backup')).toMatchObject({
      scope: { type: 'self-admin' },
      principals: { signers: ['pq-backup'] },
    });
    const words = await page.locator('#pq-phrase li').allTextContents();
    await page.locator('#pq-written').click();
    await expect(page.locator('#pq-phrase-box')).toBeHidden();
    for (const input of await page.locator('#pq-confirm-inputs input').all()) {
      await input.fill(words[Number(await input.getAttribute('data-position')) - 1]!);
    }
    await page.locator('#pq-confirm').click();
    await expect(page.locator('#pq-nag')).toBeHidden();

    await page.locator('#pq-sign').click();
    await expect(page.locator('#pq-cost-key-hash a')).toHaveAttribute('href', /\/tx\/[0-9a-f]{64}$/, { timeout: 120_000 });
    await expect(page.locator('#pq-cost-key-sig')).toHaveText('5,332 B');

    await page.locator('#pq-sign-passkey').click();
    await expect(page.locator('#pq-cost-passkey-hash a')).toBeVisible({ timeout: 120_000 });

    await page.locator('#pq-tamper').click();
    await expect(page.locator('#pq-tamper-result')).toContainText('Refused', { timeout: 120_000 });

    console.log(JSON.stringify({ account, verifier: signer?.verifier, verifierName, cost: await page.locator('#pq-cost').innerText() }));

    await page.locator('#pq-remove').click();
    await expect(page.locator('#pq-add')).toBeVisible({ timeout: 120_000 });
    await expect(page.locator('#pq-key')).toBeHidden();
    await expect(page.locator('#pq-error')).toBeHidden();
    expect(errors).toEqual([]);
  });
});
