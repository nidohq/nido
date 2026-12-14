/**
 * Which ML-DSA verifier the post-quantum key option uses, if any: the one
 * seam between the published verifier and the test stack's.
 *
 * - **registered**: `perch-mldsa-verifier` published in Perch's real
 *   `perch/verifiers`. A Perch 0.6.0 account accepts it in its own document,
 *   so the key is a backup: a self-admin rule it alone satisfies. Read on
 *   chain at runtime (`current_version`), so the option appears on every
 *   network as soon as the verifier is published there, and not before.
 * - **test**: the throwaway test stack's verifier (`testStack.ts`), on PR
 *   previews only, behind an explicit setting. A real account accepts it only
 *   in a grant: rules for calls on other contracts. Not a backup.
 *
 * The registered verifier wins when both exist. Dropping the test source is
 * deleting `testSource` and its caller.
 */

import { resolveVerifierName, verifierRegistryId } from "@stellar-registry/perch";
import { loadTestStack, type TestStack } from "./testStack";

/** The published verifier's registry name. */
export const MLDSA_VERIFIER = "perch-mldsa-verifier";

export type VerifierSource =
  | { kind: "registered"; verifier: string; verifierName: string }
  | { kind: "test"; verifier: string; verifierName: string; label: string };

/** Reads of a registry in `perch/verifiers`'s interface: a simulated call's
 *  return value, throwing when the call fails (an unpublished name fails
 *  with `Error(Contract, #1)`). */
export interface RegistryReads {
  currentVersion(registry: string, name: string): Promise<string>;
  fetchHash(registry: string, name: string, version: string): Promise<Uint8Array | string>;
}

/** The verifier published in the real `perch/verifiers` on `network`, or
 *  `null` while there is none. A failed read is `null` too: the option then
 *  stays hidden rather than offering a backup it cannot check. */
export async function registeredSource(network: string, reads: RegistryReads): Promise<VerifierSource | null> {
  const registry = verifierRegistryId(network);
  let version: string;
  try {
    version = await reads.currentVersion(registry, MLDSA_VERIFIER);
  } catch {
    return null;
  }
  const verifierName = `${MLDSA_VERIFIER}@${version}`;
  try {
    const { verifier } = await resolveVerifierName(verifierName, network, reads.fetchHash);
    return { kind: "registered", verifier, verifierName };
  } catch {
    return null;
  }
}

/** The test stack's verifier, where `loadTestStack` allows it. */
export async function testSource(load: () => Promise<TestStack | null> = loadTestStack): Promise<VerifierSource | null> {
  const stack = await load();
  return stack
    ? { kind: "test", verifier: stack.mldsaVerifier, verifierName: stack.mldsaVerifierName, label: stack.label }
    : null;
}

/** The verifier to offer: the registered one, else the test one, else none. */
export async function verifierSource(deps: {
  network: string;
  reads: RegistryReads;
  loadTest?: () => Promise<TestStack | null>;
}): Promise<VerifierSource | null> {
  return (await registeredSource(deps.network, deps.reads)) ?? (await testSource(deps.loadTest));
}
