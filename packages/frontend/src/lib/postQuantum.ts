/**
 * Whether this build's network gives new Nidos a post-quantum key: its Perch
 * deployment record (`perchDeployment()`) names an ML-DSA verifier
 * (`mldsaVerifier`), as `perch.TESTNET` does once the hybrid signer ships
 * (nidohq/nido#413). The homepage's post-quantum copy follows it, so it can
 * only claim protection where the wallet's deployment provides it, and it
 * turns on for mainnet in the same change that adds the verifier to the
 * mainnet record (nidohq/nido#419).
 *
 * Read with `in` rather than through the type: a record from before #413 has
 * no such field.
 */

import { perchDeployment } from './recovery/deployment';

export function postQuantumOnThisNetwork(
  deployment: object | null | undefined = perchDeployment(),
): boolean {
  if (!deployment || !('mldsaVerifier' in deployment)) return false;
  const verifier = (deployment as { mldsaVerifier?: unknown }).mldsaVerifier;
  return typeof verifier === 'string' && verifier.length > 0;
}
