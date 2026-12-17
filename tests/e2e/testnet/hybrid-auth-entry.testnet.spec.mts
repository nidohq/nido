import { test, expect } from '@playwright/test';
import {
  Account,
  Address,
  Contract,
  Keypair,
  TransactionBuilder,
  hash,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
  Operation,
} from '@stellar/stellar-sdk';
import { p256 } from '@noble/curves/nist.js';
import { buildApplyDocTx, perch, type PolicyDoc } from '@nidohq/passkey-sdk';
import {
  RPC,
  T,
  accountOrigin,
  adminSigners,
  authorizeAs,
  createNido,
  friendbot,
  hex,
  hybridSigners,
  server,
  submitEnforced,
  virtualAuthenticator,
} from '../../support/hybridTestnet.mts';

// Real-chain, quarantined with the testnet tier: a dApp's `signAuthEntry` for
// a hybrid Nido (nidohq/nido#421). The wallet signs the entry with one
// passkey prompt for the passkey and its derived ML-DSA key and returns the
// complete AuthPayload (`nido-auth-payload`); the dApp sets it as the entry's
// signature and submits. The passkey's signature alone is refused.
//
// A new account's passkey signs under `admin`, a rule scoped to the account
// itself, which authorizes only calls on the account; the wallet refuses a
// dApp entry that calls the account (nidohq/nido#331). So the test first
// applies a document that gives `admin` to a key this test holds and the
// passkey + ML-DSA key a rule scoped to the status-message contract, which
// the wallet then selects for that contract's entry.
//
// Builds and environment as hybrid-account.testnet.spec.mts.

const REGISTRY_ID = 'CDBL7MNO7UI5OAAIC67UIWKQ4P3S6RVQSFCQXUHUW6TOFCXSYRPNHY4S';
const STATUS_FALLBACK = 'CD5FK6CQ7QIZ5ONARG36Y53ERI5PIBGELSJUTD7OXYLK6EQAS4N3TFBV';
const DAPP = 'https://dapp.example';

/** The status-message contract, by its registry name. */
async function statusContract(): Promise<string> {
  const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), '0'), { fee: '100', networkPassphrase: T.network })
    .addOperation(new Contract(REGISTRY_ID).call('fetch_contract_id', nativeToScVal('status-message', { type: 'string' })))
    .setTimeout(0)
    .build();
  const sim = await server.simulateTransaction(tx);
  const found = rpc.Api.isSimulationError(sim) ? null : (scValToNative(sim.result!.retval) as string | null);
  return found ?? STATUS_FALLBACK;
}

const fromBase64Url = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

/** An AuthPayload `ScVal` keeping only the signers `keep` accepts. */
function withSigners(payload: xdr.ScVal, keep: (verifier: string) => boolean): xdr.ScVal {
  const entries = xdr.expectUnionVariant(payload, 'scvMap').map!;
  return xdr.ScVal.scvMap(
    entries.map((e) => {
      if (xdr.expectUnionVariant(e.key, 'scvSymbol').sym.toString() !== 'signers') return e;
      const signers = xdr.expectUnionVariant(e.val, 'scvMap').map!.filter((s) => {
        const [, verifier] = xdr.expectUnionVariant(s.key, 'scvVec').vec!;
        return keep(Address.fromScVal(verifier!).toString());
      });
      return new xdr.ScMapEntry({ key: e.key, val: xdr.ScVal.scvMap(signers) });
    }),
  );
}

const signerCount = (payload: xdr.ScVal) =>
  xdr.expectUnionVariant(
    xdr.expectUnionVariant(payload, 'scvMap').map!.find((e) => xdr.expectUnionVariant(e.key, 'scvSymbol').sym.toString() === 'signers')!.val,
    'scvMap',
  ).map!.length;

