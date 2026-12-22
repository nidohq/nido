/**
 * What Nido accepts through `submitOperations`, checked before anything is
 * signed. The same functions run in the dApp's SDK (so a malformed request
 * gets its answer without a window) and in the signing window, whose answer
 * is the one that counts.
 *
 * Nido submits the call from the account's fee account F, a G account, so a
 * request must never make F do more than pay for one contract call:
 *
 * - exactly one operation, an `InvokeHostFunction` calling a contract, with
 *   no source of its own and no authorization entries (the wallet makes the
 *   account's entry itself, so an entry the dApp attached, and above all one
 *   with source-account credentials that would act as F, is refused);
 * - classic operations, deployments and uploads are refused (`-5`), and so
 *   are standalone `ExtendFootprintTTL` / `RestoreFootprint`: their footprint
 *   belongs to the transaction, not the operation. Archived entries the call
 *   itself needs are restored by the same transaction, from the wallet's own
 *   simulation;
 * - once the wallet has simulated the call from F, the simulation must ask
 *   for exactly one authorization entry, the account's address credential,
 *   whose root invocation is the operation's call, and no source-account
 *   entry ({@link checkSimulatedAuth});
 * - the transaction's fee is capped ({@link checkFee}).
 */

import { Address, StrKey, xdr } from '@stellar/stellar-sdk';
import { ErrorCode, walletError, type WalletError } from './errors.js';

/** The most Nido's fee account pays for one transaction it submits for a
 *  dApp, in stroops (1 XLM): inclusion fee and resource fee together,
 *  including any restore the call needs. */
export const MAX_TRANSACTION_FEE = 10_000_000n;

/** The longest `requestId` a dApp may give. */
export const REQUEST_ID_MAX_LENGTH = 128;

/** A `submitOperations` request as the dApp passes it. */
export interface OperationsRequest {
  operations: unknown;
  networkPassphrase?: string;
  address?: string;
  memo?: string;
  preconditions?: string;
  requestId?: string;
}

/** What the request is checked against. */
export interface OperationsContext {
  /** The account of the request (the connected C address). */
  account: string;
  /** The network the wallet is on. */
  networkPassphrase: string;
  /** Now, in Unix seconds, for time bounds. */
  nowSeconds: number;
}

/** A request that passed: the call to submit. */
export interface CheckedOperation {
  /** The contract call, which the account's authorization will sign. */
  call: xdr.InvokeContractArgs;
  /** The upper ledger bound the dApp set (exclusive), if any: the signed
   *  authorization must expire before it, and the transaction carries it. */
  maxLedger?: number;
}

export type CheckResult = { ok: true; checked: CheckedOperation } | { ok: false; error: WalletError };

const invalid = (reason: Parameters<typeof walletError>[1], message: string): CheckResult => ({
  ok: false,
  error: walletError(ErrorCode.INVALID_REQUEST, reason, message),
});
const unsupported = (reason: Parameters<typeof walletError>[1], message: string): CheckResult => ({
  ok: false,
  error: walletError(ErrorCode.UNSUPPORTED, reason, message),
});

/** Why `requestId` is refused, or `undefined` when it is 1 to 128 characters. */
export function requestIdProblem(requestId: unknown): WalletError | undefined {
  if (typeof requestId === 'string' && requestId.length >= 1 && requestId.length <= REQUEST_ID_MAX_LENGTH) {
    return undefined;
  }
  return walletError(
    ErrorCode.INVALID_REQUEST,
    'invalid-request-id',
    `A requestId must be a string of 1 to ${REQUEST_ID_MAX_LENGTH} characters.`,
  );
}

function decode<T>(parse: () => T): T | null {
  try {
    return parse();
  } catch {
    return null;
  }
}

/** Why an operation that is not a contract call is refused. */
function nonInvokeProblem(type: xdr.OperationBody['type']): CheckResult {
  if (type === 'extendFootprintTtl' || type === 'restoreFootprint') {
    return unsupported(
      'footprint-operation',
      'Nido does not submit a standalone ExtendFootprintTTL or RestoreFootprint operation: its footprint ' +
        'belongs to the transaction, not the operation. Archived entries a contract call needs are restored ' +
        'by that call itself.',
    );
  }
  return unsupported(
    'classic-operation',
    'Nido accounts are contract accounts, so they cannot run classic Stellar operations. To move a token, ' +
      "call its contract's transfer function instead.",
  );
}

