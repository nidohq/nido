import {
  rpc,
  TransactionBuilder,
  Keypair,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk';
import {
  loadCredential,
  buildApplyDocTx,
  buildAuthHash,
  computeAuthDigest,
  getAuthEntry,
  injectAuthPayloadXdr,
  overLimitsMessage,
  injectPasskeySignature,
  operationWithoutAuth,
  parseAssertionResponse,
  perch,
  webAuthnSigDataBytes,
  hex2buf,
  buf2hex,
  type PasskeySignature,
  type PolicyDoc,
  nidoKey,
} from '@nidohq/passkey-sdk';
import { resolveSignerRule } from './policyChainFetch.js';
import { NO_DEVICE_PASSKEY } from './devicePasskey.js';
import { mainKeyCosigner, otherDeviceHint } from './pqKey/cosign';
import { prfEvalExtension, prfResult } from './pqKey/prf';
import {
  relayerEnabled,
  signatureExpirationOffset,
} from './relayerClient';
import { RELAYER_SIM_SOURCE, RPC_URL, NETWORK_PASSPHRASE } from './network';
import { relayerSubmitAndConfirm, classicSubmitAndPoll } from './signing/submit';

// Friendbot has no mainnet equivalent (testnet-only faucet) -- not migrated
// to network.ts. The signing paths here reach getSubmitter() below in classic
// (non-relayer) mode, which mainnet account creation doesn't use yet (see
// docs/TODO_meridian.md), and on a relayer build only through the `classic`
// option: the post-quantum test transfers, which exist on testnet PR previews
// only (pqKey/chain.ts).
const FRIENDBOT_URL = 'https://friendbot.stellar.org';

// The expiration offset (relayer-mode auth-entry validity window) is computed by
// `signatureExpirationOffset()` in ./relayerClient so every relayer-submitting
// signing path (here + walletSign) shares ONE source of
// truth, passed identically to buildAuthHash and the injector.

/** One stored submitter keypair, so we don't proliferate ephemeral
 *  submitter accounts. */
const submitterKey = () => nidoKey('name-keypair');

/**
 * Get or mint an ephemeral G-address keypair used as the tx submitter
 * (fee payer + source). The contract being invoked (the smart account) is
 * unrelated — Soroban tx envelopes always need a regular Stellar source
 * account. We use the existing Nido submitter storage key so we share the
 * submitter with the account-page's existing flow.
 *
 * The submitter has no privileges on the smart account; it only pays
 * fees. Auth is via the passkey on the auth entry, not the source.
 */
export async function getSubmitter(): Promise<Keypair> {
  const stored = localStorage.getItem(submitterKey());
  if (stored) return Keypair.fromSecret(stored);
  const kp = Keypair.random();
  const resp = await fetch(`${FRIENDBOT_URL}?addr=${kp.publicKey()}`);
  if (!resp.ok) throw new Error(`Friendbot funding failed: ${resp.statusText}`);
  localStorage.setItem(submitterKey(), kp.secret());
  return kp;
}

const NOT_REGISTERED =
  'This passkey is not registered on any authorization rule of the account. ' +
  'If you just recovered, wait for the completion transaction to confirm and retry; ' +
  "otherwise this browser's stored passkey may not match the account on-chain.";

type Progress = (p: { phase: "build" | "sign" | "submit" | "confirm"; detail?: string }) => void;

/** An account invocation simulated and assembled, waiting for its
 *  `AuthPayload`: the Soroban signature payload a signer's digest is built
 *  from, and what `submitPrepared` needs afterwards. */
interface PreparedInvocation {
  assembledTx: Transaction;
  signaturePayload: Uint8Array;
  lastLedger: number;
  expirationOffset: number;
  /** Resource fee the simulation asked for, in stroops. */
  fee: bigint;
  submitter: Keypair | null;
  server: rpc.Server;
  /** Submit through the relayer (else from `submitter`). */
  viaRelayer: boolean;
}

/** Simulate `operation` against the account (recording mode, which learns
 *  the account's auth entry) and assemble it. */
async function prepareInvocation(
  operation: xdr.Operation,
  opts: { classic?: boolean } = {},
): Promise<PreparedInvocation> {
  const server = new rpc.Server(RPC_URL);
  const viaRelayer = relayerEnabled() && !opts.classic;

  // 1. Pick the simulation source account. This is the tx source/fee-payer,
  //    NOT the smart account itself.
  //
  //    Relayer mode: no ephemeral G is created or funded — recording-mode
  //    simulation just needs SOME existing on-chain source account, so we use
  //    the relayer's (public) fund address. It never signs and never pays here.
  //    Classic mode, or `opts.classic` on a relayer build: friendbot-funded
  //    ephemeral G.
  const submitter = viaRelayer ? null : await getSubmitter();
  if (viaRelayer && !RELAYER_SIM_SOURCE) {
    throw new Error('Relayer misconfigured: PUBLIC_RELAYER_URL is set but PUBLIC_RELAYER_SIM_SOURCE is not.');
  }
  const sourceAccount = submitter
    ? await server.getAccount(submitter.publicKey())
    : await server.getAccount(RELAYER_SIM_SOURCE);

  // 2. Build & simulate the un-signed tx.
  //
  // CRUCIAL: strip any existing auth entries off the operation before
  // simulating. The operation carries the unsigned auth-entry templates that
  // the contract bindings' AssembledTransaction.simulate left on the built tx
  // (Void signature). Handed back to simulateTransaction in recording mode,
  // the simulator runs __check_auth(payload, Void, contexts) against the smart
  // account, which can't deserialize Void as AuthPayload and traps, so the
  // simulation fails before the WebAuthn prompt. Clone the XDR op so we don't
  // mutate the caller's operation.
  const opClone = operationWithoutAuth(operation);
  const simTx = new TransactionBuilder(sourceAccount, {
    fee: '10000000',
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(opClone)
    .setTimeout(0)
    .build();

  // Classic address credentials, as before stellar-sdk 17 (whose default is
  // CAP-71's address-bound v2); the signer handles either.
  const sim = await server.simulateTransaction(simTx, undefined, undefined, false);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`Simulation failed: ${(sim as rpc.Api.SimulateTransactionErrorResponse).error}`);
  }
  const successSim = sim as rpc.Api.SimulateTransactionSuccessResponse;

  // 3. The account's auth entry and its Soroban signature payload, at the
  //    expiration the injected payload will carry.
  const authEntry = getAuthEntry(successSim);
  const lastLedger = successSim.latestLedger;
  const expirationOffset = signatureExpirationOffset();
  const signaturePayload = buildAuthHash(authEntry, NETWORK_PASSPHRASE, lastLedger, expirationOffset);

  // 4. Assemble so auth entries are baked into the tx XDR before signing.
  const assembledTx = rpc.assembleTransaction(simTx, successSim).build();
  return {
    assembledTx,
    signaturePayload,
    lastLedger,
    expirationOffset,
    fee: BigInt(successSim.minResourceFee ?? '0'),
    submitter,
    server,
    viaRelayer,
  };
}

/** Ask a passkey ceremony for the WebAuthn PRF output of `salt` too, and
 *  hand it (or `null` where the authenticator gives none) to `use` before
 *  anything is submitted. `use` may throw to stop the operation there. */
export interface PrfRequest {
  salt: Uint8Array;
  use(output: Uint8Array | null): void | Promise<void>;
}

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(out).set(bytes);
  return out;
}

