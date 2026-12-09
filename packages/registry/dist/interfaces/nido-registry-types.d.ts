/** @module Interface nido:registry/types@0.2.0 **/
export interface Stamp {
  device: string,
  counter: bigint,
}
export interface LedgerEntry {
  entryXdr: Uint8Array,
  liveUntilLedger?: number,
}
export interface LedgerSnapshot {
  protocolVersion: number,
  sequence: number,
  closeTime: bigint,
  entries: Array<LedgerEntry>,
  absentKeys: Array<Uint8Array>,
}
/**
 * # Variants
 * 
 * ## `"mainnet"`
 * 
 * ## `"testnet"`
 * 
 * ## `"local"`
 */
export type Network = "mainnet" | "testnet" | "local";
export interface AccountKey {
  network: Network,
  address: string,
}
export interface ContractAddress {
  strkey: string,
  hash: Uint8Array,
}
/**
 * # Variants
 * 
 * ## `"pending"`
 * 
 * ## `"unfinished"`
 * 
 * ## `"known"`
 * 
 * ## `"owned-here"`
 * 
 * ## `"watch-only"`
 */
export type State = "pending" | "unfinished" | "known" | "owned-here" | "watch-only";
export interface Entry {
  key: AccountKey,
  state: State,
  changed: Stamp,
  removed: boolean,
}
export interface Challenge {
  key: AccountKey,
  nonce: Uint8Array,
  preimageXdr: Uint8Array,
  expirationLedger: number,
}
export interface SignedAuthEntry {
  entryXdr: Uint8Array,
}
export type LegacyEntry = LegacyEntryAccount | LegacyEntryPending | LegacyEntryUnfinished;
export interface LegacyEntryAccount {
  tag: 'account',
  val: AccountKey,
}
export interface LegacyEntryPending {
  tag: 'pending',
  val: [AccountKey, Uint8Array],
}
export interface LegacyEntryUnfinished {
  tag: 'unfinished',
  val: AccountKey,
}
export type Outcome = OutcomeDone | OutcomeNeedsState;
export interface OutcomeDone {
  tag: 'done',
  val: Entry,
}
export interface OutcomeNeedsState {
  tag: 'needs-state',
  val: Array<Uint8Array>,
}
export type RegistryError = RegistryErrorInvalidAddress | RegistryErrorNotDeployed | RegistryErrorNotProven | RegistryErrorUnknownEntry | RegistryErrorWrongState | RegistryErrorUnknownChallenge | RegistryErrorUnsupportedVersion | RegistryErrorMalformed | RegistryErrorStoreFailed | RegistryErrorVerifierFailed;
export interface RegistryErrorInvalidAddress {
  tag: 'invalid-address',
}
export interface RegistryErrorNotDeployed {
  tag: 'not-deployed',
}
export interface RegistryErrorNotProven {
  tag: 'not-proven',
  val: string,
}
export interface RegistryErrorUnknownEntry {
  tag: 'unknown-entry',
}
export interface RegistryErrorWrongState {
  tag: 'wrong-state',
  val: State,
}
export interface RegistryErrorUnknownChallenge {
  tag: 'unknown-challenge',
}
export interface RegistryErrorUnsupportedVersion {
  tag: 'unsupported-version',
  val: number,
}
export interface RegistryErrorMalformed {
  tag: 'malformed',
  val: string,
}
export interface RegistryErrorStoreFailed {
  tag: 'store-failed',
  val: string,
}
export interface RegistryErrorVerifierFailed {
  tag: 'verifier-failed',
  val: string,
}
