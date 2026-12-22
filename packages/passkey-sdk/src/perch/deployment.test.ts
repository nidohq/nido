import { readFileSync } from 'node:fs';
import { verifierAddress } from '@stellar-registry/perch';
import { parse as parseToml } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { MAINNET, manifestWebauthnVerifier, TESTNET, type PerchManifest } from './deployment';
import { fromPerchManifest, parsePerchDeployment } from './parseDeployment';

// The submodule's manifest is the source of truth; TESTNET is Nido's copy of
// it plus Nido's factory. A Perch redeploy (or a testnet reset) fails here
// until TESTNET follows.
const manifest = JSON.parse(
  readFileSync(new URL('../../../../vendor/perch/deployments/testnet.json', import.meta.url), 'utf8'),
) as PerchManifest;

// What `scripts/deploy-factory.sh` read back from the factory it deployed.
// `scripts/check-factory.sh` checks it against the chain.
const factory = JSON.parse(readFileSync(new URL('./factory.testnet.json', import.meta.url), 'utf8')) as {
  network_passphrase: string;
  factory: string;
  account_wasm_hash: string;
  pinned_verifier: string;
};

/** What testnet's `perch/verifiers` returns for
 *  `fetch_hash("perch-mldsa-verifier", "0.2.0")`: the wasm Perch released at
 *  the pinned commit (stellar-registry/perch#215). */
const PUBLISHED_MLDSA_WASM = 'a5f7b4e82219d386bdf33611b43706295ea243a6b8e35d27b3a793966f9c3a7c';

describe('TESTNET', () => {
  it("is Perch's testnet manifest plus Nido's factory", () => {
    // The manifest lists no ML-DSA verifier yet (see the next test); once it
    // does, `fromPerchManifest` reads it and the whole record must match.
    const { mldsaVerifier, mldsaVerifierName, ...rest } = TESTNET;
    const listed = manifest.verifiers?.contracts['perch-mldsa-verifier'] !== undefined;
    expect(fromPerchManifest(manifest, TESTNET.factory)).toEqual(listed ? TESTNET : rest);
    expect([mldsaVerifier, mldsaVerifierName].every((x) => x !== undefined)).toBe(true);
  });

  it('names the ML-DSA verifier the pinned Perch released, at the address perch/verifiers derives for it', () => {
    const crate = parseToml(
      readFileSync(new URL('../../../../vendor/perch/crates/perch-mldsa-verifier/Cargo.toml', import.meta.url), 'utf8'),
    ) as { package: { version: unknown } };
    expect(typeof crate.package.version).toBe('string');
    expect(TESTNET.mldsaVerifierName).toBe(`perch-mldsa-verifier@${crate.package.version}`);
    expect(TESTNET.mldsaVerifier).toBe(verifierAddress(TESTNET.network, PUBLISHED_MLDSA_WASM));
    // Not the WebAuthn verifier's: the wallet tells signers apart by verifier.
    expect(TESTNET.mldsaVerifier).not.toBe(TESTNET.webauthnVerifier);
  });

  it('names the WebAuthn verifier perch/verifiers deployed, which the account constructor requires', () => {
    expect(TESTNET.webauthnVerifier).toBe(manifest.verifiers?.contracts['perch-webauthn-verifier']?.address);
    expect(TESTNET.webauthnVerifier).not.toBe(manifest.contracts['perch-webauthn-verifier']?.address);
  });

  it('refuses a manifest missing a contract', () => {
    const partial = { ...manifest, contracts: { ...manifest.contracts } };
    delete partial.contracts['perch-recovery'];
    expect(() => fromPerchManifest(partial, TESTNET.factory)).toThrow(/perch-recovery/);
  });
});

describe("Nido's testnet factory", () => {
  it('is the recorded factory', () => {
    expect(TESTNET.factory).toBe(factory.factory);
    expect(factory.network_passphrase).toBe(manifest.network_passphrase);
  });

  // A re-pin moves the manifest's account and verifier; this fails until the
  // factory deploys and pins them (docs/RUNBOOKS.md §2.2 says how) and its
  // record is committed with the re-pin.
  it("deploys the manifest's account and pins its verifier", () => {
    expect(factory.account_wasm_hash).toBe(manifest.contracts['perch-account']?.sha256);
    expect(factory.pinned_verifier).toBe(manifestWebauthnVerifier(manifest));
  });
});

const mainnetManifest = JSON.parse(
  readFileSync(new URL('../../../../vendor/perch/deployments/mainnet.json', import.meta.url), 'utf8'),
) as PerchManifest;

const mainnetFactory = JSON.parse(
  readFileSync(new URL('./factory.mainnet.json', import.meta.url), 'utf8'),
) as {
  network_passphrase: string;
  factory: string;
  account_wasm_hash: string;
  pinned_verifier: string;
};

describe('MAINNET', () => {
  it("is Perch's mainnet manifest plus Nido's factory", () => {
    expect(fromPerchManifest(mainnetManifest, MAINNET.factory)).toEqual(MAINNET);
  });

  it('names the ML-DSA verifier, so new mainnet accounts are hybrid', () => {
    expect(MAINNET.mldsaVerifier).toBeDefined();
    expect(MAINNET.mldsaVerifierName).toBe('perch-mldsa-verifier@0.2.0');
  });
});

describe('parsePerchDeployment: the ML-DSA verifier', () => {
  const { mldsaVerifier, mldsaVerifierName, ...withoutMldsa } = TESTNET;

  it('takes both or neither', () => {
    expect(parsePerchDeployment({ ...TESTNET })).toEqual(TESTNET);
    expect(parsePerchDeployment({ ...withoutMldsa })).toEqual(withoutMldsa);
    expect(() => parsePerchDeployment({ ...withoutMldsa, mldsaVerifier })).toThrow(/go together/);
    expect(() => parsePerchDeployment({ ...withoutMldsa, mldsaVerifierName })).toThrow(/go together/);
  });

  it('refuses another verifier under its field', () => {
    expect(() => parsePerchDeployment({ ...TESTNET, mldsaVerifierName: TESTNET.webauthnVerifierName })).toThrow(
      /perch-mldsa-verifier@/,
    );
    expect(() => parsePerchDeployment({ ...TESTNET, mldsaVerifier: 'GABC' })).toThrow(/not a contract/);
  });
});

describe("Nido's mainnet factory", () => {
  it('is the recorded factory', () => {
    expect(MAINNET.factory).toBe(mainnetFactory.factory);
    expect(mainnetFactory.network_passphrase).toBe(mainnetManifest.network_passphrase);
  });

  it("deploys the manifest's account and pins its verifier", () => {
    expect(mainnetFactory.account_wasm_hash).toBe(mainnetManifest.contracts['perch-account']?.sha256);
    expect(mainnetFactory.pinned_verifier).toBe(manifestWebauthnVerifier(mainnetManifest));
  });
});