/** The PRF salts one ceremony evaluates, and where each output goes. A
 *  hybrid rule's derived key needs its derivation salt (`derivationSalt`);
 *  a caller's `request` (a post-quantum key's sealed copy) rides along as the
 *  second salt, since one ceremony evaluates up to two. Without a derived
 *  key, `request` is the first. */
function ceremonyPrf(
  derivationSalt: Uint8Array | undefined,
  request: PrfRequest | undefined,
): { salts?: { first: Uint8Array; second?: Uint8Array }; derived(o: CeremonyPrfOutput): Uint8Array | null; requested(o: CeremonyPrfOutput): Uint8Array | null } {
  if (derivationSalt) {
    return {
      salts: { first: derivationSalt, ...(request ? { second: request.salt } : {}) },
      derived: (o) => o.first,
      requested: (o) => o.second,
    };
  }
  return {
    ...(request ? { salts: { first: request.salt } } : {}),
    derived: () => null,
    requested: (o) => o.first,
  };
}

interface CeremonyPrfOutput {
  first: Uint8Array | null;
  second: Uint8Array | null;
}

/** One passkey ceremony over `challenge` by the stored credential, with
 *  `userVerification: "required"`: its assertion, and the PRF outputs for
 *  `prf`'s salts when asked for and the authenticator gives usable ones
 *  (`pqKey/prf.ts`); `null` otherwise. `hints` (WebAuthn Level 3) lets the
 *  browser offer a phone over QR first. */