test.describe('@testnet signAuthEntry for a hybrid account (virtual authenticator)', () => {
  test.describe.configure({ timeout: 600_000 });

  test('one prompt signs the entry with both keys; it lands, and the passkey alone is refused', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const payer = Keypair.random();
    await friendbot(payer);
    const { cdp, id } = await virtualAuthenticator(page, true);

    const account = await createNido(page, payer);
    await expect(page.locator('#done-section')).toBeVisible({ timeout: 300_000 });
    const signers = await adminSigners(account);
    expect(signers.map((s) => (s.kind === 'external' ? s.verifier : s.address))).toEqual([T.webauthnVerifier, T.mldsaVerifier]);
    const passkeyKey = (signers[0] as { key: Uint8Array }).key;
    const { commitment, passkeyPart, pqPart } = await hybridSigners(page, cdp, id, account, passkeyKey);
    expect(hex(commitment)).toBe(hex((signers[1] as { key: Uint8Array }).key));

    // `admin` to a key this test holds; the passkey and its ML-DSA key get a
    // rule for the status-message contract. Approved by the current admin.
    const status = await statusContract();
    const owner = p256.utils.randomSecretKey();
    const { canonical } = await perch.readDocument({ account, rpcUrl: RPC, networkPassphrase: T.network });
    const doc = JSON.parse(canonical!) as { signers: Record<string, unknown>[]; rules: Record<string, unknown>[] };
    const passkeySigner = doc.signers.find((s) => s.verifier === T.webauthnVerifier)!;
    const admin = doc.rules.find((r) => r.name === 'admin')!;
    doc.signers.push({ ...passkeySigner, id: 'owner', key: hex(p256.getPublicKey(owner, false)) });
    doc.rules = [
      { ...admin, principals: { type: 'all', signers: ['owner'] } },
      { name: 'status', scope: { type: 'contract', address: status }, principals: admin.principals },
    ];
    const config = await perch.readConfiguration({ account, rpcUrl: RPC, networkPassphrase: T.network });
    const apply = await buildApplyDocTx(doc as unknown as PolicyDoc, { account, rpcUrl: RPC, networkPassphrase: T.network, expectedRevision: config.revision });
    await (await authorizeAs(account, payer, apply.operations[0]!, (g) => [passkeyPart(g), pqPart(g)])).submit();
    const after = await perch.readConfiguration({ account, rpcUrl: RPC, networkPassphrase: T.network });
    const statusRule = after.rules.find((r) => r.name === 'status')!;
    expect(statusRule.contract).toBe(status);
    expect(statusRule.signers.map((s) => (s.kind === 'external' ? s.verifier : s.address))).toEqual([T.webauthnVerifier, T.mldsaVerifier]);

    // The dApp's entry: udpate_message(message, author = the account).
    const source = await server.getAccount(payer.publicKey());
    const call = new Contract(status).call(
      'udpate_message',
      nativeToScVal(`hybrid auth entry ${Date.now()}`, { type: 'string' }),
      Address.fromString(account).toScVal(),
    );
    const simTx = new TransactionBuilder(source, { fee: '10000000', networkPassphrase: T.network })
      .addOperation(call)
      .setTimeout(0)
      .build();
    const sim = await server.simulateTransaction(simTx, undefined, undefined, false);
    if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
    const entry = sim.result!.auth[0]!;
    const creds = xdr.expectUnionVariant(entry.credentials, 'sorobanCredentialsAddress').address;
    const expiration = sim.latestLedger + 100;
    const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
      new xdr.HashIdPreimageSorobanAuthorization({
        networkId: hash(Buffer.from(T.network)),
        nonce: creds.nonce,
        signatureExpirationLedger: expiration,
        invocation: entry.rootInvocation,
      }),
    ).toXDR('base64');

    // The wallet signs it. No opener: it returns by redirect to the dApp.
    await page.route(`${DAPP}/**`, (r) => r.fulfill({ status: 200, contentType: 'text/plain', body: 'ok' }));
    const sign = new URL('/sign/', accountOrigin(account));
    sign.search = new URLSearchParams({
      kind: 'authEntry',
      authEntry: preimage,
      network: T.network,
      dapp: DAPP,
      return: `${DAPP}/cb`,
    }).toString();
    let prompts = 0;
    await page.exposeFunction('__countPrompt', () => void prompts++);
    await page.addInitScript(() => {
      const creds = navigator.credentials;
      const get = creds.get.bind(creds);
      creds.get = (options) => {
        (window as unknown as { __countPrompt(): void }).__countPrompt();
        return get(options);
      };
    });
    await page.goto(sign.toString());
    await expect(page.locator('#approve')).toBeEnabled({ timeout: 60_000 });
    await page.locator('#approve').click();
    await page.waitForURL(`${DAPP}/cb?**`, { timeout: 120_000 });
    expect(prompts).toBe(1);
    const returned = new URL(page.url()).searchParams;
    expect(returned.get('kind')).toBe('authEntry');
    const envelope = fromBase64Url(returned.get('nido_signed')!);
    expect(envelope).toMatchObject({ type: 'nido-auth-payload', v: 1 });
    const payload = xdr.ScVal.fromXDR(envelope.authPayload, 'base64');
    expect(signerCount(payload)).toBe(2);

    /** The dApp's transaction, with `signature` as the account's entry. */
    const withEntry = async (signature: xdr.ScVal) => {
      const signed = new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
          new xdr.SorobanAddressCredentials({
            address: creds.address,
            nonce: creds.nonce,
            signatureExpirationLedger: expiration,
            signature,
          }),
        ),
        rootInvocation: entry.rootInvocation,
      });
      const { func } = simTx.operations[0] as Operation.InvokeHostFunction;
      return new TransactionBuilder(await server.getAccount(payer.publicKey()), {
        fee: '10000000',
        networkPassphrase: T.network,
        sorobanData: sim.transactionData.build(),
      })
        .addOperation(Operation.invokeHostFunction({ func, auth: [signed] }))
        .setTimeout(0)
        .build();
    };

    // The passkey's signature alone is refused.
    const passkeyOnly = withSigners(payload, (v) => v === T.webauthnVerifier);
    expect(signerCount(passkeyOnly)).toBe(1);
    const refused = await server.simulateTransaction(await withEntry(passkeyOnly), undefined, 'enforce', false);
    expect(rpc.Api.isSimulationError(refused) ? refused.error : null).toMatch(/Error\(Auth, InvalidAction\)/);

    // Both land.
    const landed = await submitEnforced(await withEntry(payload), payer);
    const got = await server.getTransaction(landed);
    if (got.status !== 'SUCCESS') throw new Error(`auth entry transaction ${landed}: ${got.status}`);
    const tx = TransactionBuilder.fromXDR(got.envelopeXdr.toXDR('base64'), T.network) as ReturnType<TransactionBuilder['build']>;
    const auth = (tx.operations[0] as Operation.InvokeHostFunction).auth![0]!;
    expect(signerCount(xdr.expectUnionVariant(auth.credentials, 'sorobanCredentialsAddress').address.signature)).toBe(2);
    console.log(
      `hybrid account ${account}; status rule ${statusRule.id} on ${status}; auth entry tx ${landed}; envelope ${returned.get('nido_signed')!.length} chars`,
    );
    expect(errors).toEqual([]);
  });
});
