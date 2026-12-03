/**
 * Where to find a Nido account's Perch stack on a network.
 *
 * Perch's release workstream (stellar-registry/perch#99 WS4) publishes one
 * deployment manifest per network (`vendor/perch/deployments/<network>.json`):
 * the content-addressed doc compiler, interpreter, spending limit, and
 * WebAuthn verifier, the constructorless recovery controller, ZK pool, and ZK
 * adapter, and the account wasm hash. `fromPerchManifest` reads one;
 * `TESTNET` is Perch's testnet release plus Nido's factory, checked field by
 * field against the manifest in `deployment.test.ts`.
 */

import { StrKey } from '@stellar/stellar-sdk';
import { parseVerifierName } from '@stellar-registry/perch';

export interface PerchDeployment {
  /** The network passphrase every document must name. */
  network: string;
  /** Nido's account factory. Not Perch's: Perch's factory derives an
   *  address from the admin signers, but a Nido passkey's RP ID is the
   *  account's own subdomain, so the address must exist before the passkey
   *  does. Nido's derives it from a one-time setup key alone. */
  factory: string;
  /** Perch's WebAuthn verifier, which passkey signers name and the factory
   *  pins. Constructorless, with no admin. */
  webauthnVerifier: string;
  /** `webauthnVerifier`'s name in Perch's `perch/verifiers` registry
   *  (`<name>@<version>`), which every passkey signer of an account document
   *  carries as `verifier-name` (stellar-registry/perch#68). Absent for a
   *  stack from before that registry, whose compiler refuses the field. */
  webauthnVerifierName?: string;
  /** The registry Perch's infra is content-addressed under (the manifest's
   *  `registry.id`); the account derives its infra from it. */
  statelessRegistry: string;
  docCompiler: string;
  interpreter: string;
  spendingLimit: string;
  recoveryController: string;
  zkPool: string;
  zkAdapter: string;
  /** `sha256` of the adapter's verification key, 64 lowercase hex chars. */
  circuitId: string;
  /** The ZK pool and circuit depth. */
  treeDepth: number;
  /** `sha256` of the account wasm the factory deploys, 64 lowercase hex. */
  accountWasmHash: string;
}

/** Perch's testnet release (`vendor/perch/deployments/testnet.json`, at the
 *  submodule's pin) and Nido's factory, as its record (`factory.testnet.json`,
 *  written by `scripts/deploy-factory.sh`) names it. */
export const TESTNET: PerchDeployment = {
  network: 'Test SDF Network ; September 2015',
  factory: 'CCBKEFAW7MB7G7IRKZD4MM3HTRLXLFJO547VP76RCFCYX6BYJCSYJ3SZ',
  webauthnVerifier: 'CB5OHHMFCANLWLHXROFNUA2EBOBR6VCBIIT7YNQD6DM4TFVGBGEFFHTS',
  webauthnVerifierName: 'perch-webauthn-verifier@0.1.3',
  statelessRegistry: 'CDZGU4AIND6QRCGAN72I7DCS2EKRZ76JSKYY7KKJR4CG5IR2AMFIBZTM',
  docCompiler: 'CB66WZHQ5XH6BERTN45BYRGTM2GXOQ2ZZMFTJ7IYB4E4K2PLMOAEEXE4',
  interpreter: 'CC6HX5JUB326BHVXKUQYHBCLIOUD6XL7DMVWTL5GVP6QCYLH3JZ42GYC',
  spendingLimit: 'CBFXAZBNU47SW7TFPVUNBIBTYMKLO5VEGWJTKAMDRHAB2XE3FO4OAW4N',
  recoveryController: 'CAPP4XYVRWUNXTE44MICR5NV33MJE32JHQM732V3QGS3Z3VZ6MCDLMWB',
  zkPool: 'CCJJXQNCLJCSOZ3NLN3XEXM7W2GOW4KNDVUBSRU64NRQX67LXNF5OVWC',
  zkAdapter: 'CB4YSTHEO4BVLH4F3XOZM5RFSFQREMM56V2L7A6SK5CGB6SLQCN7PKOB',
  circuitId: '9e39c41f4f35aad43e64b255dfe3ba13f10e8c9d36d6f56fce23c2d97c0a0b4a',
  treeDepth: 32,
  accountWasmHash: 'b7cbceb23296d8fb4ee06f1aa4fbf05ca2b92479019e498c2f610ecf2581215c',
};

/** Perch's mainnet release (`vendor/perch/deployments/mainnet.json`, at the
 *  submodule's pin) and Nido's factory, as its record (`factory.mainnet.json`,
 *  written by `scripts/deploy-factory.sh`) names it. Built from the same
 *  source commit as `TESTNET` (`c135aca2`), so every pinned address differs
 *  only where mainnet's deploy is necessarily distinct (the factory and the
 *  stateless registry). */
