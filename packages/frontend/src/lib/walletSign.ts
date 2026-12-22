/**
 * Wallet-side signing for the stellar-wallets-kit ceremony at
 * `<account>.<base>/sign/`.
 *
 * Unlike `primaryPasskeySigner.signAndSubmit` (which BUILDS the tx and SUBMITS
 * it), the kit's `signTransaction` is handed a finished XDR by the dApp. So
 * these helpers take a tx XDR, attach a primary-passkey signature, and return
 * the new XDR; `signing/runSign.ts` submits it.
 *
 * Two paths:
 *   - Soroban tx (single InvokeHostFunction op): we simulate to discover the
 *     smart account's auth entry, compute the OZ v0.7 auth digest, get a
 *     WebAuthn assertion over it, and inject the passkey signature into the
 *     auth entry. Returns the signed tx XDR.
 *   - Classic tx: a Nido smart account is a contract (C-address) and cannot be
 *     the source/signer of a classic Stellar operation, so there's nothing for
 *     the passkey to sign in the classic envelope. We surface a clear error
 *     rather than returning an unsigned tx that the dApp would think is signed.
 *     (Documented limitation; see issue #29 follow-ups.)
 */

import {
  rpc,
  TransactionBuilder,
  xdr,
  Transaction,
  FeeBumpTransaction,
  Operation,
} from '@stellar/stellar-sdk';
import {
  loadCredential,
  buildAuthHash,
  computeAuthDigest,
  injectAuthPayloadXdr,
  injectPasskeySignature,
  injectSignedAuthPayload,
  buildAuthPayloadScVal,
  ceremonyExpirationOffset,
  MAX_EXPIRATION_OFFSET,
  webAuthnSigDataBytes,
  identifyAssertionSigner,
  parseAssertionResponse,
  perch,
  buf2hex,
  hex2buf,
  type SignerSignature,
  type PasskeySignature,
} from '@nidohq/passkey-sdk';
import {
  readAccountConfiguration,
  ruleAuthInfo,
  selectContextRules,
  type DefaultRuleAuthInfo,
} from './policyChainFetch.js';
import { NO_DEVICE_PASSKEY } from './devicePasskey.js';
import { mainKeyCosigner, otherDeviceHint } from './pqKey/cosign';
import { prfEvalExtension, prfResult } from './pqKey/prf';
import { deriveMessageChallenge } from './messageSigning.js';
import { signedAccountAuth, type SignedAuth } from './signing/authSettle';
import { RPC_URL, NETWORK_PASSPHRASE, latestLedgerSequence } from './network.js';
import {
  accountAuthEntry,
  authContexts,
  authEntryExpiryProblem,
  authTreeProblem,
  describeAuthTree,
  proofMessageProblem,
  proofShapeProblem,
  reviewAuthEntry,
  type AuthNode,
} from './signing/authReview.js';

/** How many rule-0 signatures a ceremony must collect, given the rule's
 *  on-chain state. Policy-less multi-signer rules are N-of-N under OZ
 *  semantics; with a policy, the simple-threshold M (default 1) governs. */
function requiredSignatureCount(info: DefaultRuleAuthInfo): number {
  if (info.policyCount > 0) return Math.max(1, info.threshold ?? 1);
  return Math.max(1, info.externalSigners.length + info.delegatedCount);
}

/** Human explanation for a rule the ceremony cannot satisfy (issue #87). */
function nOfNHelp(required: number, total: number): string {
  return (
    `This account currently requires all ${required} of its ${total} ` +
    `passkeys to approve together (no approval policy is installed on its ` +
    `signing rule). If you don't have all of them on this device, open the ` +
    `account's Security → "Get back in" page: your trusted friends can ` +
    `repair the account so any single passkey works again.`
  );
}

/** Does this transaction carry exactly one InvokeHostFunction op (i.e. Soroban)? */
function isSorobanTx(tx: Transaction): boolean {
  return (
    tx.operations.length === 1 &&
    tx.operations[0].type === 'invokeHostFunction'
  );
}

/** Parse a dApp's transaction XDR, refusing what a Nido account can't sign. */
function parseSorobanTx(txXdr: string, networkPassphrase: string): Transaction {
  const parsed = TransactionBuilder.fromXDR(txXdr, networkPassphrase);
  if (parsed instanceof FeeBumpTransaction) {
    throw new Error('Fee-bump transactions are not supported by the Nido passkey signer.');
  }
  const tx = parsed as Transaction;
  if (!isSorobanTx(tx)) {
    throw new Error(
      'This transaction is not a Soroban contract invocation. A Nido smart ' +
        'account (a contract address) can only authorize Soroban operations, ' +
        'so there is nothing for the passkey to sign on a classic Stellar ' +
        'transaction.',
    );
  }
  return tx;
}

