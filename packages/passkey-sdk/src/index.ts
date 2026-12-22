export type {
  PasskeyRegistration,
  PasskeySignature,
  NetworkConfig,
} from "./types.js";

export {
  extractPublicKey,
  isOnP256Curve,
  parseAttestationObject,
  parseAttestedCredential,
  parseRegistration,
  publicKeyFromSpki,
  PasskeyRegistrationError,
} from "./webauthn.js";
export type { AttestedCredential } from "./webauthn.js";

export { derToCompact } from "./signature.js";

export {
  buildAuthHash,
  buildAuthHashAt,
  computeAuthDigest,
  getAuthEntry,
  parseAssertionResponse,
  injectPasskeySignature,
  injectSignedAuthPayload,
  injectAuthPayloadXdr,
  withFirstAuthEntry,
  operationWithoutAuth,
  credentialAddress,
  DEFAULT_EXPIRATION_OFFSET,
  MAX_EXPIRATION_OFFSET,
  expirationOffset,
  ceremonyExpirationOffset,
} from "./auth.js";
export type { AuthDigestScheme } from "./auth.js";

export { identifyAssertionSigner } from "./assertionMatch.js";
export { checkAssertionContext } from "./assertionVerify.js";
export type { AssertionCheck, AssertionExpectation, AssertionFailure } from "./assertionVerify.js";

export { buildAuthPayloadScVal, webAuthnSigDataBytes } from "./multiSigner.js";
export type { SignerSignature, AuthPayloadSpec } from "./multiSigner.js";

export {
  getContractSalt,
  computeAccountAddress,
  lookupExistingAccount,
} from "./deploy.js";

export {
  buf2hex,
  hex2buf,
  buf2base64url,
  base64url2buf,
} from "./encoding.js";

export {
  isContractId,
  contractIdFromHostname,
  nameFromHostname,
  accountUrl,
  stripSubdomain,
  dappPathFromHostname,
  dappUrl,
  splitHost,
  NIDO_APEXES,
  RESERVED_DAPP_SUBDOMAINS,
  RESERVED_NAMES,
  isReservedName,
} from "./url.js";
export type { HostParts } from "./url.js";

export { resolveName, resolveNameCached, lookupName } from "./resolve.js";

export { fetchRegistryAddress, REGISTRY_FALLBACKS } from "./registry.js";
export type { FetchRegistryAddressOptions } from "./registry.js";

export {
  RelayerError,
  submitSorobanTransaction,
  getRelayerTransaction,
  waitForConfirmation,
  extractFuncAndAuth,
} from "./relayer.js";
export type { RelayerStatus, RelayerTxResponse } from "./relayer.js";

export type {
  PendingAccount,
  UnfinishedAccount,
  SessionKeyMaterial,
  StorageNetwork,
  KeyValueStore,
} from "./storage.js";

export {
  nidoKey,
  setStorageNetwork,
  moveLegacyNidoKeys,
  saveCredential,
  loadCredential,
  saveAccount,
  loadAccounts,
  savePendingAccount,
  loadPendingAccounts,
  loadUnfinishedAccounts,
  removePendingAccount,
  activateAccount,
  saveAccountName,
  loadAccountName,
  saveFriendNickname,
  loadFriendNicknames,
  saveSessionKeyMaterial,
  loadSessionKeyMaterial,
  forgetSessionKeyMaterial,
  saveBlockLabel,
  loadBlockLabels,
} from "./storage.js";

export { extractXdrOperations } from './assembledTx.js';

export * from './policyBlocks/index.js';

export * from './policyDoc/index.js';

export * from './resolveFriendInput.js';

export * from './sessionKey.js';

export * from './syntheticAssertion.js';

export * from './friendSigning.js';

/** Nido on the Perch stack: the account's capabilities, recovery, and the
 *  statement encodings (ZK proving: `@nidohq/passkey-sdk/perch-zk`). */
export * as perch from './perch/index.js';

/** The fee account: F's key from the passkey, its fee-budget entry and the
 *  calls that open, approve, refill and close it, and this browser's record
 *  of it. */
export * as feeAccount from './feeAccount/index.js';

export {
  signedAccountAuth,
  nonceLedgerKey,
  settlement,
  rpcSettleChain,
} from "./authSettle.js";
export type { SignedAuth, NonceRead, Settlement, SettleChain } from "./authSettle.js";
