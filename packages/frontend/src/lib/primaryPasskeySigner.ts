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
  DEFAULT_EXPIRATION_OFFSET,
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
import { resolveSignerRule, signerRuleRef } from './policyChainFetch.js';
import { NO_DEVICE_PASSKEY } from './devicePasskey.js';
import { mainKeyCosigner, otherDeviceHint } from './pqKey/cosign';
import { prfEvalExtension, prfResult } from './pqKey/prf';
import { submitPathFor, type SubmitPath } from './submitPath';
import { enrolledFeeAccount, feeKeypairFor, feePrfSalt, type EnrolledFeeAccount } from './feeAccount/account';
import { feeAccountSubmitAndPoll } from './feeAccount/submit';
import { FEE_ACCOUNT_INCLUSION_FEE } from './feeAccount/config';
import { RELAYER_SIM_SOURCE, RPC_URL, NETWORK_PASSPHRASE } from './network';
import { relayerSubmitAndConfirm, classicSubmitAndPoll } from './signing/submit';
import { signedAccountAuth, type SignedAuth } from './signing/authSettle';

// Friendbot has no mainnet equivalent (testnet-only faucet) -- not migrated
// to network.ts. getSubmitter() below is only reached on the classic submit
// path, which mainnet account creation doesn't use yet (see docs/TODO_meridian.md).
export const FRIENDBOT_URL = 'https://friendbot.stellar.org';

// Every signature here expires DEFAULT_EXPIRATION_OFFSET ledgers after the
// simulation it is built from, whatever the submit path: the same offset is
// passed to buildAuthHash and the injector, or the digest won't verify.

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
  /** Resource fee the simulation asked for, in stroops. */
  fee: bigint;
  path: SubmitPath;
  submitter: Keypair | null;
  /** The account's fee account on the `fee-account` path. Its key comes back
   *  with the signing ceremony's PRF output (`feeKeypairFor`). */
  payer: EnrolledFeeAccount | null;
  server: rpc.Server;
}

/** Who submits and pays instead of the account's own submit path: a key
 *  the caller holds (a fee account being enrolled), or `'classic'`, this
 *  browser's Friendbot-funded submitter. Both submit over RPC. */
export type SubmitterOverride = Keypair | 'classic';

/** The inclusion fee an invocation bids, in stroops. A fee account holds a
 *  few XLM, so it bids less than the 1 XLM this browser's Friendbot-funded
 *  submitter does, on its own path and when its key is the override. */
export function inclusionBid(path: SubmitPath, override?: SubmitterOverride): string {
  return path === 'fee-account' || override instanceof Keypair ? String(FEE_ACCOUNT_INCLUSION_FEE) : '10000000';
}

/** Simulate `operation` against `account` (recording mode, which learns the
 *  account's auth entry) and assemble it, for submission by the account's
 *  submit path (`submitPathFor`, asked once here) or by `override`. */