/** The simulation of a dApp transaction failed. */
export class SimulationFailed extends Error {
  constructor(detail: string) {
    super(`Simulation failed: ${detail}`);
    this.name = 'SimulationFailed';
  }
}

/** A dApp transaction asks the account to authorize a tree a dApp may not
 *  ask for (`authReview.ts`). */
export class AuthTreeRefused extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'AuthTreeRefused';
  }
}

/** Checks of a simulation before anything is signed; throws to refuse. */
export type SimulationCheck = (sim: rpc.Api.SimulateTransactionSuccessResponse) => void;

/** Why `invocation` may not be signed for a dApp, or `undefined`. */
function invocationProblem(invocation: xdr.SorobanAuthorizedInvocation, account: string): string | undefined {
  return proofShapeProblem(invocation) ?? authTreeProblem(describeAuthTree(invocation, account), account);
}

/**
 * Simulate a dApp transaction afresh in recording mode and return this
 * account's authorization entry from it — the entry the ceremony signs.
 *
 * Any auth templates the dApp attached are stripped first: the simulator
 * regenerates the smart account's entry (Void signatures trap recording-mode
 * `__check_auth` otherwise — same reasoning as
 * primaryPasskeySigner.signAndSubmit). The rebuilt transaction keeps the
 * dApp's source and fee so the footprint matches what will be submitted.
 */
async function simulateAccountAuth(
  server: rpc.Server,
  tx: Transaction,
  account: string,
  networkPassphrase: string,
  checkSimulation?: SimulationCheck,
): Promise<{
  simTx: Transaction;
  sim: rpc.Api.SimulateTransactionSuccessResponse;
  authEntry: xdr.SorobanAuthorizationEntry;
}> {
  const op = tx.operations[0] as Operation.InvokeHostFunction;
  const sourceAccount = await server.getAccount(tx.source);
  const simTx = new TransactionBuilder(sourceAccount, {
    fee: tx.fee,
    networkPassphrase,
  })
    .addOperation(Operation.invokeHostFunction({ func: op.func, auth: [] }))
    .setTimeout(0)
    .build();

  // Classic address credentials, as before stellar-sdk 17 (whose default is
  // CAP-71's address-bound v2); the signer handles either.
  const sim = await server.simulateTransaction(simTx, undefined, undefined, false);
  if (rpc.Api.isSimulationError(sim)) {
    throw new SimulationFailed((sim as rpc.Api.SimulateTransactionErrorResponse).error);
  }
  const successSim = sim as rpc.Api.SimulateTransactionSuccessResponse;
  checkSimulation?.(successSim);
  const authEntry = accountAuthEntry(successSim.result?.auth ?? [], account);
  return { simTx, sim: successSim, authEntry };
}

/**
 * What a dApp transaction would have this account authorize, for review
 * before the ceremony: the account's full authorization tree from a fresh
 * simulation, and that tree's XDR, which the ceremony later requires to be
 * unchanged. Throws when the tree is one a dApp may not ask for.
 */
export async function previewTransactionAuth(args: {
  account: string;
  txXdr: string;
  networkPassphrase?: string;
  nameRegistry?: string;
  /** More checks of the simulation, before the tree is read. */
  checkSimulation?: SimulationCheck;
}): Promise<{ invocationXdr: string; tree: AuthNode; sim: rpc.Api.SimulateTransactionSuccessResponse }> {
  const networkPassphrase = args.networkPassphrase ?? NETWORK_PASSPHRASE;
  const tx = parseSorobanTx(args.txXdr, networkPassphrase);
  const { authEntry, sim } = await simulateAccountAuth(
    new rpc.Server(RPC_URL),
    tx,
    args.account,
    networkPassphrase,
    args.checkSimulation,
  );
  const invocation = authEntry.rootInvocation;
  const shape = proofShapeProblem(invocation);
  if (shape) throw new AuthTreeRefused(shape);
  const tree = describeAuthTree(invocation, args.account, args.nameRegistry);
  const problem = authTreeProblem(tree, args.account);
  if (problem) throw new AuthTreeRefused(problem);
  return { invocationXdr: invocation.toXdr('base64'), tree, sim };
}

/** Too few ledgers left before a request's upper ledger bound for the
 *  account's signed authorization to land before it. */
export class LedgerBoundTooNear extends Error {
  constructor() {
    super("The request's ledger bound is too near for a signed authorization to land before it.");
    this.name = 'LedgerBoundTooNear';
  }
}