export const MAINNET: PerchDeployment = {
  network: 'Public Global Stellar Network ; September 2015',
  factory: 'CBHERM3IKL2QLLJWNPBTATIHVFNT3FLFZKPFG4L2X7CHUPRLJHGC3FAC',
  webauthnVerifier: 'CCTFLCCC5DK4BM5DVUK3RYF2YVPB4QTGRKFGGOGN2WKG5IJMWEH3LTGJ',
  statelessRegistry: 'CC236AK2RX7MUO7BV7JYDDW5KHZ3X7YYJOJKCVDC543BQBNNSUCZB7NN',
  docCompiler: 'CB65ACZRA777XHGEKVX46LEU2ZSUAL2UQY2PKMVDL7KJTDHRTX5MTBQD',
  interpreter: 'CCLU4UY5D7JLAQJCHBHEFN7ACFZXDPHCQXA7L6MT5ALIHRPQ7BGIVMTC',
  spendingLimit: 'CAD75KDQREQCGN3HIKMAVYKZWRGOFQYDZSXB4ILFSR6OHKTJ5UDNSOKU',
  recoveryController: 'CD67NUU74YA5UTPD2DDBDGKTMWHBYZVLO2K3PUEC362A6WN2OKJ5I7ZN',
  zkPool: 'CB762AC3OEH7AYDMU3YH6SCUKKWUXNXI6WLVKK4MC2NGJBX2DJSWEFHJ',
  zkAdapter: 'CB3KP2O7E6IDNNO23F7GVCAPZGFA6XGERYY633PIGQMASYPY2XRRLXS3',
  circuitId: '9e39c41f4f35aad43e64b255dfe3ba13f10e8c9d36d6f56fce23c2d97c0a0b4a',
  treeDepth: 32,
  accountWasmHash: '2c976bfd98678f3b6fcf5514420a81ef5e5b9fc1c5b6c60ec6f2dd64448479d5',
};

/** A Perch deployment manifest (`deployments/<network>.json`), the fields
 *  this SDK reads. */
export interface PerchManifest {
  network_passphrase: string;
  registry: { id: string };
  zk: { circuit_id: string; tree_depth: number };
  contracts: Record<string, { sha256: string; address?: string }>;
  /** The `perch/verifiers` registry and the verifiers it deployed (since
   *  stellar-registry/perch#68). An account's admin signers must name one of
   *  these, so passkeys name the WebAuthn verifier here, not the copy under
   *  `contracts`. Older manifests (mainnet at c135aca) have none. */
  verifiers?: { contracts: Record<string, { address: string; name: string; sha256: string }> };
}

/** The WebAuthn verifier passkey signers name and the factory pins: the
 *  `perch/verifiers` deployment, or, in a manifest from before that registry,
 *  the one under `contracts`. */
export function manifestWebauthnVerifier(manifest: PerchManifest): string | undefined {
  return (
    manifest.verifiers?.contracts['perch-webauthn-verifier']?.address ??
    manifest.contracts['perch-webauthn-verifier']?.address
  );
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
  return parsePerchDeployment({
    network: manifest.network_passphrase,
    factory,
    webauthnVerifier,
    ...(webauthnVerifierName === undefined ? {} : { webauthnVerifierName }),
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
  if (v.treeDepth !== 32 && v.treeDepth !== 24) {
    throw new Error('perch deployment: treeDepth must be 32 or 24');
  }
  return value as PerchDeployment;
}

/** The deployment to use, or a clear error when a network has none. */
export function requirePerchDeployment(deployment: PerchDeployment | undefined): PerchDeployment {
  if (deployment === undefined) {
    throw new Error('No Perch deployment configured for this network.');
  }
  return deployment;
}

/** The deployments Nido ships. */
const KNOWN: readonly PerchDeployment[] = [TESTNET, MAINNET];

/** The `perch/verifiers` name of the verifier at `verifier`, when it is a
 *  shipped deployment's named WebAuthn verifier, or undefined. */
export function verifierNameFor(verifier: string): string | undefined {
  return KNOWN.find((d) => d.webauthnVerifierName !== undefined && d.webauthnVerifier === verifier)
    ?.webauthnVerifierName;
}

/** `decl` with its verifier's `perch/verifiers` name, when the verifier is a
 *  shipped deployment's named WebAuthn verifier and `decl` names none yet.
 *  Perch's compiler refuses an account document with an external signer whose
 *  verifier is unnamed (stellar-registry/perch#68), and binds the name into
 *  `doc_hash`, so a passkey is named where it is declared. */
export function withVerifierName<T extends { verifier: string; 'verifier-name'?: string }>(decl: T): T {
  if (decl['verifier-name'] !== undefined) return decl;
  const name = verifierNameFor(decl.verifier);
  return name === undefined ? decl : { ...decl, 'verifier-name': name };
}
