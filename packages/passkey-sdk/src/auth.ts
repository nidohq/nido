import {
  buildAuthorizationEntryPreimage,
  hash,
  xdr,
  rpc,
  Operation,
  StrKey,
  Transaction,
} from "@stellar/stellar-sdk";
import { derToCompact } from "./signature.js";
import { ruleIdsXdr, signingDigest } from "@stellar-registry/perch";
import { buildAuthPayloadScVal } from "./multiSigner.js";
import type { SignerSignature } from "./multiSigner.js";
import type { PasskeySignature } from "./types.js";

/** How many ledgers a signed account authorization stays valid after the
 *  ledger it is built at (20 ledgers, about 100 seconds): long enough for the
 *  passkey prompt, the enforce simulation and the submit, and short enough
 *  that a copy of the signed entry is soon useless. The window counts from
 *  the simulation the signature is built from, so it must also cover the
 *  passkey prompt, whose WebAuthn timeout is 60 s (about 12 ledgers at ~5 s
 *  per ledger). A ceremony with more than one prompt gets 12 more ledgers
 *  for each further prompt (`ceremonyExpirationOffset`). This is the single source
 *  of truth: `buildAuthHash` and every injector below default to it, and it
 *  is exported so callers pass the SAME value to the hash builder and the
 *  injector — a mismatch makes `__check_auth` recompute a different digest
 *  and reject the signature. */
export const DEFAULT_EXPIRATION_OFFSET = 20;

/** The longest validity any caller may ask for: 120 ledgers, about ten
 *  minutes. A larger offset is clamped to it (`expirationOffset`). */
export const MAX_EXPIRATION_OFFSET = 120;

/** The offset a signature is actually given for `requested` ledgers
 *  (default {@link DEFAULT_EXPIRATION_OFFSET}, also used when `requested` is
 *  not a positive whole number), clamped to at most
 *  {@link MAX_EXPIRATION_OFFSET}. `buildAuthHash` and the injectors both
 *  apply it, so they always agree on the expiration they bind. */
export function expirationOffset(requested: number = DEFAULT_EXPIRATION_OFFSET): number {
  if (!Number.isInteger(requested) || requested < 1) return DEFAULT_EXPIRATION_OFFSET;
  return Math.min(requested, MAX_EXPIRATION_OFFSET);
}

/** One passkey prompt's WebAuthn timeout (60 s) in ledgers of about 5 s. */
const PROMPT_TIMEOUT_LEDGERS = 12;

/** The offset for a ceremony of `prompts` passkey prompts in a row, all
 *  counted from the same simulation: {@link DEFAULT_EXPIRATION_OFFSET} for
 *  one prompt, plus one prompt timeout for each further prompt, clamped to
 *  {@link MAX_EXPIRATION_OFFSET}. A count that is not a number of at least 1
 *  is taken as 1. */
export function ceremonyExpirationOffset(prompts: number): number {
  const further = Number.isFinite(prompts) && prompts >= 1 ? Math.floor(prompts) - 1 : 0;
  return expirationOffset(DEFAULT_EXPIRATION_OFFSET + PROMPT_TIMEOUT_LEDGERS * further);
}

/**
 * Compute the Soroban signature_payload — sha256 of the HashIdPreimage that
 * binds the auth invocation, nonce, expiration ledger, and network. This is
 * what the host hands to `__check_auth` as the first argument.
 *
 * NOTE: in OZ v0.7+ smart accounts the *signed* digest is one step further —
 * see `computeAuthDigest`. The WebAuthn ceremony should sign that, not this.
 *
 * @param authEntry - The SorobanAuthorizationEntry from simulation
 * @param networkPassphrase - Stellar network passphrase
 * @param lastLedger - Current ledger sequence number
 * @param expirationLedgerOffset - How many ledgers the signature is valid for
 *                                 (default 20 ≈ 100s, at most 120: `expirationOffset`)
 */
export function buildAuthHash(
  authEntry: xdr.SorobanAuthorizationEntry,
  networkPassphrase: string,
  lastLedger: number,
  expirationLedgerOffset?: number,
): Buffer {
  const expirationLedger = lastLedger + expirationOffset(expirationLedgerOffset);
  return buildAuthHashAt(authEntry, networkPassphrase, expirationLedger);
}

