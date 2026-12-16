/**
 * Validate a Perch deployment (one a build injects as JSON, or one read from
 * a Perch manifest). Kept apart from
 * ./deployment.ts, which must not import Perch's ESM-only JS (see there).
 */

import { StrKey } from '@stellar/stellar-sdk';
import { parseVerifierName } from '@stellar-registry/perch';
import { manifestWebauthnVerifier, type PerchDeployment, type PerchManifest } from './deployment.js';

const CONTRACT_FIELDS = [
  'factory',
  'webauthnVerifier',
  'statelessRegistry',
  'docCompiler',
  'interpreter',
  'spendingLimit',
  'recoveryController',
  'zkPool',
  'zkAdapter',
] as const;

const HEX32 = /^[0-9a-f]{64}$/;

/** Validate a manifest (for example, one a build injects as JSON). Throws
 *  on any missing or malformed field rather than returning a partial
 *  deployment. */
export function parsePerchDeployment(value: unknown): PerchDeployment {
  if (typeof value !== 'object' || value === null) {
    throw new Error('perch deployment: expected an object');
  }
  const v = value as Record<string, unknown>;
  const str = (k: string): string => {
    const x = v[k];
    if (typeof x !== 'string' || x.length === 0) throw new Error(`perch deployment: missing ${k}`);
    return x;
  };
  str('network');
  for (const k of CONTRACT_FIELDS) {
    if (!StrKey.isValidContract(str(k))) throw new Error(`perch deployment: ${k} is not a contract`);
  }
  for (const k of ['circuitId', 'accountWasmHash']) {
    if (!HEX32.test(str(k))) throw new Error(`perch deployment: ${k} is not 32-byte lowercase hex`);
  }
  const name = v.webauthnVerifierName;
  if (name !== undefined && (typeof name !== 'string' || parseVerifierName(name) === null)) {
    throw new Error('perch deployment: webauthnVerifierName is not <name>@<MAJOR>.<MINOR>.<PATCH>');
  }
  // The ML-DSA verifier: both or neither, and only under its own name.
  if ((v.mldsaVerifier === undefined) !== (v.mldsaVerifierName === undefined)) {
    throw new Error('perch deployment: mldsaVerifier and mldsaVerifierName go together');
  }
  if (v.mldsaVerifier !== undefined) {
    if (typeof v.mldsaVerifier !== 'string' || !StrKey.isValidContract(v.mldsaVerifier)) {
      throw new Error('perch deployment: mldsaVerifier is not a contract');
    }
    const parsed = typeof v.mldsaVerifierName === 'string' ? parseVerifierName(v.mldsaVerifierName) : null;
    if (parsed === null || parsed.name !== 'perch-mldsa-verifier') {
      throw new Error('perch deployment: mldsaVerifierName is not perch-mldsa-verifier@<MAJOR>.<MINOR>.<PATCH>');
    }
  }
  if (v.treeDepth !== 32 && v.treeDepth !== 24) {
    throw new Error('perch deployment: treeDepth must be 32 or 24');
  }
  return value as PerchDeployment;
}

/** The deployment a Perch manifest describes, with Nido's `factory`. */
export function fromPerchManifest(manifest: PerchManifest, factory: string): PerchDeployment {
  const address = (name: string): string => {
    const a = manifest.contracts[name]?.address;
    if (!a) throw new Error(`perch manifest: no address for ${name}`);
    return a;
  };
  const hash = manifest.contracts['perch-account']?.sha256;
  if (!hash) throw new Error('perch manifest: no perch-account hash');
  const webauthnVerifier = manifestWebauthnVerifier(manifest);
  if (!webauthnVerifier) throw new Error('perch manifest: no address for perch-webauthn-verifier');
  const webauthnVerifierName = manifest.verifiers?.contracts['perch-webauthn-verifier']?.name;
  const mldsa = manifest.verifiers?.contracts['perch-mldsa-verifier'];
  return parsePerchDeployment({
    network: manifest.network_passphrase,
    factory,
    webauthnVerifier,
    ...(webauthnVerifierName === undefined ? {} : { webauthnVerifierName }),
    ...(mldsa === undefined ? {} : { mldsaVerifier: mldsa.address, mldsaVerifierName: mldsa.name }),
    statelessRegistry: manifest.registry.id,
    docCompiler: address('perch-doc-compiler'),
    interpreter: address('perch-interpreter'),
    spendingLimit: address('perch-spending-limit'),
    recoveryController: address('perch-recovery'),
    zkPool: address('perch-zk-pool'),
    zkAdapter: address('perch-zk-adapter'),
    circuitId: manifest.zk.circuit_id,
    treeDepth: manifest.zk.tree_depth,
    accountWasmHash: hash,
  });
}
