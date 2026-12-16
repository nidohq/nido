import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { p256 } from '@noble/curves/nist.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import {
  buildApplyDocTx,
  buildAuthHash,
  buildSyntheticAssertion,
  computeAuthDigest,
  getAuthEntry,
  injectAuthPayloadXdr,
  operationWithoutAuth,
  buildPolicyDoc,
  perch,
  webAuthnSigDataBytes,
  type PolicyDoc,
} from '@nidohq/passkey-sdk';
import { installPasskeyShim } from '../../support/passkeyShim.mts';

// Real-chain, quarantined with the testnet tier: a dApp's transaction signed
// through the wallet's /sign/?kind=tx page (walletSign.signTransactionXdr),
// against a fresh Nido on testnet, its own __check_auth, and Perch's rule
// evaluator. The dApp calls the status-message contract, so every context the
// account authorizes is on a contract other than the account.
//
// - With only the admin rule (scoped to the account itself), no rule can
//   authorize the call: the wallet refuses before the passkey prompt and
//   names the contract.
// - With a rule scoped to the status-message contract that the same passkey
//   signs, the wallet signs under that rule, one id per context, and the call
//   lands on chain.
//
// The relayer is this test: the build points it at a host the test routes,
// which submits the signed {func, auth} with a Friendbot-funded payer, as the
// Channels relayer would. Needs that build:
//   PUBLIC_STELLAR_NETWORK=testnet PUBLIC_RELAYER_URL=https://relayer.nido.test \
//   PUBLIC_RELAYER_SIM_SOURCE=GD6ROJBYLKQMOW3E7N4M2YBPUHMZD7PL65VRHRMO24BOVSBV5H3BQRSL \
//   npx astro build --root ./packages/frontend
// Without it the test is skipped.

const PORT = Number(process.env.E2E_PORT || 4399);
const DAPP = `http://dapp.localhost:${PORT}`;
const RPC_URL = 'https://soroban-testnet.stellar.org';
const FRIENDBOT_URL = 'https://friendbot.stellar.org';
const RELAYER_URL = 'https://relayer.nido.test';
const NETWORK = Networks.TESTNET;
const REGISTRY_ID = 'CDBL7MNO7UI5OAAIC67UIWKQ4P3S6RVQSFCQXUHUW6TOFCXSYRPNHY4S';
const STATUS_FALLBACK = 'CD5FK6CQ7QIZ5ONARG36Y53ERI5PIBGELSJUTD7OXYLK6EQAS4N3TFBV';
const DUMMY_SOURCE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
/** The build's relayer simulation source: a throwaway key's address, funded
 *  here when testnet doesn't hold it (testnet resets). */
const SIM_SOURCE = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9));
const server = new rpc.Server(RPC_URL);
/** The in-page authenticator's seed (installPasskeyShim's default). */
const SEED = new Uint8Array(32).fill(7);

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((at, p) => (out.set(p, at), at + p.length), 0);
  return out;
};
const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

/** The shim's passkey for `label`, as its vault derives it
 *  (tests/support/auth/vault.ts): credential id, private scalar, public key. */
function shimPasskey(label: string): { credentialId: Uint8Array; d: Uint8Array; publicKey: Uint8Array } {
  const credentialId = sha256(concat(SEED, new TextEncoder().encode(`nido-test-cred:${label}`)));
  let d = sha256(concat(SEED, credentialId));
  while (!p256.utils.isValidSecretKey(d)) d = sha256(d);
  return { credentialId, d, publicKey: p256.getPublicKey(d, false) };
}

/**
 * A fresh Nido whose admin passkey is the shim's `label` key, created as
 * tests/support/directDeploy.ts does: `payer` pays for the factory's
 * `create_account`, and the passkey is stored on the account's origin as
 * onboarding leaves it.
 */