async function passkeyCeremony(
  challenge: Uint8Array,
  credentialId: unknown,
  prf?: { first: Uint8Array; second?: Uint8Array },
  hints?: string[],
): Promise<{ signature: PasskeySignature; prf: CeremonyPrfOutput }> {
  const assertion = (await navigator.credentials.get({
    publicKey: {
      challenge: arrayBuffer(challenge),
      rpId: window.location.hostname,
      allowCredentials: [{ id: credentialId as Uint8Array<ArrayBuffer>, type: 'public-key' }],
      userVerification: 'required',
      timeout: 60000,
      ...(prf ? { extensions: prfEvalExtension(prf.first, prf.second) } : {}),
      ...(hints ? { hints } : {}),
    } as PublicKeyCredentialRequestOptions,
  })) as PublicKeyCredential | null;
  if (!assertion) throw new Error('Passkey signing was cancelled.');
  const response = assertion.response as AuthenticatorAssertionResponse;
  return {
    signature: parseAssertionResponse({
      authenticatorData: response.authenticatorData,
      clientDataJSON: response.clientDataJSON,
      signature: response.signature,
    }),
    prf: prf ? prfResult(assertion.getClientExtensionResults()) : { first: null, second: null },
  };
}

/** The PRF output for `salt` from one passkey ceremony over a random
 *  challenge that signs nothing. `null` where the authenticator gives none. */
export async function passkeyPrfSecret(account: string, salt: Uint8Array): Promise<Uint8Array | null> {
  const cred = loadCredential(account);
  if (!cred) throw new Error(NO_DEVICE_PASSKEY);
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  return (await passkeyCeremony(challenge, cred.credentialId, { first: salt })).prf.first;
}

/** Submit a prepared invocation whose `AuthPayload` is injected, and wait
 *  for it to land. */
async function submitPrepared(
  p: PreparedInvocation,
  onProgress?: Progress,
): Promise<rpc.Api.SendTransactionResponse> {
  onProgress?.({ phase: "submit" });
  if (p.viaRelayer) {
    // The Channels plugin re-simulates server-side in enforce mode, builds
    // the footprint itself, and a channel account becomes the tx source with
    // the fund account fee-bumping — the enforce re-sim + fee refit + G
    // signature + RPC submission below are all its job now. We ship only the
    // host function and the passkey-signed auth entry.
    onProgress?.({ phase: "confirm" });
    const { hash } = await relayerSubmitAndConfirm(p.assembledTx);
    // Only `hash` is real (the transfer page links it to the explorer) —
    // latestLedger/latestLedgerCloseTime are placeholder zeros and the tx is
    // already confirmed ('PENDING' kept for shape compatibility).
    return { status: 'PENDING', hash, latestLedger: 0, latestLedgerCloseTime: 0 };
  }

  // Re-simulate + fee refit + sign + submit + poll (classic path).
  // See classicSubmitAndPoll for full commentary on why enforce re-sim
  // is required and why cloneFrom is used instead of assembleTransaction.
  if (!p.submitter) throw new Error('unreachable: classic path without submitter');
  onProgress?.({ phase: "confirm" });
  return classicSubmitAndPoll(p.assembledTx, p.submitter, p.server);
}