/** The fewest ledgers a signed authorization is given when a request's
 *  upper ledger bound shortens it. */
export const MIN_BOUNDED_EXPIRATION_OFFSET = 5;

/**
 * Sign a transaction XDR with the account's primary passkey and return the
 * signed XDR (NOT submitted).
 *
 * @param account   The smart-account C-address (must match the page subdomain
 *                  so WebAuthn's rpId matches the registered credential).
 * @param txXdr     base64 XDR of a `Transaction` or `FeeBumpTransaction`.
 * @param networkPassphrase  Network the tx is for.
 */
export async function signTransactionXdr(args: {
  account: string;
  txXdr: string;
  networkPassphrase?: string;
  /** The authorization tree the user reviewed (`previewTransactionAuth`'s
   *  `invocationXdr`). The ceremony refuses to sign a different one. */
  reviewedInvocationXdr: string;
  /** Progress callback for multi-passkey ceremonies ("signature 1 of 2…"). */
  onStatus?: (msg: string) => void;
  /** Whether the signed transaction is handed back to the dApp to submit
   *  itself, instead of being submitted by Nido. It sets the signature's
   *  expiration. */
  signOnly: boolean;
  /** On the `fee-account` path: the fee account's PRF salt (none for a key
   *  this browser keeps), evaluated by the same prompt, and `use`, handed the
   *  output (`null` where there is none) before anything is submitted. `use`
   *  may throw to stop there. */
  fee?: { salt?: Uint8Array; use(prfOutput: Uint8Array | null): void };
  /** More checks of the simulation, before anything is signed. */
  checkSimulation?: SimulationCheck;
  /** An exclusive upper ledger bound: the signed authorization expires
   *  before it (`LedgerBoundTooNear` when that leaves too little time). */
  expiresBefore?: number;
  /** Handed the account's signed authorization before it is first sent
   *  anywhere (the enforce simulation below is the first request that
   *  carries it), and awaited: it records the authorization so that a
   *  failure from then on waits for it to settle (`authSettle.ts`). Throw to
   *  stop before anything is sent. */
  onSigned?: (auth: SignedAuth) => void | Promise<void>;
}): Promise<string> {
  const networkPassphrase = args.networkPassphrase ?? NETWORK_PASSPHRASE;
  const cred = loadCredential(args.account);
  if (!cred) throw new Error(NO_DEVICE_PASSKEY);

  const tx = parseSorobanTx(args.txXdr, networkPassphrase);

  const server = new rpc.Server(RPC_URL);
  const { simTx, sim: successSim, authEntry } = await simulateAccountAuth(
    server,
    tx,
    args.account,
    networkPassphrase,
    args.checkSimulation,
  );
  // Sign only what the user reviewed: the same tree, and one a dApp may ask for.
  const invocation = authEntry.rootInvocation;
  const problem = invocationProblem(invocation, args.account);
  if (problem) throw new AuthTreeRefused(problem);
  if (invocation.toXdr('base64') !== args.reviewedInvocationXdr) {
    throw new Error(
      'What this transaction asks your account to authorize changed after you ' +
        'reviewed it. Nothing was signed; reload to review it again.',
    );
  }

  // The rule each context signs under (see selectContextRules): one scoped to
  // the context's contract, else a Default rule (the merged admin rule, or
  // the older any-contract rule). Every context is on another contract: the
  // review refuses the account's own, and the selection refuses it again
  // because a merged admin rule would cover it. A ZK-recovered account's
  // passkey lives in a later rule, so nothing here assumes rule 0.
  // Everything below (digest, preflight, AuthPayload) names these rules.
  const signing = selectContextRules(
    await readAccountConfiguration(args.account),
    args.account,
    cred.publicKey,
    authContexts(invocation),
    successSim.latestLedger,
  );
  if (!signing) {
    throw new Error(
      'This passkey is not registered on any authorization rule of the account. ' +
        'If you just recovered, wait for the completion transaction to confirm and retry.',
    );
  }
  const verifierAddress = signing.verifier;
  const contextRuleIds = signing.ruleIds;
  // A hybrid rule's other signer is this passkey's derived ML-DSA key: one
  // prompt signs for both (pqKey/cosign.ts), so it needs no other passkey.
  const cosigner = await mainKeyCosigner(args.account, signing.rules[0]!.signers, cred.publicKey);

  // Preflight (issue #87): read the chosen rules BEFORE the WebAuthn ceremony.
  // A policy-less multi-signer rule is N-of-N under OZ semantics — one passkey
  // signature would sail through the ceremony only to fail the enforce
  // simulation with a raw `Error(Contract, #3002) UnvalidatedContext`. When
  // a rule needs multiple signatures, either collect them all (multi-
  // passkey ceremony below) or explain in human terms why signing can't work.
  // The strictest chosen rule sets the ceremony.
  let ruleInfo: DefaultRuleAuthInfo | null = null;
  for (const rule of cosigner ? [] : signing.rules) {
    const info = await ruleAuthInfo(args.account, rule);
    if (!ruleInfo || requiredSignatureCount(info) > requiredSignatureCount(ruleInfo)) ruleInfo = info;
  }
  const requiredSignatures = ruleInfo ? requiredSignatureCount(ruleInfo) : 1;
  if (ruleInfo && requiredSignatures > 1) {
    const total = ruleInfo.externalSigners.length + ruleInfo.delegatedCount;
    if (ruleInfo.policyCount === 0 && ruleInfo.delegatedCount > 0) {
      // A policy-less rule requires ALL signers — including Delegated
      // (account-address) ones, which this wallet ceremony cannot satisfy.
      throw new Error(nOfNHelp(requiredSignatures, total));
    }
    if (requiredSignatures > ruleInfo.externalSigners.length) {
      throw new Error(nOfNHelp(requiredSignatures, total));
    }
  }

  const lastLedger = successSim.latestLedger;
  // SECURITY (F6): whoever holds the signed entry (the relayer, the RPC
  // server, anyone reading a failed transaction) can submit it until it
  // expires, so when Nido submits it is valid for only
  // DEFAULT_EXPIRATION_OFFSET ledgers, plus one prompt's timeout for each
  // further passkey prompt of a multi-passkey ceremony. A sign-only
  // transaction is submitted by the dApp, which may need its own signing
  // step first, so it gets MAX_EXPIRATION_OFFSET ledgers. The offset MUST be
  // identical between buildAuthHash and the injector(s) or the digest the
  // contract recomputes won't match this signature.
  let expirationOffset = args.signOnly ? MAX_EXPIRATION_OFFSET : ceremonyExpirationOffset(requiredSignatures);
  if (args.expiresBefore !== undefined) {
    expirationOffset = Math.min(expirationOffset, args.expiresBefore - 1 - lastLedger);
    if (expirationOffset < MIN_BOUNDED_EXPIRATION_OFFSET) throw new LedgerBoundTooNear();
  }
  const signaturePayload = buildAuthHash(authEntry, networkPassphrase, lastLedger, expirationOffset);
  // Sign in the account's own digest dialect (addr_oz_v1 for a redeployed
  // account, oz_rule_ids for one minted before the redeploy).
  const scheme = await perch.authDigestScheme({ account: args.account, rpcUrl: RPC_URL, networkPassphrase });
  const challengeBytes = computeAuthDigest(args.account, signaturePayload, contextRuleIds, scheme);

  // Reassigned with the signed copy: stellar-sdk 17 transactions are immutable.
  let assembledTx = rpc.assembleTransaction(simTx, successSim).build();
  // The prompt's PRF output, for the fee account's key (`args.fee`).
  let feePrfOutput: Uint8Array | null = null;

  if (cosigner) {
    // Hybrid rule: the passkey and its derived ML-DSA key, from one prompt.
    // The fee account's salt, when it has one, is the same salt.
    const salt = cosigner.derivation.prfSalt;
    if (args.fee?.salt && buf2hex(args.fee.salt) !== buf2hex(salt)) {
      throw new Error('unreachable: the fee account and this ceremony evaluate different PRF salts');
    }
    const { signature: parsedSig, prfOutput } = await runIdentifiedAssertionCeremony(
      challengeBytes,
      cred.credentialId,
      { prfSalt: salt, hints: otherDeviceHint(args.account) },
    );
    feePrfOutput = prfOutput;
    assembledTx = injectAuthPayloadXdr(
      assembledTx,
      perch.buildAuthPayload({ account: args.account, revision: signing.revision, ruleIds: contextRuleIds }, [
        {
          signer: { kind: 'external', verifier: verifierAddress, key: hex2buf(cred.publicKey) },
          signature: webAuthnSigDataBytes(parsedSig),
        },
        cosigner.sign(args.account, prfOutput, new Uint8Array(challengeBytes)),
      ]),
      lastLedger,
      expirationOffset,
    );
  } else if (requiredSignatures <= 1) {
    // Single-passkey ceremony (the overwhelmingly common case).
    const { signature: parsedSig, prfOutput } = await runIdentifiedAssertionCeremony(
      challengeBytes,
      cred.credentialId,
      args.fee?.salt ? { prfSalt: args.fee.salt } : {},
    );
    feePrfOutput = prfOutput;
    assembledTx = injectPasskeySignature(
      assembledTx,
      parsedSig,
      verifierAddress,
      hex2buf(cred.publicKey),
      lastLedger,
      expirationOffset,
      contextRuleIds,
    );
  } else {
    // Multi-passkey ceremony (issue #87): collect `requiredSignatures`
    // assertions over the SAME auth digest — every signer in the AuthPayload
    // map is verified against that one digest — and bundle them into one
    // multi-signer payload.
    const signers = await collectMultiPasskeySignatures({
      ruleInfo: ruleInfo!,
      required: requiredSignatures,
      challengeBytes,
      storedCred: cred,
      onStatus: args.onStatus,
    });
    assembledTx = injectSignedAuthPayload(assembledTx, signers, lastLedger, expirationOffset, contextRuleIds);
  }
  // A multi-passkey ceremony asks for no PRF output: the fee account then
  // signs only with a key this browser keeps.
  args.fee?.use(feePrfOutput);
  const signedAuth = signedAccountAuth(assembledTx, args.account);
  if (signedAuth) await args.onSigned?.(signedAuth);

  // Re-simulate in enforce mode to recompute the footprint that __check_auth
  // touches, then splice the fresh sorobanData in (see signAndSubmit notes).
  const finalSim = await server.simulateTransaction(assembledTx, undefined, 'enforce');
  if (rpc.Api.isSimulationError(finalSim)) {
    throw new Error(`Final simulation failed: ${(finalSim as rpc.Api.SimulateTransactionErrorResponse).error}`);
  }
  const successFinalSim = finalSim as rpc.Api.SimulateTransactionSuccessResponse;
  const newSorobanData = successFinalSim.transactionData.build();
  const newResourceFee = newSorobanData.resourceFee;
  const ext = xdr.expectUnionVariant(assembledTx.toEnvelope(), 'envelopeTypeTx').v1.tx.ext;
  const classicFee = BigInt(assembledTx.fee) - (ext.type === 'sorobanData' ? ext.sorobanData.resourceFee : 0n);
  const refitted = TransactionBuilder.cloneFrom(assembledTx, {
    fee: (classicFee + newResourceFee).toString(),
    sorobanData: newSorobanData,
    networkPassphrase,
  }).build();

  // Return the signed XDR. The smart account's auth entry now carries the
  // passkey signature; runSign submits it through the account's submit path,
  // or hands it back to the dApp in sign-only mode.
  return refitted.toXDR();
}