/**
 * Like {@link buildAuthHash}, but takes the ABSOLUTE signature-expiration
 * ledger instead of a relative offset.
 *
 * Multi-party flows (recovery completion) require every participant — the
 * originator who stores the parent auth-digest, each friend who signs over it,
 * and the chain that recomputes it from the submitted entry — to feed the
 * IDENTICAL `signatureExpirationLedger` into the preimage. A relative offset
 * resolved against each party's own live `getLatestLedger` diverges; one
 * canonical absolute ledger does not. Use this in those flows.
 */
export function buildAuthHashAt(
  authEntry: xdr.SorobanAuthorizationEntry,
  networkPassphrase: string,
  signatureExpirationLedger: number,
): Buffer {
  // The SDK's preimage for the entry's credential type: for `address`
  // credentials the `ENVELOPE_TYPE_SOROBAN_AUTHORIZATION` preimage (network id,
  // nonce, expiration, root invocation), byte for byte what this built by hand
  // before stellar-sdk 17; for `addressV2` / `addressWithDelegates`, the
  // address-bound preimage CAP-71 defines.
  const preimage = buildAuthorizationEntryPreimage(
    authEntry,
    signatureExpirationLedger,
    networkPassphrase,
  );
  return Buffer.from(hash(preimage.toXdr()));
}

/** The external-signer authorization scheme an account reports as its
 *  `capabilities().auth_digest`. `addr_oz_v1` binds the account's own address
 *  into the signed payload (the redeployed accounts); `oz_rule_ids` is the
 *  earlier scheme that omits it (accounts minted before the redeploy). Read it
 *  per account with `authDigestScheme` and pass it to {@link computeAuthDigest}
 *  so each account is signed in its own dialect. */
export type AuthDigestScheme = "addr_oz_v1" | "oz_rule_ids";

/**
 * Compute the OZ v0.7+ auth digest the smart `account`'s `__check_auth` will
 * verify each signer's signature against, in the account's own `scheme`:
 *
 * - `addr_oz_v1` (the redeployed accounts): the account folds its own address
 *   into the host payload before OZ layers the context rule ids on top, so a
 *   signature cannot be replayed on another account that shares an External key
 *   and rule ids (perch-js `signingDigest`):
 *
 *       bound       = sha256(AUTH_ADDR_DOMAIN || account_id || signature_payload)
 *       auth_digest = sha256(bound || context_rule_ids.to_xdr())
 *
 * - `oz_rule_ids` (accounts minted before the redeploy): no address binding —
 *   `auth_digest = sha256(signature_payload || context_rule_ids.to_xdr())`.
 *   perch-js no longer produces it, so it is computed here.
 *
 * Signing in the wrong dialect makes `__check_auth` reject the signature, so a
 * caller must read the account's scheme (`authDigestScheme`) and pass it. The
 * WebAuthn challenge MUST be this digest, not the bare `signature_payload`.
 *
 * `account` is the smart account's C-address (whose `__check_auth` runs).
 * `signaturePayload` is the 32-byte result from `buildAuthHash`.
 * `contextRuleIds` is the same array passed to `injectPasskeySignature`'s
 *   `contextRuleIds` parameter: one selected rule per authorization context.
 *   There is no default; select the rule (perch-js `selectRules`), since ids
 *   move when a document replaces a rule.
 * `scheme` defaults to `addr_oz_v1` (the redeployed accounts); pass the account's
 *   actual scheme for an account minted before the redeploy.
 */
export function computeAuthDigest(
  account: string,
  signaturePayload: Uint8Array,
  contextRuleIds: readonly number[],
  scheme: AuthDigestScheme = "addr_oz_v1",
): Buffer {
  if (!StrKey.isValidContract(account)) {
    throw new Error(`computeAuthDigest: account must be a contract address, got "${account}"`);
  }
  if (scheme === "addr_oz_v1") {
    return Buffer.from(signingDigest(account, signaturePayload, contextRuleIds));
  }
  if (signaturePayload.length !== 32) {
    throw new Error("computeAuthDigest: signature payload must be 32 bytes");
  }
  return Buffer.from(hash(Buffer.concat([signaturePayload, ruleIdsXdr(contextRuleIds)])));
}

/**
 * Extract the first Soroban auth entry from a simulation result.
 */
