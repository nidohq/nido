/**
 * Where hybrid accounts turn on. Both must hold on the build's network:
 *
 * - its Perch deployment record names an ML-DSA verifier (`mldsaVerifier`,
 *   `mldsaVerifierName` in `perch.TESTNET`; mainnet's names none);
 * - that exact name is published in the network's `perch/verifiers`, read on
 *   chain at runtime, at that address.
 *
 * A Perch 0.6.0 account names a verifier in its own document only once it is
 * published there, so the second is the condition the account's compiler
 * enforces anyway; checking it first keeps a failed setup from ever reaching
 * the chain. A failed read counts as unpublished: the wallet then makes a
 * passkey-only account rather than one naming a verifier it could not check.
 */

import { resolveVerifierName, verifierRegistryId } from '@stellar-registry/perch';
import type { perch } from '@nidohq/passkey-sdk';
import { Contract, nativeToScVal, rpc, scValToNative } from '@stellar/stellar-sdk';
import { RPC_URL } from '../network';
import { simulateView } from '../policyChainFetch';
import type { PublishedVerifier } from './hybrid';

/** `perch/verifiers`' `fetch_hash(name, version)`, as a simulated call
 *  returns it; throws when the version is not published (`Error(Contract,
 *  #1)`). */
export type FetchHash = (registry: string, name: string, version: string) => Promise<Uint8Array | string>;

/** The deployment's ML-DSA verifier, when `network`'s `perch/verifiers`
 *  publishes it at the recorded address; otherwise `null`. */
export async function publishedMlDsaVerifier(
  network: string,
  deployment: Pick<perch.PerchDeployment, 'mldsaVerifier' | 'mldsaVerifierName'> | undefined,
  fetchHash: FetchHash,
): Promise<PublishedVerifier | null> {
  const { mldsaVerifier, mldsaVerifierName } = deployment ?? {};
  if (!mldsaVerifier || !mldsaVerifierName) return null;
  try {
    const { verifier, verifierName } = await resolveVerifierName(mldsaVerifierName, network, fetchHash);
    return verifier === mldsaVerifier ? { verifier, verifierName } : null;
  } catch {
    return null;
  }
}

/** `fetch_hash` over simulation. */
export const rpcFetchHash: FetchHash = async (registry, name, version) => {
  const v = await simulateView(
    new rpc.Server(RPC_URL),
    new Contract(registry),
    'fetch_hash',
    nativeToScVal(name, { type: 'string' }),
    nativeToScVal(version, { type: 'string' }),
  );
  return new Uint8Array(scValToNative(v) as Uint8Array);
};

/** The registry `fetch_hash` reads go to on `network`. */
export const mlDsaRegistry = (network: string): string => verifierRegistryId(network);