async function prepareInvocation(
  operation: xdr.Operation,
  account: string,
  override?: SubmitterOverride,
): Promise<PreparedInvocation> {
  const path: SubmitPath = override ? 'classic' : submitPathFor(account);
  const server = new rpc.Server(RPC_URL);

  // 1. Pick the simulation source account. This is the tx source/fee-payer,
  //    NOT the smart account itself.
  //
  //    Relayer path: no ephemeral G is created or funded — recording-mode
  //    simulation just needs SOME existing on-chain source account, so we use
  //    the relayer's (public) fund address. It never signs and never pays here.
  //    Classic path: friendbot-funded ephemeral G as before, or the key the
  //    caller holds when that is the override.
  //    Fee-account path: the account's own fee account, F, which signs and
  //    pays once its key is back from the ceremony.
  const submitter = override instanceof Keypair ? override : path === 'classic' ? await getSubmitter() : null;
  const payer = path === 'fee-account' ? enrolledFeeAccount(account) : null;
  if (path === 'fee-account' && !payer) throw new Error('unreachable: fee-account path without an enrolled fee account');
  if (path === 'relayer' && !RELAYER_SIM_SOURCE) {
    throw new Error('Relayer misconfigured: PUBLIC_RELAYER_URL is set but PUBLIC_RELAYER_SIM_SOURCE is not.');
  }
  const sourceAccount = await server.getAccount(
    submitter ? submitter.publicKey() : payer ? payer.record.feeAccount : RELAYER_SIM_SOURCE,
  );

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
    fee: inclusionBid(path, override),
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
  const signaturePayload = buildAuthHash(authEntry, NETWORK_PASSPHRASE, lastLedger, DEFAULT_EXPIRATION_OFFSET);

  // 4. Assemble so auth entries are baked into the tx XDR before signing.
  const assembledTx = rpc.assembleTransaction(simTx, successSim).build();
  return {
    assembledTx,
    signaturePayload,
    lastLedger,
    fee: BigInt(successSim.minResourceFee ?? '0'),
    path,
    submitter,
    payer,
    server,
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

/** One passkey ceremony over `challenge` by the stored credential, with
 *  `userVerification: "required"`: its assertion, and the PRF output for
 *  `prfSalt` when one is asked for and the authenticator gives a usable one
 *  (`pqKey/prf.ts`); `null` otherwise. `hints` (WebAuthn Level 3) lets the
 *  browser offer a phone over QR first. */
async function passkeyCeremony(
  challenge: Uint8Array,
  credentialId: unknown,
  prfSalt?: Uint8Array,
  hints?: string[],
): Promise<{ signature: PasskeySignature; prfOutput: Uint8Array | null }> {
  const assertion = (await navigator.credentials.get({
    publicKey: {
      challenge: arrayBuffer(challenge),
      rpId: window.location.hostname,
      allowCredentials: [{ id: credentialId as Uint8Array<ArrayBuffer>, type: 'public-key' }],
      userVerification: 'required',
      timeout: 60000,
      ...(prfSalt ? { extensions: prfEvalExtension(prfSalt) } : {}),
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
    prfOutput: prfSalt ? prfResult(assertion.getClientExtensionResults()).first : null,
  };
}

/** The PRF output for `salt` from one passkey ceremony over a random
 *  challenge that signs nothing. `null` where the authenticator gives none. */
export async function passkeyPrfSecret(account: string, salt: Uint8Array): Promise<Uint8Array | null> {
  const cred = loadCredential(account);
  if (!cred) throw new Error(NO_DEVICE_PASSKEY);
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  return (await passkeyCeremony(challenge, cred.credentialId, salt)).prfOutput;
}

/** The PRF salt a signing ceremony for `prepared` must evaluate: the
 *  hybrid rule's (`cosignerSalt`) or the one asked for (`requested`), and
 *  the fee account's, which must then be the same salt. */
function ceremonySalt(
  prepared: Pick<PreparedInvocation, 'payer'>,
  ...wanted: (Uint8Array | undefined)[]
): Uint8Array | undefined {
  const fee = prepared.payer ? feePrfSalt(prepared.payer) : undefined;
  const salt = wanted.find((s) => s !== undefined) ?? fee;
  if (fee && salt && buf2hex(fee) !== buf2hex(salt)) {
    throw new Error('unreachable: the fee account and this ceremony evaluate different PRF salts');
  }
  return salt;
}

/** Submit a prepared invocation whose `AuthPayload` is injected, and wait
 *  for it to land. `feeKey` is the fee account's key on that path. */
async function submitPrepared(
  p: PreparedInvocation,
  onProgress?: Progress,
  feeKey?: Keypair | null,
): Promise<rpc.Api.SendTransactionResponse> {
  onProgress?.({ phase: "submit" });
  if (p.path === 'relayer') {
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

  if (p.path === 'fee-account') {
    if (!p.payer || !feeKey) throw new Error('unreachable: fee-account path without its key');
    onProgress?.({ phase: "confirm" });
    return feeAccountSubmitAndPoll(p.assembledTx, feeKey, p.payer, p.server);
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
 *  - Classic path only: the persisted ephemeral G-address submitter exists or
 *    can be minted via friendbot (handled internally). On the relayer path
 *    (`submitPathFor`) no ephemeral keypair is created — the relayer
 *    submits and the response is synthesized from its confirmation. On the
 *    fee-account path the account's fee account submits and pays
 *    (`feeAccount/submit.ts`), with its key from the same passkey prompt.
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
  /** Submit and pay from this key, or from this browser's Friendbot-funded
   *  submitter (`'classic'`), instead of the account's submit path. */
  submitter?: SubmitterOverride;
  /** Handed the account's signed authorization before it is first sent
   *  anywhere, and awaited. Throw to stop before anything is sent. */
  onSigned?: (auth: SignedAuth) => void | Promise<void>;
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
  const prepared = await prepareInvocation(args.operation, args.account, args.submitter);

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
  const { signature: parsed, prfOutput } = await passkeyCeremony(
    challengeBytes,
    cred.credentialId,
    ceremonySalt(prepared, cosigner?.derivation.prfSalt),
    otherDeviceHint(args.account),
  );
  // The fee account's key, checked against the record before anything is sent.
  const feeKey = prepared.payer ? feeKeypairFor(prepared.payer, prfOutput) : null;
  // stellar-sdk 17 transactions are immutable: submit the signed copy.
  const assembledTx = cosigner
    ? injectAuthPayloadXdr(
        prepared.assembledTx,
        perch.buildAuthPayload({ account: args.account, revision: resolved.revision, ruleIds: contextRuleIds }, [
          {
            signer: { kind: 'external', verifier: verifierAddress, key: hex2buf(cred.publicKey) },
            signature: webAuthnSigDataBytes(parsed),
          },
          cosigner.sign(args.account, prfOutput, new Uint8Array(challengeBytes)),
        ]),
        prepared.lastLedger,
        DEFAULT_EXPIRATION_OFFSET,
      )
    : injectPasskeySignature(
        prepared.assembledTx,
        parsed,
        verifierAddress,
        hex2buf(cred.publicKey),
        prepared.lastLedger,
        DEFAULT_EXPIRATION_OFFSET,
        contextRuleIds,
      );

  const auth = signedAccountAuth(assembledTx, args.account);
  if (auth) await args.onSigned?.(auth);
  const sent = await submitPrepared({ ...prepared, assembledTx }, args.onProgress, feeKey);
  return { ...sent, authHashHex };
}

/**
 * Sign a prepared one-step setup (`feeAccount/onestep.ts`) with the new
 * account's passkey, one ceremony, and have its fee account `feeKey` submit
 * and pay it. The account does not exist yet: its auth entry is checked by
 * the constructor's admin rule, id 0, for each of its `contexts`, in the
 * account's `addr_oz_v1` digest (Perch account interface 5). `prf` asks the
 * same ceremony for a PRF output (a hybrid account's second read), handed
 * to `prf.use` before anything is sent.
 */
export async function submitCreateAndEnroll(args: {
  account: string;
  prepared: { tx: Transaction; entry: xdr.SorobanAuthorizationEntry; latestLedger: number; contexts: number };
  webauthnVerifier: string;
  feeKey: Keypair;
  prf?: PrfRequest;
  onProgress?: Progress;
}): Promise<{ hash: string }> {
  const cred = loadCredential(args.account);
  if (!cred) throw new Error(NO_DEVICE_PASSKEY);
  const { prepared } = args;
  const offset = DEFAULT_EXPIRATION_OFFSET;
  const ruleIds = new Array<number>(prepared.contexts).fill(0);
  const payload = buildAuthHash(prepared.entry, NETWORK_PASSPHRASE, prepared.latestLedger, offset);
  const challenge = computeAuthDigest(args.account, payload, ruleIds, 'addr_oz_v1');
  args.onProgress?.({ phase: 'sign' });
  const { signature, prfOutput } = await passkeyCeremony(challenge, cred.credentialId, args.prf?.salt);
  await args.prf?.use(prfOutput);
  const signed = injectPasskeySignature(
    prepared.tx,
    signature,
    args.webauthnVerifier,
    hex2buf(cred.publicKey),
    prepared.latestLedger,
    offset,
    ruleIds,
  );
  args.onProgress?.({ phase: 'confirm' });
  const sent = await classicSubmitAndPoll(signed, args.feeKey, new rpc.Server(RPC_URL));
  return { hash: sent.hash };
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
  /** Also ask the signing ceremony for a PRF output (on a rule without the
   *  derived key: a hybrid rule's ceremony already asks for its own). */
  prf?: PrfRequest;
  /** Who submits and pays, in place of the account's submit path: a new
   *  account's fee account before it is enrolled. */
  submitter?: SubmitterOverride;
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
  if (cosigner && args.prf) throw new Error('unreachable: a PRF request on a hybrid rule');

  let hash = '';
  // Set when the apply is prepared; the ceremony then evaluates the fee
  // account's PRF salt and brings its key back for the submit.
  let preparedPayer: Pick<PreparedInvocation, 'payer'> = { payer: null };
  let feeKey: Keypair | null = null;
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
      const prepared = await prepareInvocation(tx.operations[0]!, account, args.submitter);
      preparedPayer = prepared;
      return {
        signaturePayload: prepared.signaturePayload,
        fee: { fee: prepared.fee },
        async submit(authPayload) {
          const assembledTx = injectAuthPayloadXdr(
            prepared.assembledTx,
            authPayload,
            prepared.lastLedger,
            DEFAULT_EXPIRATION_OFFSET,
          );
          const sent = await submitPrepared({ ...prepared, assembledTx }, args.onProgress, feeKey);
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
        const { signature: parsed, prfOutput } = await passkeyCeremony(
          digest,
          cred.credentialId,
          ceremonySalt(preparedPayer, cosigner?.derivation.prfSalt, args.prf?.salt),
          otherDeviceHint(args.account),
        );
        await args.prf?.use(prfOutput);
        feeKey = preparedPayer.payer ? feeKeypairFor(preparedPayer.payer, prfOutput) : null;
        return [
          {
            signer: { kind: 'external', verifier: signer.verifier, key: hex2buf(cred.publicKey) },
            signature: webAuthnSigDataBytes(parsed),
          },
          ...(cosigner ? [cosigner.sign(args.account, prfOutput, digest)] : []),
        ];
      },
    },
    {
      rule: signerRuleRef(signer, args.account),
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
