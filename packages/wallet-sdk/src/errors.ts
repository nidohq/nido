/**
 * SEP-43's error shape, with the reason a Nido answer carries.
 *
 * `code` is one of SEP-43's six codes. `ext[0]` is always `nido:<reason>`, a
 * stable token a dApp can branch on (two `-5` answers, say, need different
 * handling); later `ext` items add detail, such as the developer guide's URL.
 * `message` is written for the person using the dApp.
 */

export interface WalletError {
  message: string;
  code: number;
  ext?: string[];
}

/** SEP-43's error codes. */
export const ErrorCode = {
  /** The wallet's own logic failed. */
  INTERNAL: -1,
  /** An external service (Soroban RPC) answered with an error. */
  EXTERNAL_SERVICE: -2,
  /** The dApp's request is invalid. */
  INVALID_REQUEST: -3,
  /** The user turned the request down. */
  USER_REJECTED: -4,
  /** Not offered for this account, or not this operation or option. */
  UNSUPPORTED: -5,
  /** The wallet cannot answer for this `requestId`. */
  UNKNOWN_REQUEST: -6,
} as const;

/** Where a dApp developer learns how to integrate with Nido accounts. */
export const DEVELOPER_GUIDE_URL = 'https://nido.fyi/developers';

/** Every reason a Nido answer can carry, as `ext[0]` (`nido:<reason>`). */
export type ErrorReason =
  // signTransaction / signMessage on a contract account
  | 'contract-account-source'
  | 'sign-message-unsupported'
  // submitOperations: the request itself
  | 'no-operations'
  | 'malformed-operation'
  | 'multiple-operations'
  | 'operation-source'
  | 'classic-operation'
  | 'footprint-operation'
  | 'unsupported-host-function'
  | 'operation-auth'
  | 'source-account-credentials'
  | 'address-mismatch'
  | 'network-mismatch'
  | 'malformed-memo'
  | 'memo-not-allowed'
  | 'malformed-preconditions'
  | 'precondition-unsupported'
  | 'preconditions-expired'
  | 'invalid-request-id'
  | 'duplicate-request-id'
  | 'request-in-progress'
  | 'approval-pending'
  | 'not-connected'
  // submitOperations: what the wallet's simulation of the call found
  | 'no-account-authorization'
  | 'foreign-authorization'
  | 'non-root-authorization'
  | 'source-account-authorization'
  | 'forbidden-invocation'
  | 'simulation-failed'
  | 'restore-unavailable'
  | 'fee-limit'
  | 'fee-account-required'
  | 'preconditions-too-narrow'
  // the window, the transport and the network
  | 'user-rejected'
  | 'account-switch-requested'
  | 'window-closed'
  | 'popup-blocked'
  | 'timeout'
  | 'dapp-unreachable'
  | 'wallet-error'
  | 'storage-unavailable'
  | 'rpc-unavailable'
  | 'unknown-request'
  | 'outcome-unknown';

/** A Nido error: `code`, `message`, and `nido:<reason>` then `more` as `ext`. */
export function walletError(code: number, reason: ErrorReason, message: string, more: string[] = []): WalletError {
  return { code, message, ext: [`nido:${reason}`, ...more] };
}

/** The `nido:` reason `error` carries, or `undefined` for one without. */
export function errorReason(error: WalletError): string | undefined {
  const first = error.ext?.[0];
  return first?.startsWith('nido:') ? first.slice('nido:'.length) : undefined;
}

/** A Nido account is a contract, so it is never a transaction's source and
 *  never signs an envelope; the error links to the developer guide. */
export function contractAccountSourceError(): WalletError {
  return walletError(
    ErrorCode.UNSUPPORTED,
    'contract-account-source',
    'Nido accounts are contract accounts, so they cannot be the source of a transaction or sign one. ' +
      'Use submitOperations to have Nido build, sign and submit the call, or build the transaction with ' +
      `your own source account and sign the account's authorization with signAuthEntry. See ${DEVELOPER_GUIDE_URL}`,
    [DEVELOPER_GUIDE_URL],
  );
}

/** Message signing is not defined for contract accounts; a dApp logs in
 *  with SEP-45 through `signAuthEntry`. */
export function signMessageUnsupportedError(): WalletError {
  return walletError(
    ErrorCode.UNSUPPORTED,
    'sign-message-unsupported',
    'Signing messages is not supported for contract accounts such as Nido accounts. ' +
      `To sign in, use SEP-45 web authentication through signAuthEntry. See ${DEVELOPER_GUIDE_URL}`,
    [DEVELOPER_GUIDE_URL],
  );
}