export function getAuthEntry(
  simulation: rpc.Api.SimulateTransactionSuccessResponse,
): xdr.SorobanAuthorizationEntry {
  const auth = simulation.result?.auth;
  if (!auth || auth.length === 0) {
    throw new Error("No authorization entries in simulation result");
  }
  return auth[0];
}

/**
 * Parse a WebAuthn assertion response into the components needed for Soroban auth.
 *
 * @param assertionResponse - The response from `navigator.credentials.get()`
 */
export function parseAssertionResponse(assertionResponse: {
  authenticatorData: ArrayBuffer;
  clientDataJSON: ArrayBuffer;
  signature: ArrayBuffer;
}): PasskeySignature {
  return {
    authenticatorData: new Uint8Array(assertionResponse.authenticatorData),
    clientDataJson: new Uint8Array(assertionResponse.clientDataJSON),
    signature: derToCompact(new Uint8Array(assertionResponse.signature)),
  };
}

/**
 * Inject a passkey signature into a transaction's Soroban auth credentials.
 *
 * Emits the OZ v0.7+ `AuthPayload { signers, context_rule_ids }` struct.
 * Pre-v0.7 contracts (raw `Signatures(Map<Signer, Bytes>)` tuple struct,
 * signing the raw signature_payload with no rule-id binding) are not
 * supported — they need to be migrated to a v0.7 factory + account.
 *
 * @param transaction - The assembled transaction from simulation
 * @param passkeySignature - Parsed passkey signature components
 * @param verifierAddress - Address of the WebAuthn verifier contract
 * @param publicKey - 65-byte uncompressed P-256 public key
 * @param lastLedger - Current ledger sequence number
 * @param expirationLedgerOffset - How many ledgers the signature is valid for
 *                                 (`undefined`: 20 ≈ 100s; at most 120)
 * @param contextRuleIds - Context-rule IDs authorizing each auth context (index-aligned),
 *                        as selected for this account (no default: ids move).
 */
export function injectPasskeySignature(
  transaction: Transaction,
  passkeySignature: PasskeySignature,
  verifierAddress: string,
  publicKey: Uint8Array,
  lastLedger: number,
  expirationLedgerOffset: number | undefined,
  contextRuleIds: readonly number[],
): Transaction {
  return injectSignedAuthPayload(
    transaction,
    [{ kind: "external", verifierAddress, publicKey, passkeySignature }],
    lastLedger,
    expirationLedgerOffset,
    contextRuleIds,
  );
}

/**
 * Inject a (possibly multi-signer) `AuthPayload` into a transaction's first
 * Soroban auth entry. Generalization of {@link injectPasskeySignature} for
 * rules that need SEVERAL signatures in one ceremony — e.g. a policy-less
 * multi-signer default rule, which OZ treats as N-of-N (issue #87), or an
 * M-of-N simple-threshold rule with M > 1.
 *
 * Every `external` signer's `passkeySignature` must be an assertion over the
 * SAME auth digest (`computeAuthDigest(account, signature_payload, contextRuleIds)`),
 * since the contract verifies each map entry against that one digest.
 */
export function injectSignedAuthPayload(
  transaction: Transaction,
  signers: readonly SignerSignature[],
  lastLedger: number,
  expirationLedgerOffset: number | undefined,
  contextRuleIds: readonly number[],
): Transaction {
  return setAuthPayload(
    transaction,
    buildAuthPayloadScVal({ contextRuleIds, signers }),
    lastLedger,
    expirationLedgerOffset,
  );
}

/**
 * Inject a complete `AuthPayload`, as the `ScVal` XDR perch-js's
 * `buildAuthPayload` (or `applyDocument`'s `submit`) produces, into a
 * transaction's first Soroban auth entry, with the expiration its signature
 * payload was computed for.
 */
export function injectAuthPayloadXdr(
  transaction: Transaction,
  authPayloadXdr: Uint8Array,
  lastLedger: number,
  expirationLedgerOffset: number | undefined,
): Transaction {
  return setAuthPayload(
    transaction,
    xdr.ScVal.fromXdr(authPayloadXdr),
    lastLedger,
    expirationLedgerOffset,
  );
}