/** The time and ledger bounds of `preconditions`, as Nido can keep them. */
function boundsOf(preconditions: xdr.Preconditions, nowSeconds: number): { maxLedger?: number } | CheckResult {
  if (preconditions.type === 'precondNone') return {};
  const time = preconditions.type === 'precondTime' ? preconditions.timeBounds : preconditions.v2.timeBounds;
  const v2 = preconditions.type === 'precondV2' ? preconditions.v2 : null;
  if (v2 && (v2.minSeqNum !== null || v2.minSeqAge !== 0n || v2.minSeqLedgerGap !== 0 || v2.extraSigners.length > 0)) {
    return unsupported(
      'precondition-unsupported',
      'Nido chooses the transaction source and its sequence, so it cannot keep sequence-number or extra-signer preconditions.',
    );
  }
  if (time) {
    if (time.maxTime !== 0n && time.maxTime <= BigInt(nowSeconds)) {
      return invalid('preconditions-expired', 'The time bounds of this request have already passed.');
    }
    if (time.minTime > BigInt(nowSeconds)) {
      return unsupported('precondition-unsupported', 'Nido submits a request at once, so it cannot keep a time bound that has not started yet.');
    }
    if (time.maxTime !== 0n) {
      return unsupported(
        'precondition-unsupported',
        "An upper time bound cannot bind the account's signed authorization, which could be used in another " +
          'transaction. Give an upper ledger bound instead.',
      );
    }
  }
  const ledgers = v2?.ledgerBounds ?? null;
  if (ledgers && ledgers.minLedger !== 0) {
    return unsupported('precondition-unsupported', 'Nido submits a request at once, so it cannot keep a lower ledger bound.');
  }
  return ledgers && ledgers.maxLedger !== 0 ? { maxLedger: ledgers.maxLedger } : {};
}

/**
 * Check a `submitOperations` request against `ctx`, before anything is
 * simulated or signed. Every refusal is the SEP-43 error the dApp gets:
 * `-3` for a request to fix, `-5` for one Nido does not take.
 */
export function checkOperationsRequest(req: OperationsRequest, ctx: OperationsContext): CheckResult {
  const ops = req.operations;
  if (!Array.isArray(ops) || ops.length === 0) {
    return invalid('no-operations', 'submitOperations needs a list of one base64-encoded Operation XDR.');
  }
  if (!ops.every((o): o is string => typeof o === 'string')) {
    return invalid('malformed-operation', 'Each operation must be a base64-encoded Operation XDR string.');
  }
  const parsed = ops.map((o) => decode(() => xdr.Operation.fromXdr(o, 'base64')));
  if (parsed.some((op) => op === null)) {
    return invalid('malformed-operation', 'An operation is not a readable base64-encoded Operation XDR.');
  }
  if (ops.length > 1) {
    return unsupported('multiple-operations', 'Nido submits one contract call per request. Send each call as its own request.');
  }
  const op = parsed[0]!;
  if (op.sourceAccount !== null) {
    return invalid(
      'operation-source',
      'The operation has a source account. Leave it out: Nido chooses the transaction source and authorizes the call as your account.',
    );
  }
  const body = op.body;
  if (body.type !== 'invokeHostFunction') return nonInvokeProblem(body.type);
  const invoke = body.invokeHostFunctionOp;
  if (invoke.hostFunction.type !== 'hostFunctionTypeInvokeContract') {
    return unsupported('unsupported-host-function', 'Nido submits contract calls only, not contract deployments or Wasm uploads.');
  }
  if (invoke.auth.some((e) => e.credentials.type === 'sorobanCredentialsSourceAccount')) {
    return invalid(
      'source-account-credentials',
      "The operation carries a source-account authorization entry, which would act as the transaction's source. " +
        'Leave authorization entries out: Nido makes the account\'s own.',
    );
  }
  if (invoke.auth.length > 0) {
    return invalid('operation-auth', "Leave the operation's authorization entries out: Nido makes and signs the account's own.");
  }
  if (req.address !== undefined && req.address !== ctx.account) {
    return invalid('address-mismatch', 'This request is for a different account than the one connected to Nido.');
  }
  if (req.networkPassphrase !== undefined && req.networkPassphrase !== ctx.networkPassphrase) {
    return invalid('network-mismatch', 'This request is for a different Stellar network than the wallet.');
  }
  if (req.memo !== undefined) {
    const memo = decode(() => xdr.Memo.fromXdr(req.memo!, 'base64'));
    if (!memo) return invalid('malformed-memo', 'The memo is not a readable base64-encoded Memo XDR.');
    if (memo.type !== 'memoNone') {
      return invalid('memo-not-allowed', 'A transaction with a contract call cannot carry a memo.');
    }
  }
  let maxLedger: number | undefined;
  if (req.preconditions !== undefined) {
    const pre = decode(() => xdr.Preconditions.fromXdr(req.preconditions!, 'base64'));
    if (!pre) return invalid('malformed-preconditions', 'The preconditions are not a readable base64-encoded Preconditions XDR.');
    const bounds = boundsOf(pre, ctx.nowSeconds);
    if ('ok' in bounds) return bounds;
    maxLedger = bounds.maxLedger;
  }
  if (req.requestId !== undefined) {
    const problem = requestIdProblem(req.requestId);
    if (problem) return { ok: false, error: problem };
  }
  return { ok: true, checked: maxLedger === undefined ? { call: invoke.hostFunction.invokeContract } : { call: invoke.hostFunction.invokeContract, maxLedger } };
}

