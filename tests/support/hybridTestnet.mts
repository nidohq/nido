// Shared by the hybrid-account testnet specs: a new Nido through the real
// /new-account/ flow with Chromium's virtual authenticator as the passkey,
// and Node-side signers for its passkey and its derived ML-DSA key.
import { createPrivateKey, hkdfSync, randomBytes } from 'node:crypto';
import { expect, type CDPSession, type Page } from '@playwright/test';
import { Address, Contract, Keypair, rpc, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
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

export const PORT = Number(process.env.E2E_PORT || 4399);
/** The account's origin, as the wallet itself names it: `<c>.nido.localhost`
 *  locally, `<c>--<n>.test.nido.fyi` on a preview. */
export const accountOrigin = (account: string) =>
  process.env.NIDO_E2E_HOST
    ? `https:${accountUrl(process.env.NIDO_E2E_HOST, account, '')}`
    : `http:${accountUrl(`nido.localhost:${PORT}`, account, '')}`;
export const RPC = 'https://soroban-testnet.stellar.org';
export const HORIZON = 'https://horizon-testnet.stellar.org';
export const T = perch.TESTNET;
export const server = new rpc.Server(RPC);
const PRF_SALT = new TextEncoder().encode('nido/mldsa/main/prf/v1');
export const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

export type Part = { signer: perch.SignerKey; signature: Uint8Array };

export async function friendbot(kp: Keypair): Promise<void> {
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

export async function virtualAuthenticator(page: Page, prf: boolean): Promise<{ cdp: CDPSession; id: string }> {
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
export async function createNido(page: Page, payer: Keypair, beforeContinue?: () => Promise<void>): Promise<string> {
  const setup = new Uint8Array(randomBytes(32));
  const account = await addressFor(xdr.ScVal.scvBytes(perch.setupPublicKey(setup)), payer);
  await page.goto(`${accountOrigin(account)}/new-account/#salt=${hex(setup)}`);
  await page.locator('#register-btn').click();
  await expect(page.locator('#recovery-enroll-section')).toBeVisible({ timeout: 30_000 });
  await beforeContinue?.();
  await page.locator('#enroll-continue').click();
  return account;
}

export async function adminSigners(account: string): Promise<perch.SignerKey[]> {
  const config = await perch.readConfiguration({ account, rpcUrl: RPC, networkPassphrase: T.network });
  return config.rules.find((r) => r.name === 'admin' && !r.recovery)!.signers;
}

export const scMapBytes = (entries: [string, Uint8Array][]) =>
  new Uint8Array(
    xdr.ScVal.scvMap(
      entries.map(([k, v]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: xdr.ScVal.scvBytes(Buffer.from(v)) })),
    ).toXDR(),
  );

/** A WebAuthn verifier signature by the P-256 secret `d` over `digest`, as
 *  an authenticator would make it. */
export function webAuthnPart(d: Uint8Array, publicKey: Uint8Array, digest: Uint8Array): Part {
  const challenge = Buffer.from(digest).toString('base64url');
  const clientData = new TextEncoder().encode(`{"type":"webauthn.get","challenge":"${challenge}","origin":"https://nido.fyi","crossOrigin":false}`);
  const authData = new Uint8Array(37);
  authData[32] = 0x1d;
  const msg = new Uint8Array([...authData, ...sha256(clientData)]);
  const sig = p256.sign(sha256(msg), d, { prehash: false, lowS: true });
  return {
    signer: { kind: 'external', verifier: T.webauthnVerifier, key: publicKey },
    signature: scMapBytes([['authenticator_data', authData], ['client_data', clientData], ['signature', sig]]),
  };
}

/** Node-side signers for a hybrid account's passkey (the virtual
 *  authenticator's key) and its derived ML-DSA key (HKDF-SHA256 of the
 *  passkey's PRF output, info "nido/mldsa/main/v1", then ML-DSA-65 keygen),
 *  with the commitment that key hashes to. */
export async function hybridSigners(
  page: Page,
  cdp: CDPSession,
  authenticatorId: string,
  account: string,
  passkeyKey: Uint8Array,
): Promise<{ commitment: Uint8Array; passkeyPart: (digest: Uint8Array) => Part; pqPart: (digest: Uint8Array, tamper?: boolean) => Part }> {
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
  const commitment = sha256(pq.publicKey);

  const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
  const jwk = createPrivateKey({ key: Buffer.from(credentials[0]!.privateKey, 'base64'), format: 'der', type: 'pkcs8' }).export({ format: 'jwk' });
  const d = Buffer.from(jwk.d!, 'base64url');
  return {
    commitment,
    passkeyPart: (digest) => webAuthnPart(d, passkeyKey, digest),
    pqPart: (digest, tamper = false) => {
      const sig = ml_dsa65.sign(digest, pq.secretKey, { context: new TextEncoder().encode('nido-mldsa-v1') });
      if (tamper) sig[100] ^= 1;
      return {
        signer: { kind: 'external', verifier: T.mldsaVerifier!, key: commitment },
        signature: scMapBytes([['public_key', pq.publicKey], ['signature', sig]]),
      };
    },
  };
}

/** `op` (a call needing `account`'s authorization, with the account's auth
 *  entry first), signed by `sign` under the rule named `ruleName`, from
 *  `payer`. `enforce` simulates it in enforce mode and returns the error, or
 *  `null` when the account accepts it; `submit` also sends it and waits. */
export async function authorizeAs(
  account: string,
  payer: Keypair,
  op: xdr.Operation,
  sign: (digest: Uint8Array) => Part[],
  ruleName = 'admin',
): Promise<{ enforce(): Promise<string | null>; submit(): Promise<string> }> {
  const source = await server.getAccount(payer.publicKey());
  const simTx = new TransactionBuilder(source, { fee: '10000000', networkPassphrase: T.network })
    .addOperation(operationWithoutAuth(op))
    .setTimeout(0)
    .build();
  const sim = await server.simulateTransaction(simTx, undefined, undefined, false);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  const payload = buildAuthHash(getAuthEntry(sim), T.network, sim.latestLedger, 120);
  const config = await perch.readConfiguration({ account, rpcUrl: RPC, networkPassphrase: T.network });
  const ruleId = config.rules.find((r) => r.name === ruleName && !r.recovery)!.id;
  const scheme = await perch.authDigestScheme({ account, rpcUrl: RPC, networkPassphrase: T.network });
  const digest = new Uint8Array(computeAuthDigest(account, payload, [ruleId], scheme));
  const authPayload = perch.buildAuthPayload({ account, revision: config.revision, ruleIds: [ruleId] }, sign(digest));
  const signed = injectAuthPayloadXdr(rpc.assembleTransaction(simTx, sim).build(), authPayload, sim.latestLedger, 120);
  return {
    async enforce() {
      const enforced = await server.simulateTransaction(signed, undefined, 'enforce', false);
      return rpc.Api.isSimulationError(enforced) ? enforced.error : null;
    },
    async submit() {
      return submitEnforced(signed, payer);
    },
  };
}

/** Re-simulate `signed` in enforce mode for its real footprint, refit its
 *  fee, sign it as `payer` and send it; resolve with its hash once it lands. */
export async function submitEnforced(signed: ReturnType<TransactionBuilder['build']>, payer: Keypair): Promise<string> {
  const enforced = await server.simulateTransaction(signed, undefined, 'enforce', false);
  if (rpc.Api.isSimulationError(enforced)) throw new Error(enforced.error);
  // Keep the signed auth; take the enforce run's footprint and resource fee.
  const sorobanData = (enforced as rpc.Api.SimulateTransactionSuccessResponse).transactionData.build();
  const final = TransactionBuilder.cloneFrom(signed, {
    fee: (10_000_000n + sorobanData.resourceFee).toString(),
    sorobanData,
    networkPassphrase: T.network,
  }).build();
  final.sign(payer);
  const sent = await server.sendTransaction(final);
  if (sent.status !== 'PENDING') throw new Error(`send: ${sent.status} ${JSON.stringify(sent.errorResult ?? '')}`);
  const got = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (got.status !== 'SUCCESS') throw new Error(`transaction ${sent.hash}: ${got.status}`);
  return sent.hash;
}
