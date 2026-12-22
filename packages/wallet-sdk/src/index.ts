export { NidoWallet, browserEnv, WINDOW_TIMEOUT_MS } from './client.js';
export type { Answer, BrowserEnv, NidoWalletParams, PopupLike } from './client.js';

export {
  ErrorCode,
  DEVELOPER_GUIDE_URL,
  walletError,
  errorReason,
  contractAccountSourceError,
  signMessageUnsupportedError,
} from './errors.js';
export type { WalletError, ErrorReason } from './errors.js';

export {
  MAX_TRANSACTION_FEE,
  REQUEST_ID_MAX_LENGTH,
  checkOperationsRequest,
  checkSimulatedAuth,
  checkFee,
  formatStroops,
  isContractAddress,
  requestIdProblem,
} from './operations.js';
export type { OperationsRequest, OperationsContext, CheckedOperation, CheckResult } from './operations.js';

export {
  WALLET_SOURCE,
  DAPP_SOURCE,
  PROTOCOL_VERSION,
  HANDOVER_TIMEOUT_MS,
  HandoverUnconfirmed,
  apexOrigin,
  accountOrigin,
  connectUrl,
  submitOperationsUrl,
  signAuthEntryUrl,
  errorQuery,
  requestQuery,
  parseWindowResult,
  parseHandoverMessage,
  handoverMessage,
  ackMessage,
  isAckFor,
  isRpcUrl,
  browserOpenerLink,
  confirmHandover,
  postResult,
} from './protocol.js';
export type { Handover, HandoverMessage, AckMessage, MessageLike, OpenerLink, WindowResult } from './protocol.js';

export { OperationsStore, HandoverConflict, RECORD_MAX_AGE_MS, MAX_FINAL_RECORDS, IN_FLIGHT_MAX_AGE_MS } from './store.js';
export type { OperationsRecord, FinalStatus, KeyValueStore } from './store.js';

export { operationsStatus, recordAuth } from './status.js';
export type { OperationsStatus, StatusAnswer } from './status.js';
