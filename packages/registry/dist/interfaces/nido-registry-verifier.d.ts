/** @module Interface nido:registry/verifier@0.2.0 **/
/**
 * @throws {string} To return the error of the result, throw it, or an `Error` that has it as its `payload`.
 */
export function check(networkPassphrase: string, envelopeXdr: Uint8Array, snapshot: LedgerSnapshot): Verdict;
export type LedgerSnapshot = import('./nido-registry-types.js').LedgerSnapshot;
export type Verdict = VerdictAccepted | VerdictRefused | VerdictNeedsState;
export interface VerdictAccepted {
  tag: 'accepted',
}
export interface VerdictRefused {
  tag: 'refused',
  val: string,
}
export interface VerdictNeedsState {
  tag: 'needs-state',
  val: Array<Uint8Array>,
}
