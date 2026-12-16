/** @module Interface nido:registry/commands@0.2.0 **/
/**
 * @throws {RegistryError} The error of the result.
 */
export function parseAddress(text: string): ContractAddress;
/**
 * @throws {RegistryError} The error of the result.
 */
export function reserve(key: AccountKey, setupPublicKey: Uint8Array): Entry;
/**
 * @throws {RegistryError} The error of the result.
 */
export function finishSetup(key: AccountKey, snapshot: LedgerSnapshot): Outcome;
/**
 * @throws {RegistryError} The error of the result.
 */
export function expire(key: AccountKey): Entry;
/**
 * @throws {RegistryError} The error of the result.
 */
export function issueChallenge(key: AccountKey, entropy: Uint8Array, latestLedger: number): Challenge;
/**
 * @throws {RegistryError} The error of the result.
 */
export function prove(nonce: Uint8Array, proof: SignedAuthEntry, snapshot: LedgerSnapshot): Outcome;
/**
 * @throws {RegistryError} The error of the result.
 */
export function note(key: AccountKey, snapshot: LedgerSnapshot): Outcome;
/**
 * @throws {RegistryError} The error of the result.
 */
export function remove(key: AccountKey): void;
/**
 * @throws {RegistryError} The error of the result.
 */
export function list(only: State | undefined): Array<Entry>;
export { _export as export };
/**
 * @throws {RegistryError} The error of the result.
 */
declare function _export(): Uint8Array;
export { _import as import };
/**
 * @throws {RegistryError} The error of the result.
 */
declare function _import(bytes: Uint8Array): Array<Entry>;
/**
 * @throws {RegistryError} The error of the result.
 */
export function migrate(legacy: Array<LegacyEntry>, held: Array<AccountKey>): Array<Entry>;
export type AccountKey = import('../nido-registry-types.js').AccountKey;
export type ContractAddress = import('../nido-registry-types.js').ContractAddress;
export type Entry = import('../nido-registry-types.js').Entry;
export type State = import('../nido-registry-types.js').State;
export type LedgerSnapshot = import('../nido-registry-types.js').LedgerSnapshot;
export type Challenge = import('../nido-registry-types.js').Challenge;
export type SignedAuthEntry = import('../nido-registry-types.js').SignedAuthEntry;
export type LegacyEntry = import('../nido-registry-types.js').LegacyEntry;
export type Outcome = import('../nido-registry-types.js').Outcome;
export type RegistryError = import('../nido-registry-types.js').RegistryError;