/** Run one `navigator.credentials.get()` ceremony over `challenge` and parse
 *  the assertion. `credentialId` scopes the prompt to a known credential;
 *  omit it for a DISCOVERABLE ceremony (the authenticator lists every
 *  resident credential for this rpId and the user picks one). */
async function runAssertionCeremony(
  challenge: Uint8Array,
  credentialId?: Uint8Array,
): Promise<PasskeySignature> {
  return (await runIdentifiedAssertionCeremony(challenge, credentialId)).signature;
}

/** {@link runAssertionCeremony}, also returning the id of the credential the
 *  authenticator used (in a discoverable ceremony, the one the user picked),
 *  and with `opts.prfSalt` the PRF output the same prompt gave (`null` for
 *  none). `opts.hints` lets the browser offer a phone over QR first. */
export async function runIdentifiedAssertionCeremony(
  challenge: Uint8Array,
  credentialId?: Uint8Array,
  opts: { prfSalt?: Uint8Array; hints?: string[] } = {},
): Promise<{ credentialId: Uint8Array; signature: PasskeySignature; prfOutput: Uint8Array | null }> {
  const challengeBuf = new ArrayBuffer(challenge.byteLength);
  new Uint8Array(challengeBuf).set(challenge);
  let assertion: PublicKeyCredential | null;
  try {
    assertion = (await navigator.credentials.get({
      publicKey: {
        challenge: challengeBuf,
        rpId: window.location.hostname,
        ...(credentialId
          ? {
              allowCredentials: [
                { id: credentialId as unknown as Uint8Array<ArrayBuffer>, type: 'public-key' as const },
              ],
            }
          : {}),
        userVerification: 'required',
        timeout: 60000,
        ...(opts.prfSalt ? { extensions: prfEvalExtension(opts.prfSalt) } : {}),
        ...(opts.hints ? { hints: opts.hints } : {}),
      } as PublicKeyCredentialRequestOptions,
    })) as PublicKeyCredential | null;
  } catch (e) {
    if (e instanceof DOMException && e.name === 'NotAllowedError') {
      throw new Error('Passkey signing was cancelled.');
    }
    throw e;
  }
  if (!assertion) throw new Error('Passkey signing was cancelled.');
  const response = assertion.response as AuthenticatorAssertionResponse;
  return {
    credentialId: new Uint8Array(assertion.rawId),
    signature: parseAssertionResponse({
      authenticatorData: response.authenticatorData,
      clientDataJSON: response.clientDataJSON,
      signature: response.signature,
    }),
    prfOutput: opts.prfSalt ? prfResult(assertion.getClientExtensionResults()).first : null,
  };
}

