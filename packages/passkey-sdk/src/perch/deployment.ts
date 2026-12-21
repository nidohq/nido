/**
 * Where to find a Nido account's Perch stack on a network.
 *
 * Perch's release workstream (stellar-registry/perch#99 WS4) publishes one
 * deployment manifest per network (`vendor/perch/deployments/<network>.json`):
 * the content-addressed doc compiler, interpreter, spending limit, and
 * WebAuthn verifier, the constructorless recovery controller, ZK pool, and ZK
 * adapter, and the account wasm hash. `fromPerchManifest`
 * (./parseDeployment.ts) reads one;
 * `TESTNET` is Perch's testnet release plus Nido's factory, checked field by
 * field against the manifest in `deployment.test.ts`.
 */

// No `@stellar-registry/perch` import here: Perch's JS is ESM-only, and the
// Playwright helpers load this file as CommonJS for `TESTNET`
// (tests/support/directDeploy.ts). What needs Perch's `parseVerifierName`
// (`parsePerchDeployment`, `fromPerchManifest`) lives in ./parseDeployment.ts.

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
  /** Perch's ML-DSA-65 verifier in `perch/verifiers` (`perch-mldsa-verifier`),
   *  which a hybrid account's derived post-quantum key names, and its name
   *  there (`<name>@<version>`). Both or neither: a deployment without them
   *  makes passkey-only accounts. The wallet also checks on chain that this
   *  name is published at this address before it uses them. */
  mldsaVerifier?: string;
  mldsaVerifierName?: string;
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
 *  written by `scripts/deploy-factory.sh`) names it. The ML-DSA verifier is
 *  not in that manifest yet: its name is the pinned crate's release, and its
 *  address the one `perch/verifiers` derives from that name and the wasm
 *  hash it published (both checked in `deployment.test.ts`). */
export const TESTNET: PerchDeployment = {
  network: 'Test SDF Network ; September 2015',
  factory: 'CCSQ6JH36KIIZ7IS6X5DK5OSPE6INPEUC7RI35FNNZ4JKVAGXQSG7REQ',
  webauthnVerifier: 'CB5OHHMFCANLWLHXROFNUA2EBOBR6VCBIIT7YNQD6DM4TFVGBGEFFHTS',
  webauthnVerifierName: 'perch-webauthn-verifier@0.1.3',
  mldsaVerifier: 'CACOWV5F3DGV2GLGSS2HFV66WFLCHG3Z26X2EAWGV4JVEDDLKZ267I2J',
  mldsaVerifierName: 'perch-mldsa-verifier@0.2.0',
  statelessRegistry: 'CDZGU4AIND6QRCGAN72I7DCS2EKRZ76JSKYY7KKJR4CG5IR2AMFIBZTM',
  docCompiler: 'CDWSA2AGDRG7BSOO7SYKTRC4D7D5TMY346GQ3FDT44NZBZ45OFY6PAD5',
  interpreter: 'CC6HX5JUB326BHVXKUQYHBCLIOUD6XL7DMVWTL5GVP6QCYLH3JZ42GYC',
  spendingLimit: 'CBFXAZBNU47SW7TFPVUNBIBTYMKLO5VEGWJTKAMDRHAB2XE3FO4OAW4N',
  recoveryController: 'CA2775R2DBMJPLCK5TYW5PIOKCHIZGWICQ5GXBGAKNOOAFSQLOOGFEJW',
  zkPool: 'CD5M5Z3VJBCJF5XDITG4PRND6JY2EVHLXJ4E3PJKFUQ4Y6QMU7N4TGV5',
  zkAdapter: 'CBTMUZQ6MCHMOOQJ6LQCTF2NEY3X65LBD3JDMMX2GTNLM3QSXMHKIYRG',
  circuitId: '9e39c41f4f35aad43e64b255dfe3ba13f10e8c9d36d6f56fce23c2d97c0a0b4a',
  treeDepth: 32,
  accountWasmHash: '284d940a78f3affbd364c573b6ce8eb63ce074037c93326ff9ee398a1ed6efb6',
};

/** Perch's mainnet release (`vendor/perch/deployments/mainnet.json`, at the
 *  submodule's pin) and Nido's factory, as its record (`factory.mainnet.json`,
 *  written by `scripts/deploy-factory.sh`) names it.
 *
 *  The current stack (perch-account 0.7.0 with the any-contract admin rule,
 *  perch/verifiers, the ML-DSA verifier) as stellar-registry/perch#241
 *  deployed it on 2026-12-18: the stack under `perch/constructorless`
 *  (`CC236AK2…`), the verifiers under mainnet `perch/verifiers`
 *  (`CCDCKRUV…`). `factory` is still the one `just deploy-factory theahaco
 *  mainnet` deployed on 2026-12-14, which deploys the previous account
 *  (`b7cbceb2…`): it changes with the mainnet factory redeploy. */
export const MAINNET: PerchDeployment = {
  network: 'Public Global Stellar Network ; September 2015',
  factory: 'CA4EB7Z2QFF37KPOSERA5JKOQUG7EOO7HNEVSEUAS7XLERUUSN6AL22A',
  webauthnVerifier: 'CAJYT3CE5LZ65BXR4E5EHVLXX3BAYKS6XJL5AQU25FOBRDXXBLS6TTP7',
  webauthnVerifierName: 'perch-webauthn-verifier@0.1.3',
  mldsaVerifier: 'CC6SP5ILCHK27IBDSNRL5Q5GYYHJU3UYWHBFQX4YOGCE6QWPDAG3BYCG',
  mldsaVerifierName: 'perch-mldsa-verifier@0.2.0',
  statelessRegistry: 'CC236AK2RX7MUO7BV7JYDDW5KHZ3X7YYJOJKCVDC543BQBNNSUCZB7NN',
  docCompiler: 'CBLSGAFMR3KFHHVMDUTD7D5HFZFYU6ZFDLYQBTBQXKM42QPQR7KRL2DU',
  interpreter: 'CDVUDDLJXZF7XJAFFKO5BDKYVWRXKMO2XZGXUH2D4NFOW5Q52C2T2ERH',
  spendingLimit: 'CCTVLB2DIOUL6AZVSWCK7R5M6RQPB3AK7VQSHVEXCJXXR4TLDGLHKKOP',
  recoveryController: 'CBEPIMF2NVEC2YBGS7VGNA434N75PVGMNOI25ZD2BZSSXOP42AGOHTFT',
  zkPool: 'CAKK4NL5DSMFP4VGBZDURDYLA75EXJMFTPOGCMAXXCO2IMR6KTBYHSVK',
  zkAdapter: 'CCK6MKRFJA5RQRLKXSS2BY6OZCOBYSBIAALWRYKS7PQ7ZXV4SHV4PH23',
  circuitId: '9e39c41f4f35aad43e64b255dfe3ba13f10e8c9d36d6f56fce23c2d97c0a0b4a',
  treeDepth: 32,
  accountWasmHash: '284d940a78f3affbd364c573b6ce8eb63ce074037c93326ff9ee398a1ed6efb6',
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