/**
 * Build, simulate, sign with the user's primary passkey via in-page WebAuthn,
 * and submit the given operation against the user's smart account.
 *
 * Requirements:
 *  - The page origin matches the account's subdomain so WebAuthn's `rpId`
 *    matches the registered credential.
 *  - Classic mode only: the persisted ephemeral G-address submitter exists or
 *    can be minted via friendbot (handled internally). In relayer mode
 *    (PUBLIC_RELAYER_URL set) this function creates no ephemeral keypair — the
 *    relayer submits and the response is synthesized from its confirmation.
 *    (`signAndSubmitWithKey`'s `classic` option is the one relayer-build path
 *    that does mint it.)
 *
 * Returns the send-transaction response. Throws if no passkey is found or
 * if WebAuthn is denied.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function signAndSubmit(args: {
  account: string;
  // Operation from passkey-sdk's TxBuild has a different nominal type than
  // stellar-sdk's Operation in this package context; use 'any' to bridge them.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  operation: any;
  /** Optional: skip the on-chain probe by passing a verifier address you've
   *  already fetched. Otherwise it is the selected rule's. */
  verifierAddress?: string;
  /** Optional progress callback fired at each phase of the signing flow. */
  onProgress?: Progress;
  /** Sign through the account's rule with this name (a guardian's `guardian`
   *  rule, scoped to the recovery controller) instead of the rule holding
   *  this passkey that is scoped to the account itself. */
  ruleName?: string;
  /** Also ask the signing ceremony for a PRF secret. */
  prf?: PrfRequest;
}): Promise<rpc.Api.SendTransactionResponse & { authHashHex: string }> {
  const cred = loadCredential(args.account);
  if (!cred) throw new Error(NO_DEVICE_PASSKEY);

  // Select the rule this device's passkey signs under, and the verifier its
  // signer names, from the account's configuration() (one read, by name and
  // key, never an id scan). A recovered account's new passkey sits on a rule
  // the completion created, so the rule is looked up, not assumed.
  const resolved = await resolveSignerRule(args.account, cred.publicKey, args.ruleName);
  if (!resolved) throw new Error(NOT_REGISTERED);
  const verifierAddress = args.verifierAddress ?? resolved.verifier;
  // A hybrid rule also needs the passkey's derived ML-DSA key (pqKey/cosign.ts).
  const cosigner = await mainKeyCosigner(args.account, resolved.signers, cred.publicKey);

  args.onProgress?.({ phase: "build" });
  const prepared = await prepareInvocation(args.operation);

  //    auth_digest = sha256(bound || context_rule_ids.to_xdr()), where
  //    bound = sha256(AUTH_ADDR_DOMAIN || account_id || signature_payload)
  //    binds the account's own address (the account's addr_oz_v1 scheme).
  //
  //    The same `contextRuleIds` array passed here MUST be the one passed
  //    to `injectPasskeySignature` so the AuthPayload's `context_rule_ids`
  //    and the digest the contract recomputes both refer to the same rule.
  const contextRuleIds = [resolved.ruleId];
  // Sign in the account's own digest dialect: a redeployed account binds its
  // address (`addr_oz_v1`); one minted before the redeploy does not
  // (`oz_rule_ids`). Reading it keeps both signable.
  const scheme = await perch.authDigestScheme({
    account: args.account,
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK_PASSPHRASE,
  });
  const challengeBytes = computeAuthDigest(args.account, prepared.signaturePayload, contextRuleIds, scheme);
  const authHashHex = buf2hex(challengeBytes);

  args.onProgress?.({ phase: "sign" });
  const prfPlan = ceremonyPrf(cosigner?.derivation.prfSalt, args.prf);
  const { signature: parsed, prf } = await passkeyCeremony(
    challengeBytes,
    cred.credentialId,
    prfPlan.salts,
    otherDeviceHint(args.account),
  );
  await args.prf?.use(prfPlan.requested(prf));
  // stellar-sdk 17 transactions are immutable: submit the signed copy.
  const assembledTx = cosigner
    ? injectAuthPayloadXdr(
        prepared.assembledTx,
        perch.buildAuthPayload({ account: args.account, revision: resolved.revision, ruleIds: contextRuleIds }, [
          {
            signer: { kind: 'external', verifier: verifierAddress, key: hex2buf(cred.publicKey) },
            signature: webAuthnSigDataBytes(parsed),
          },
          cosigner.sign(args.account, prfPlan.derived(prf), new Uint8Array(challengeBytes)),
        ]),
        prepared.lastLedger,
        prepared.expirationOffset,
      )
    : injectPasskeySignature(
        prepared.assembledTx,
        parsed,
        verifierAddress,
        hex2buf(cred.publicKey),
        prepared.lastLedger,
        prepared.expirationOffset,
        contextRuleIds,
      );

  const sent = await submitPrepared({ ...prepared, assembledTx }, args.onProgress);
  return { ...sent, authHashHex };
}