/**
 * Collect `required` passkey signatures over the same auth digest from rule
 * 0's External signers (issue #87 — N-of-N or M-of-N rules).
 *
 * Strategy: sign first with the locally-stored credential (its public key is
 * known), then run DISCOVERABLE ceremonies for the rest. A discoverable
 * assertion does not say which public key it belongs to, so each one is
 * matched against the still-unmatched rule signers by verifying its P-256
 * signature (`identifyAssertionSigner`).
 */
async function collectMultiPasskeySignatures(args: {
  ruleInfo: DefaultRuleAuthInfo;
  required: number;
  challengeBytes: Uint8Array;
  storedCred: { credentialId: Uint8Array; publicKey: string };
  onStatus?: (msg: string) => void;
}): Promise<SignerSignature[]> {
  const { ruleInfo, required, challengeBytes, storedCred, onStatus } = args;
  const total = ruleInfo.externalSigners.length + ruleInfo.delegatedCount;

  // Rule signers still awaiting a signature, keyed by lowercase pubkey hex.
  const remaining = new Map<string, { verifier: string; publicKey: Uint8Array }>(
    ruleInfo.externalSigners.map((s) => [buf2hex(s.publicKey).toLowerCase(), s]),
  );
  const collected: SignerSignature[] = [];

  const wrapCancel = async (run: () => Promise<PasskeySignature>): Promise<PasskeySignature> => {
    try {
      return await run();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/cancelled/i.test(msg)) {
        throw new Error(
          `Signing stopped after ${collected.length} of ${required} required ` +
            `passkey approvals. ` +
            nOfNHelp(required, total),
        );
      }
      throw e;
    }
  };

  // 1) The locally-stored credential first — its public key is known.
  const storedHex = storedCred.publicKey.toLowerCase();
  const storedSigner = remaining.get(storedHex);
  if (storedSigner) {
    onStatus?.(`Approve with this device's passkey (signature 1 of ${required})…`);
    const sig = await wrapCancel(() =>
      runAssertionCeremony(challengeBytes, storedCred.credentialId),
    );
    collected.push({
      kind: 'external',
      verifierAddress: storedSigner.verifier,
      publicKey: storedSigner.publicKey,
      passkeySignature: sig,
    });
    remaining.delete(storedHex);
  }

  // 2) Discoverable ceremonies for the remaining signers.
  while (collected.length < required) {
    onStatus?.(
      `Approve with another of this account's passkeys ` +
        `(signature ${collected.length + 1} of ${required})…`,
    );
    const sig = await wrapCancel(() => runAssertionCeremony(challengeBytes));
    const candidates = [...remaining.values()];
    const idx = await identifyAssertionSigner(
      sig,
      candidates.map((c) => c.publicKey),
    );
    if (idx === null) {
      throw new Error(
        'That passkey is not one of this account\'s remaining signers (or ' +
          'was already used in this ceremony). ' +
          nOfNHelp(required, total),
      );
    }
    const matched = candidates[idx];
    collected.push({
      kind: 'external',
      verifierAddress: matched.verifier,
      publicKey: matched.publicKey,
      passkeySignature: sig,
    });
    remaining.delete(buf2hex(matched.publicKey).toLowerCase());
  }

  return collected;
}