/** The address an entry's address credentials name, or `null` for
 *  source-account credentials. */
function credentialsAddress(entry: xdr.SorobanAuthorizationEntry): string | null {
  const c = entry.credentials;
  switch (c.type) {
    case 'sorobanCredentialsSourceAccount':
      return null;
    case 'sorobanCredentialsAddress':
      return Address.fromScAddress(c.address.address).toString();
    case 'sorobanCredentialsAddressV2':
      return Address.fromScAddress(c.addressV2.address).toString();
    case 'sorobanCredentialsAddressWithDelegates':
      return Address.fromScAddress(c.addressWithDelegates.addressCredentials.address).toString();
  }
}

/**
 * Why the authorization the wallet's simulation (from F, in recording mode,
 * root authorization only) asked for is refused, or `undefined` when it is
 * exactly one entry, `account`'s address credential, whose root invocation
 * is `call` itself.
 */
export function checkSimulatedAuth(
  entries: readonly xdr.SorobanAuthorizationEntry[],
  call: xdr.InvokeContractArgs,
  account: string,
): WalletError | undefined {
  if (entries.some((e) => e.credentials.type === 'sorobanCredentialsSourceAccount')) {
    return walletError(
      ErrorCode.UNSUPPORTED,
      'source-account-authorization',
      "This call needs the transaction source's own authorization, which Nido's fee account never gives.",
    );
  }
  if (entries.length === 0) {
    return walletError(
      ErrorCode.UNSUPPORTED,
      'no-account-authorization',
      "This call needs no authorization from your account, so there is nothing for Nido to sign. Submit it from the app's own account.",
    );
  }
  if (entries.length > 1 || credentialsAddress(entries[0]!) !== account) {
    return walletError(
      ErrorCode.UNSUPPORTED,
      'foreign-authorization',
      'This call needs authorization from another account as well as yours. Build the transaction yourself and ' +
        "get your account's authorization with signAuthEntry.",
    );
  }
  if (entries[0]!.credentials.type === 'sorobanCredentialsAddressWithDelegates') {
    return walletError(ErrorCode.UNSUPPORTED, 'foreign-authorization', 'Nido does not sign authorization entries with delegates.');
  }
  const root = entries[0]!.rootInvocation.function;
  const sameCall =
    root.type === 'sorobanAuthorizedFunctionTypeContractFn' && root.contractFn.toXdr('base64') === call.toXdr('base64');
  if (!sameCall) {
    return walletError(
      ErrorCode.UNSUPPORTED,
      'non-root-authorization',
      'Nido signs an authorization only when its root is the call itself. Build the transaction yourself and ' +
        "get your account's authorization with signAuthEntry.",
    );
  }
  return undefined;
}

/** Why a transaction fee of `fee` stroops is refused, or `undefined` when it
 *  is at most `max`. */
export function checkFee(fee: bigint, max: bigint = MAX_TRANSACTION_FEE): WalletError | undefined {
  if (fee <= max) return undefined;
  return walletError(
    ErrorCode.UNSUPPORTED,
    'fee-limit',
    `This call's network fee (${formatStroops(fee)} XLM) is more than Nido pays for one transaction ` +
      `(${formatStroops(max)} XLM), so nothing was sent.`,
  );
}

/** `stroops` in XLM, with no trailing zeros. */
export function formatStroops(stroops: bigint): string {
  const whole = stroops / 10_000_000n;
  const frac = (stroops % 10_000_000n).toString().padStart(7, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
}

/** Whether `address` is a contract (`C…`) address. */
export function isContractAddress(address: unknown): address is string {
  return typeof address === 'string' && StrKey.isValidContract(address);
}