async function createNido(page: Page, label: string, payer: Keypair): Promise<{ account: string; host: string }> {
  const T = perch.TESTNET;
  const { credentialId, publicKey } = shimPasskey(label);
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const key = Buffer.from(publicKey);
  const tx = new TransactionBuilder(await server.getAccount(payer.publicKey()), {
    fee: '1000000',
    networkPassphrase: NETWORK,
  })
    .addOperation(
      new Contract(T.factory).call(
        'create_account',
        xdr.ScVal.scvBytes(perch.setupPublicKey(secret)),
        xdr.ScVal.scvBytes(key),
        xdr.ScVal.scvBytes(perch.signSetupBinding(secret, NETWORK, T.factory, key)),
      ),
    )
    .setTimeout(120)
    .build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(payer);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === 'ERROR') throw new Error(`create_account rejected: ${sent.errorResult?.toXDR('base64')}`);
  const done = await server.pollTransaction(sent.hash, { attempts: 60 });
  if (done.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Error(`create_account ${done.status}`);
  const account = scValToNative(done.returnValue!) as string;

  const host = `${account.toLowerCase()}.nido.localhost:${PORT}`;
  await page.goto(`http://${host}/account/`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(
    ([acc, cid, pk]) => {
      localStorage.setItem(`passkey:${acc}:credentialId`, cid);
      localStorage.setItem(`passkey:${acc}:publicKey`, pk);
      const list: string[] = JSON.parse(localStorage.getItem('nido:testnet:accounts') || '[]');
      if (!list.includes(acc)) localStorage.setItem('nido:testnet:accounts', JSON.stringify([...list, acc]));
    },
    [account, b64u(credentialId), hex(publicKey)] as const,
  );
  return { account, host };
}

/** Whether the served build sends its relayer calls to the routed host. */
function buildRoutesRelayer(): boolean {
  const dir = join(process.cwd(), 'packages/frontend/dist/_astro');
  try {
    return readdirSync(dir).some((f) => f.endsWith('.js') && readFileSync(join(dir, f), 'utf8').includes(RELAYER_URL));
  } catch {
    return false;
  }
}

async function friendbot(address: string): Promise<void> {
  const res = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(address)}`);
  if (!res.ok) throw new Error(`friendbot ${res.status}: ${await res.text()}`);
}

async function ensureFunded(address: string): Promise<void> {
  try {
    await server.getAccount(address);
  } catch {
    await friendbot(address);
  }
}

async function view(contract: string, method: string, ...args: xdr.ScVal[]): Promise<unknown> {
  const tx = new TransactionBuilder(new Account(DUMMY_SOURCE, '0'), { fee: '100', networkPassphrase: NETWORK })
    .addOperation(new Contract(contract).call(method, ...args))
    .setTimeout(0)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${method}: ${sim.error}`);
  return scValToNative(sim.result!.retval);
}

/** The status-message contract, by the registry's name for it. */
async function statusContract(): Promise<string> {
  try {
    const id = (await view(REGISTRY_ID, 'fetch_contract_id', nativeToScVal('status-message', { type: 'string' }))) as
      | string
      | null;
    if (id) return id;
  } catch {
    /* the fallback below */
  }
  return STATUS_FALLBACK;
}

/** Prepare, sign with `payer` and send `tx`, waiting for it to land. */
async function submit(tx: ReturnType<TransactionBuilder['build']>, payer: Keypair): Promise<string> {
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(payer);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === 'ERROR') throw new Error(`send rejected: ${sent.errorResult?.toXDR('base64')}`);
  const done = await server.pollTransaction(sent.hash, { attempts: 60 });
  if (done.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Error(`${done.status}: ${sent.hash}`);
  return sent.hash;
}

/** Stand in for the Channels relayer: submit what the wallet hands it. */
async function routeRelayer(page: Page, payer: Keypair): Promise<void> {
  const landed = new Map<string, string>();
  await page.route(`${RELAYER_URL}/relay`, async (route) => {
    const { params } = JSON.parse(route.request().postData() ?? '{}') as {
      params: { func?: string; auth?: string[]; getTransaction?: { transactionId: string } };
    };
    const reply = (data: unknown) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) });
    if (params.getTransaction) {
      const hash = landed.get(params.getTransaction.transactionId) ?? null;
      return reply({ success: true, data: { transactionId: params.getTransaction.transactionId, hash, status: 'confirmed' } });
    }
    try {
      const tx = new TransactionBuilder(await server.getAccount(payer.publicKey()), {
        fee: '10000000',
        networkPassphrase: NETWORK,
      })
        .addOperation(
          Operation.invokeHostFunction({
            func: xdr.HostFunction.fromXDR(params.func!, 'base64'),
            auth: params.auth!.map((a) => xdr.SorobanAuthorizationEntry.fromXDR(a, 'base64')),
          }),
        )
        .setTimeout(120)
        .build();
      const hash = await submit(tx, payer);
      landed.set(hash, hash);
      return reply({ success: true, data: { transactionId: hash, hash, status: 'confirmed' } });
    } catch (e) {
      return reply({ success: false, error: (e as Error).message, data: { code: 'TEST_RELAYER' } });
    }
  });
}

/**
 * Apply `doc` to `account` from Node, signed by the shim passkey `label` under
 * the account's admin rule (the key the wallet's own apply would use).
 */