/**
 * Apply `doc` to `account` with this browser's passkey, through perch-js's
 * apply lifecycle (`perch.applyDocument`, stellar-registry/perch#108): one
 * consistent read of the account, the frozen-account and document-limit
 * checks, the signing rule selected by name at that revision, a revision
 * check right before the passkey prompt, and one `apply_doc` whose
 * `expected_revision` is `baseRevision`.
 *
 * `baseRevision` is the revision the document was composed from (what
 * `document()` returned with the base). The apply then lands only if nothing
 * changed the account since: otherwise it fails with `perch.StaleRevision`
 * before or after signing, and nothing is applied.
 */
export async function applyDocWithPasskey(args: {
  account: string;
  doc: PolicyDoc;
  baseRevision: bigint;
  approvalValidUntil?: number;
  onProgress?: Progress;
  /** Also ask the signing ceremony for a PRF output (alongside a hybrid
   *  rule's own, as the ceremony's second salt). */
  prf?: PrfRequest;
}): Promise<{ hash: string; revision: bigint }> {
  const cred = loadCredential(args.account);
  if (!cred) throw new Error(NO_DEVICE_PASSKEY);
  // Over the compiler the account pins, which an account minted by an
  // earlier Perch release keeps.
  const reader = await perch.openAccountReader({
    account: args.account,
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK_PASSPHRASE,
  });
  const signer = await resolveSignerRule(args.account, cred.publicKey);
  if (!signer) throw new Error(NOT_REGISTERED);
  // A hybrid admin rule also needs the passkey's derived ML-DSA key.
  const cosigner = await mainKeyCosigner(args.account, signer.signers, cred.publicKey);

  let hash = '';
  const transport: perch.ApplyDocTransport = {
    async prepareApplyDoc({ account, approvalValidUntil, expectedRevision }) {
      args.onProgress?.({ phase: "build" });
      const tx = await buildApplyDocTx(args.doc, {
        account,
        rpcUrl: RPC_URL,
        networkPassphrase: NETWORK_PASSPHRASE,
        approvalValidUntil,
        expectedRevision,
      });
      const prepared = await prepareInvocation(tx.operations[0]!);
      return {
        signaturePayload: prepared.signaturePayload,
        fee: { fee: prepared.fee },
        async submit(authPayload) {
          const assembledTx = injectAuthPayloadXdr(
            prepared.assembledTx,
            authPayload,
            prepared.lastLedger,
            prepared.expirationOffset,
          );
          const sent = await submitPrepared({ ...prepared, assembledTx }, args.onProgress);
          hash = sent.hash;
          return { confirm: async () => ({ ledger: sent.latestLedger }) };
        },
      };
    },
  };
  // Today's one-transaction backend, held to the base revision: the apply
  // names `baseRevision`, and a snapshot that has moved past it is refused
  // before anything is built or signed.
  const backend: perch.ApplyBackend = {
    reader,
    async plan(input) {
      const at = input.snapshot.configuration.revision;
      if (at !== args.baseRevision) throw new perch.StaleRevision(args.baseRevision, at);
      return perch.oneTransactionBackend(reader, transport).plan(input);
    },
  };

  const op = perch.applyDocument(
    args.doc,
    backend,
    {
      async sign(request) {
        args.onProgress?.({ phase: "sign" });
        // In the account's own digest dialect, not perch-js's `request.digest`.
        const digest = new Uint8Array(perch.signRequestDigest(reader, request));
        const prfPlan = ceremonyPrf(cosigner?.derivation.prfSalt, args.prf);
        const { signature: parsed, prf } = await passkeyCeremony(
          digest,
          cred.credentialId,
          prfPlan.salts,
          otherDeviceHint(args.account),
        );
        await args.prf?.use(prfPlan.requested(prf));
        return [
          {
            signer: { kind: 'external', verifier: signer.verifier, key: hex2buf(cred.publicKey) },
            signature: webAuthnSigDataBytes(parsed),
          },
          ...(cosigner ? [cosigner.sign(args.account, prfPlan.derived(prf), digest)] : []),
        ];
      },
    },
    {
      rule: { name: signer.ruleName, scope: { type: 'self-admin' } },
      approvalValidUntil: args.approvalValidUntil ?? 0,
    },
  );
  try {
    const result = await op.result;
    return { hash, revision: result.revision };
  } catch (err) {
    if (err instanceof perch.StaleRevision) {
      throw new Error('Your Nido changed after this page read it. Reload the page and make the change again.');
    }
    // perch-js checked the document against the account's own limits.
    if (err instanceof perch.OverLimits) throw new Error(overLimitsMessage(err, args.doc));
    throw err;
  }
}