function setAuthPayload(
  transaction: Transaction,
  payload: xdr.ScVal,
  lastLedger: number,
  expirationLedgerOffset: number | undefined,
): Transaction {
  const op = transaction.operations[0] as Operation.InvokeHostFunction | undefined;
  if (!op?.auth || op.auth.length === 0) {
    throw new Error("No authorization entries in transaction");
  }
  const original = op.auth[0]!;
  const credentials = withSignature(
    original.credentials,
    lastLedger + expirationOffset(expirationLedgerOffset),
    payload,
  );
  return withFirstAuthEntry(
    transaction,
    new xdr.SorobanAuthorizationEntry({ credentials, rootInvocation: original.rootInvocation }),
  );
}

/** `credentials` with its expiration and signature set. */
function withSignature(
  credentials: xdr.SorobanCredentials,
  signatureExpirationLedger: number,
  signature: xdr.ScVal,
): xdr.SorobanCredentials {
  const signed = (c: xdr.SorobanAddressCredentials) =>
    new xdr.SorobanAddressCredentials({
      address: c.address,
      nonce: c.nonce,
      signatureExpirationLedger,
      signature,
    });
  switch (credentials.type) {
    case "sorobanCredentialsAddress":
      return xdr.SorobanCredentials.sorobanCredentialsAddress(signed(credentials.address));
    case "sorobanCredentialsAddressV2":
      return xdr.SorobanCredentials.sorobanCredentialsAddressV2(signed(credentials.addressV2));
    default:
      throw new Error(`Cannot sign an authorization entry with ${credentials.type} credentials`);
  }
}

/**
 * `transaction` with its first operation's first authorization entry replaced
 * by `entry`. stellar-sdk 17 transactions are immutable and serialize from
 * their own XDR (as does `TransactionBuilder.cloneFrom`), so the entry has to
 * go into a rebuilt transaction: replacing `operations[0].auth[0]` would
 * leave the signature out of what is submitted.
 */
export function withFirstAuthEntry(
  transaction: Transaction,
  entry: xdr.SorobanAuthorizationEntry,
): Transaction {
  const envelope = xdr.expectUnionVariant(transaction.toEnvelope(), "envelopeTypeTx").v1;
  const tx = envelope.tx;
  const [first, ...rest] = tx.operations;
  if (!first) throw new Error("No operations in transaction");
  const invoke = xdr.expectUnionVariant(first.body, "invokeHostFunction").invokeHostFunctionOp;
  if (invoke.auth.length === 0) throw new Error("No authorization entries in transaction");
  const operation = new xdr.Operation({
    sourceAccount: first.sourceAccount,
    body: xdr.OperationBody.invokeHostFunction(
      new xdr.InvokeHostFunctionOp({
        hostFunction: invoke.hostFunction,
        auth: [entry, ...invoke.auth.slice(1)],
      }),
    ),
  });
  const rebuilt = new xdr.Transaction({
    sourceAccount: tx.sourceAccount,
    fee: tx.fee,
    seqNum: tx.seqNum,
    cond: tx.cond,
    memo: tx.memo,
    operations: [operation, ...rest],
    ext: tx.ext,
  });
  return new Transaction(
    xdr.TransactionEnvelope.envelopeTypeTx(
      new xdr.TransactionV1Envelope({ tx: rebuilt, signatures: envelope.signatures }),
    ),
    transaction.networkPassphrase,
  );
}

/**
 * A copy of the invoke-host-function `operation` with no authorization
 * entries, for re-simulating in recording mode. stellar-sdk 17 XDR values are
 * immutable, so this builds a new operation rather than clearing `auth` in
 * place.
 */
export function operationWithoutAuth(operation: xdr.Operation): xdr.Operation {
  const invoke = xdr.expectUnionVariant(operation.body, "invokeHostFunction").invokeHostFunctionOp;
  return new xdr.Operation({
    sourceAccount: operation.sourceAccount,
    body: xdr.OperationBody.invokeHostFunction(
      new xdr.InvokeHostFunctionOp({ hostFunction: invoke.hostFunction, auth: [] }),
    ),
  });
}

/**
 * The address an authorization entry's credentials authorize for, for
 * `address` and `addressV2` credentials (CAP-71's address-bound variant,
 * which simulation records on networks past protocol 27), or `null` for any
 * other credentials.
 */
export function credentialAddress(entry: xdr.SorobanAuthorizationEntry): xdr.ScAddress | null {
  const c = entry.credentials;
  switch (c.type) {
    case "sorobanCredentialsAddress":
      return c.address.address;
    case "sorobanCredentialsAddressV2":
      return c.addressV2.address;
    default:
      return null;
  }
}