async function applyDoc(account: string, label: string, doc: PolicyDoc, revision: bigint, payer: Keypair) {
  const { operations } = await buildApplyDocTx(doc, {
    account,
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK,
    expectedRevision: revision,
  });
  const source = await server.getAccount(payer.publicKey());
  const simTx = new TransactionBuilder(source, { fee: '10000000', networkPassphrase: NETWORK })
    .addOperation(operationWithoutAuth(operations[0]!))
    .setTimeout(120)
    .build();
  const sim = await server.simulateTransaction(simTx, undefined, undefined, false);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`apply_doc simulation: ${sim.error}`);
  const payload = buildAuthHash(getAuthEntry(sim), NETWORK, sim.latestLedger, 120);
  const config = await perch.readConfiguration({ account, rpcUrl: RPC_URL, networkPassphrase: NETWORK });
  const admin = config.rules.find((r) => r.name === 'admin' && r.contract === account && !r.recovery)!;
  const scheme = await perch.authDigestScheme({ account, rpcUrl: RPC_URL, networkPassphrase: NETWORK });
  const digest = new Uint8Array(computeAuthDigest(account, payload, [admin.id], scheme));
  const assertion = await buildSyntheticAssertion(shimPasskey(label).d, digest);
  const signer = admin.signers[0]!;
  const authPayload = perch.buildAuthPayload({ account, revision: config.revision, ruleIds: [admin.id] }, [
    {
      signer,
      signature: webAuthnSigDataBytes({
        authenticatorData: assertion.authenticatorData,
        clientDataJson: assertion.clientDataJSON,
        signature: assertion.signature,
      }),
    },
  ]);
  const signed = injectAuthPayloadXdr(rpc.assembleTransaction(simTx, sim).build(), authPayload, sim.latestLedger, 120);
  await submit(signed, payer);
}

/** An unsigned `udpate_message(message, author = account)` the dApp hands /sign/. */
async function updateMessageTx(status: string, account: string, message: string, payer: Keypair): Promise<string> {
  return new TransactionBuilder(await server.getAccount(payer.publicKey()), { fee: '10000000', networkPassphrase: NETWORK })
    .addOperation(
      new Contract(status).call(
        'udpate_message',
        nativeToScVal(message, { type: 'string' }),
        Address.fromString(account).toScVal(),
      ),
    )
    .setTimeout(0)
    .build()
    .toXDR();
}

function signUrl(host: string, txXdr: string): string {
  const q = new URLSearchParams({ kind: 'tx', xdr: txXdr, network: NETWORK, dapp: DAPP, return: `${DAPP}/cb` });
  return `http://${host}/sign/?${q}`;
}

/** Approve on /sign/ and report how it ended: the dApp's return, or the error shown. */
async function approve(page: Page): Promise<{ submitted: string } | { error: string }> {
  await expect(page.locator('#approve')).toBeEnabled({ timeout: 60_000 });
  await page.locator('#approve').click();
  return Promise.race([
    page.waitForURL('**/cb?nido_submitted=**', { timeout: 180_000 }).then(() => ({
      submitted: new URL(page.url()).searchParams.get('nido_submitted') ?? '',
    })),
    page
      .locator('#error-box')
      .filter({ hasText: /\S/ })
      .waitFor({ state: 'visible', timeout: 180_000 })
      .then(async () => ({ error: (await page.locator('#error-box').innerText()).trim() })),
  ]);
}

test.describe('@testnet dApp transaction signing on a third-party contract', () => {
  test.describe.configure({ timeout: 480_000 });
  test.skip(!buildRoutesRelayer(), `needs a testnet build with PUBLIC_RELAYER_URL=${RELAYER_URL} (see the header)`);

  test('signs under the rule scoped to the called contract, and refuses without one', async ({ page, context }) => {
    await installPasskeyShim(context);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const payer = Keypair.random();
    await Promise.all([friendbot(payer.publicKey()), ensureFunded(SIM_SOURCE.publicKey())]);
    await routeRelayer(page, payer);

    const label = `dapp-sign-${Date.now()}`;
    const { account, host } = await createNido(page, label, payer);
    const status = await statusContract();

    // 1. The admin rule alone covers only the account itself: refused, naming
    //    the contract, and nothing reaches the relayer.
    await page.goto(signUrl(host, await updateMessageTx(status, account, `refused ${Date.now()}`, payer)));
    const refused = await approve(page);
    expect(refused).toEqual({ error: expect.stringContaining(status) });
    expect((refused as { error: string }).error).toMatch(/no rule/i);

    // 2. A rule scoped to the status-message contract, signed by the same
    //    passkey as the admin rule.
    const config = await perch.readConfiguration({ account, rpcUrl: RPC_URL, networkPassphrase: NETWORK });
    const passkey = config.rules.find((r) => r.name === 'admin' && r.contract === account)!.signers[0]!;
    if (passkey.kind !== 'external') throw new Error('the admin rule has no passkey');
    const withStatus = buildPolicyDoc({
      network: NETWORK,
      signers: [{ id: 'admin', kind: 'passkey', verifier: passkey.verifier, publicKey: passkey.key }],
      permissions: [
        { name: 'admin', on: 'self-admin', by: ['admin'] },
        { name: 'status', on: { contract: status }, by: ['admin'] },
      ],
    });
    await applyDoc(account, label, withStatus, config.revision, payer);

    const message = `hi from e2e ${Date.now()}`;
    await page.goto(signUrl(host, await updateMessageTx(status, account, message, payer)));
    const signed = await approve(page);
    expect(signed).toEqual({ submitted: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(await view(status, 'get_message', Address.fromString(account).toScVal())).toBe(message);

    expect(errors.filter((e) => /Buffer|is not defined|Unexpected token/.test(e))).toEqual([]);
  });
});