/**
 * Run the primary-passkey WebAuthn ceremony over an arbitrary 32-byte
 * challenge and return the assertion components, base64url-JSON-encoded.
 *
 * Shared by message and auth-entry signing. Because a Nido smart account
 * verifies P-256/WebAuthn assertions (not Ed25519), the "signature" the wallet
 * produces is the full WebAuthn assertion (authenticatorData + clientData +
 * P-256 signature) plus the signer public key — not a bare 64-byte Stellar
 * signature. A relying contract feeds these to the webauthn-verifier.
 */
async function passkeyAssertEnvelope(
  account: string,
  challenge32: Uint8Array,
  /** Extra fields for the envelope (`signAuthEntry`: the rule ids and
   *  revision the digest binds). */
  extra: Record<string, unknown> = {},
): Promise<string> {
  const cred = loadCredential(account);
  if (!cred) throw new Error(NO_DEVICE_PASSKEY);
  if (challenge32.byteLength !== 32) throw new Error('challenge must be 32 bytes');

  const challengeBuf = new ArrayBuffer(32);
  new Uint8Array(challengeBuf).set(challenge32);
  const assertion = (await navigator.credentials.get({
    publicKey: {
      challenge: challengeBuf,
      rpId: window.location.hostname,
      allowCredentials: [
        { id: cred.credentialId as unknown as Uint8Array<ArrayBuffer>, type: 'public-key' },
      ],
      userVerification: 'required',
      timeout: 60000,
    },
  })) as PublicKeyCredential | null;
  if (!assertion) throw new Error('Passkey signing was cancelled.');

  const response = assertion.response as AuthenticatorAssertionResponse;
  const sig = parseAssertionResponse({
    authenticatorData: response.authenticatorData,
    clientDataJSON: response.clientDataJSON,
    signature: response.signature,
  });

  const envelope = {
    type: 'nido-webauthn-assertion',
    publicKey: cred.publicKey,
    authenticatorData: bytesToHex(sig.authenticatorData),
    clientData: bytesToHex(sig.clientDataJson),
    signature: bytesToHex(sig.signature),
    ...extra,
  };
  return base64urlJson(envelope);
}

function bytesToHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

function bytesToBase64(b: Uint8Array): string {
  let bin = '';
  for (const x of b) bin += String.fromCharCode(x);
  return btoa(bin);
}

function base64urlJson(o: unknown): string {
  const json = JSON.stringify(o);
  // btoa over UTF-8-safe bytes, then URL-safe.
  const bytes = new TextEncoder().encode(json);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

/**
 * Sign an arbitrary message string with the primary passkey. The message is
 * hashed to a 32-byte challenge under a fixed, versioned message-signing domain
 * (see `deriveMessageChallenge`) so the resulting assertion can NEVER be
 * replayed as an on-chain transaction/auth authorization; returns the
 * base64url-JSON WebAuthn assertion envelope (see `passkeyAssertEnvelope`).
 */
export async function signMessageRaw(args: { account: string; message: string }): Promise<string> {
  const refused = proofMessageProblem(args.message);
  if (refused) throw new Error(refused);
  const digest = deriveMessageChallenge(args.message);
  return passkeyAssertEnvelope(args.account, digest);
}

/** The `type` of what `signAuthEntry` returns for a hybrid account
 *  (nidohq/nido#421): the account's finished credential signature. */
export const AUTH_PAYLOAD_ENVELOPE = 'nido-auth-payload';

/** The `nido-auth-payload` format's version (`v`), so it can change later
 *  without breaking dApps that read it. */
export const AUTH_PAYLOAD_VERSION = 1;

/**
 * Sign a Soroban auth-entry preimage for `account`, after the checks in
 * `reviewAuthEntry` and `authEntryExpiryProblem`. `authEntryXdr` is the base64
 * XDR of a `HashIdPreimageSorobanAuthorization`; we SHA-256 it to the
 * signature payload and apply the OZ v0.7 auth digest over the rules the
 * passkey signs under: one per context of the entry (`selectContextRules`, as
 * `signTransaction` does), scoped to that context's contract, else an
 * any-contract rule. What comes back is base64url JSON, by `type`:
 *
 * - `nido-webauthn-assertion` (a passkey-only account): the WebAuthn
 *   assertion (see `passkeyAssertEnvelope`), plus `ruleIds` (one per context,
 *   root first, sub-calls depth first), `revision` (decimal string) and
 *   `verifier` (the passkey's WebAuthn verifier, the signer's address in the
 *   AuthPayload). The caller builds the AuthPayload with exactly those, or the
 *   digest the contract recomputes won't match this signature.
 * - `nido-auth-payload` (a hybrid account, passkey + ML-DSA key), with
 *   `v` (`AUTH_PAYLOAD_VERSION`): `authPayload` is the base64 XDR of the finished AuthPayload ScVal, with
 *   both signatures and the rule ids already bound. The caller sets it as the
 *   entry's `credentials.address.signature` as is. One prompt gives both: the
 *   passkey's assertion and the PRF output the ML-DSA key derives from, as in
 *   `signTransaction`. About 5.3 KB larger than the passkey-only envelope.
 *
 * With `format: 'scval'` (SEP-43's `signAuthEntry`, which `@nidohq/wallet-sdk`
 * asks for), the result is instead the base64 XDR of the finished
 * AuthPayload `SCVal` for either account, to set as the entry's
 * `credentials.address.signature` as is: what a transaction Nido signs
 * carries (`injectPasskeySignature`, or the hybrid payload above).
 */
export async function signAuthEntryXdr(args: {
  account: string;
  authEntryXdr: string;
  format?: 'envelope' | 'scval';
}): Promise<string> {
  const { hash } = await import('@stellar/stellar-sdk');
  const cred = loadCredential(args.account);
  if (!cred) throw new Error(NO_DEVICE_PASSKEY);
  // The same checks the review ran, enforced here: a Soroban authorization
  // for this network, with a tree a dApp may ask for, expiring soon.
  const checked = reviewAuthEntry(args.authEntryXdr, args.account, NETWORK_PASSPHRASE);
  if (!checked.ok) throw new Error(checked.reason);
  const ledger = await latestLedgerSequence();
  const expiry = authEntryExpiryProblem(checked.review.expirationLedger, ledger);
  if (expiry) throw new Error(expiry);
  const preimage = xdr.HashIdPreimage.fromXDR(args.authEntryXdr, 'base64');
  // The classic preimage or CAP-71's address-bound one (bound to this
  // account); reviewAuthEntry refused every other preimage type above.
  const authorization = xdr.HashIdPreimage.fromXdr(args.authEntryXdr, 'base64');
  const invocation =
    authorization.type === 'envelopeTypeSorobanAuthorization'
      ? authorization.sorobanAuthorization.invocation
      : authorization.type === 'envelopeTypeSorobanAuthorizationWithAddress'
        ? authorization.sorobanAuthorizationWithAddress.invocation
        : null;
  if (!invocation) throw new Error("This isn't a Soroban authorization entry, so Nido won't sign it.");

  // The rule each context signs under, as signTransaction chooses them
  // (selectContextRules): one scoped to the context's contract, else an
  // any-contract rule. It refuses a call on the account itself, a contract no
  // rule covers, and rules needing different approvals, all before any
  // prompt. A recovered account's passkey lives in a later rule, so nothing
  // here assumes rule 0.
  const signing = selectContextRules(
    await readAccountConfiguration(args.account),
    args.account,
    cred.publicKey,
    authContexts(invocation),
    ledger,
  );
  if (!signing) {
    throw new Error('This passkey is not registered on any authorization rule of the account.');
  }
  const ruleIds = signing.ruleIds;
  // A hybrid rule's other signer is this passkey's derived ML-DSA key.
  const cosigner = await mainKeyCosigner(args.account, signing.rules[0]!.signers, cred.publicKey);
  // One passkey signature can't satisfy a rule that needs more (issue #87):
  // say so before the prompt instead of returning a signature the account
  // refuses.
  if (!cosigner) {
    for (const rule of signing.rules) {
      const info = await ruleAuthInfo(args.account, rule);
      const required = requiredSignatureCount(info);
      if (required > 1) throw new Error(nOfNHelp(required, info.externalSigners.length + info.delegatedCount));
    }
  }

  const signaturePayload = new Uint8Array(hash(preimage.toXDR()));
  const scheme = await perch.authDigestScheme({
    account: args.account,
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK_PASSPHRASE,
  });
  const digest = new Uint8Array(computeAuthDigest(args.account, signaturePayload, ruleIds, scheme));
  if (!cosigner && args.format === 'scval') {
    const { signature } = await runIdentifiedAssertionCeremony(digest, cred.credentialId, {});
    return buildAuthPayloadScVal({
      contextRuleIds: ruleIds,
      signers: [
        { kind: 'external', verifierAddress: signing.verifier, publicKey: hex2buf(cred.publicKey), passkeySignature: signature },
      ],
    }).toXdr('base64');
  }
  if (!cosigner) {
    return passkeyAssertEnvelope(args.account, digest, {
      ruleIds,
      revision: signing.revision.toString(),
      verifier: signing.verifier,
    });
  }

  // Hybrid rule: the passkey and its derived ML-DSA key, from one prompt.
  const { signature, prfOutput } = await runIdentifiedAssertionCeremony(digest, cred.credentialId, {
    prfSalt: cosigner.derivation.prfSalt,
    hints: otherDeviceHint(args.account),
  });
  const authPayload = perch.buildAuthPayload({ account: args.account, revision: signing.revision, ruleIds }, [
    {
      signer: { kind: 'external', verifier: signing.verifier, key: hex2buf(cred.publicKey) },
      signature: webAuthnSigDataBytes(signature),
    },
    cosigner.sign(args.account, prfOutput, digest),
  ]);
  if (args.format === 'scval') return bytesToBase64(authPayload);
  return base64urlJson({ type: AUTH_PAYLOAD_ENVELOPE, v: AUTH_PAYLOAD_VERSION, authPayload: bytesToBase64(authPayload) });
}