/** What a call signed by a non-passkey key cost, from the enforce-mode
 *  simulation of the signed transaction (which runs the account's check of
 *  the signature and its verifier). */
export interface KeySignedCall {
  hash: string;
  /** CPU instructions the signed transaction declares. */
  instructions: number;
  /** Its resource fee, in stroops. */
  resourceFee: bigint;
  /** Bytes of the signer's signature data. */
  sigDataBytes: number;
  /** Bytes of the signed transaction envelope. */
  txBytes: number;
}

/** The account refused a key's signature in the enforce-mode simulation;
 *  nothing was submitted. */
export class KeySignatureRefused extends Error {
  constructor(simulationError: string) {
    super(`The account refused the signature: ${simulationError}`);
    this.name = 'KeySignatureRefused';
  }
}

/**
 * Like {@link signAndSubmit}, but the account's authorization comes from
 * `sign`: a key other than this device's passkey (an ML-DSA key), under the
 * rule `ruleId` (an account rule, or a grant's). `sign` gets the account's
 * auth digest and returns the signer and its signature data. The signed
 * transaction is simulated in enforce mode first, which prices it and
 * refuses a bad signature ({@link KeySignatureRefused}) before anything is
 * sent; `submit: false` stops there.
 */
export async function signAndSubmitWithKey(args: {
  account: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  operation: any;
  ruleId: number;
  sign(digest: Uint8Array): Promise<{ signer: perch.SignerKey; signature: Uint8Array }>;
  submit?: boolean;
  /** Submit from this browser's Friendbot-funded testnet key, not the
   *  relayer (testnet only: Friendbot has no mainnet). */
  classic?: boolean;
  onProgress?: Progress;
}): Promise<KeySignedCall> {
  args.onProgress?.({ phase: "build" });
  const prepared = await prepareInvocation(args.operation, { classic: args.classic });
  const scheme = await perch.authDigestScheme({
    account: args.account,
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK_PASSPHRASE,
  });
  const contextRuleIds = [args.ruleId];
  const digest = computeAuthDigest(args.account, prepared.signaturePayload, contextRuleIds, scheme);
  args.onProgress?.({ phase: "sign" });
  const part = await args.sign(digest);
  const payload = perch.buildAuthPayload(
    { account: args.account, revision: 0n, ruleIds: contextRuleIds },
    [part],
  );
  const assembledTx = injectAuthPayloadXdr(
    prepared.assembledTx,
    payload,
    prepared.lastLedger,
    prepared.expirationOffset,
  );
  const enforced = await prepared.server.simulateTransaction(assembledTx, undefined, 'enforce', false);
  if (rpc.Api.isSimulationError(enforced)) throw new KeySignatureRefused(enforced.error);
  const data = (enforced as rpc.Api.SimulateTransactionSuccessResponse).transactionData.build();
  const cost = {
    instructions: data.resources.instructions,
    resourceFee: BigInt(String(data.resourceFee)),
    sigDataBytes: part.signature.length,
    txBytes: assembledTx.toEnvelope().toXDR().length,
  };
  if (args.submit === false) return { hash: '', ...cost };
  const sent = await submitPrepared({ ...prepared, assembledTx }, args.onProgress);
  return { hash: sent.hash, ...cost };
}

/** This device's passkey as a {@link signAndSubmitWithKey} signer, under the
 *  rule that holds it (scoped to the account itself). */
export async function devicePasskeySigner(account: string): Promise<{
  ruleId: number;
  sign(digest: Uint8Array): Promise<{ signer: perch.SignerKey; signature: Uint8Array }>;
}> {
  const cred = loadCredential(account);
  if (!cred) throw new Error(NO_DEVICE_PASSKEY);
  const resolved = await resolveSignerRule(account, cred.publicKey);
  if (!resolved) throw new Error(NOT_REGISTERED);
  return {
    ruleId: resolved.ruleId,
    async sign(digest) {
      const { signature } = await passkeyCeremony(digest, cred.credentialId);
      return {
        signer: { kind: 'external', verifier: resolved.verifier, key: hex2buf(cred.publicKey) },
        signature: webAuthnSigDataBytes(signature),
      };
    },
  };
}
