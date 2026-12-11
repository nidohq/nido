import { describe, expect, it, vi } from "vitest";
import { verifierAddress, verifierRegistryId } from "@stellar-registry/perch";
import { registeredSource, verifierSource, type RegistryReads } from "./verifierSource";

const TESTNET = "Test SDF Network ; September 2015";
const MAINNET = "Public Global Stellar Network ; September 2015";
const HASH = "d6cf2c4063828b3a33834e6ef194cdd1cbbfd090835c25e204a13e3d9457d963";

/** A registry that has published nothing: every read fails as
 *  `perch/verifiers` does for an unknown name. */
const unpublished: RegistryReads = {
  currentVersion: async () => {
    throw new Error("HostError: Error(Contract, #1)");
  },
  fetchHash: async () => {
    throw new Error("HostError: Error(Contract, #1)");
  },
};

/** A registry that has published `perch-mldsa-verifier@0.2.0`. */
function published(): RegistryReads & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    currentVersion: async (registry, name) => {
      calls.push(`current_version ${registry} ${name}`);
      return "0.2.0";
    },
    fetchHash: async (registry, name, version) => {
      calls.push(`fetch_hash ${registry} ${name} ${version}`);
      return HASH;
    },
  };
}

const testStack = {
  label: "THROWAWAY TEST STACK",
  network: TESTNET,
  verifiersRegistry: "CDW5EAPCOPDWBX2WE3JGZP72RQYN2UU6IKPZL6D5FNXEG6FML57PFSS7",
  mldsaVerifier: "CDXZ5YYKY3VPV7HEVY2LRJW56R6PA75MCQ24Y4M25K376BKAT2AO2RJ6",
  mldsaVerifierName: "perch-mldsa-verifier@0.1.1",
};

describe("the registered verifier", () => {
  it("is none while perch/verifiers has not published it, on either network", async () => {
    expect(await registeredSource(TESTNET, unpublished)).toBeNull();
    expect(await registeredSource(MAINNET, unpublished)).toBeNull();
  });

  it("is the published version at its content address in the real perch/verifiers", async () => {
    const reads = published();
    expect(await registeredSource(TESTNET, reads)).toEqual({
      kind: "registered",
      verifier: verifierAddress(TESTNET, HASH),
      verifierName: "perch-mldsa-verifier@0.2.0",
    });
    const registry = verifierRegistryId(TESTNET);
    expect(reads.calls).toEqual([
      `current_version ${registry} perch-mldsa-verifier`,
      `fetch_hash ${registry} perch-mldsa-verifier 0.2.0`,
    ]);
  });
});

describe("the verifier source", () => {
  it("offers nothing when the verifier is unpublished and the test stack is not loaded", async () => {
    expect(await verifierSource({ network: MAINNET, reads: unpublished, loadTest: async () => null })).toBeNull();
  });

  it("falls back to the test stack's verifier, labelled as a test", async () => {
    expect(await verifierSource({ network: TESTNET, reads: unpublished, loadTest: async () => testStack })).toEqual({
      kind: "test",
      verifier: testStack.mldsaVerifier,
      verifierName: testStack.mldsaVerifierName,
      label: testStack.label,
    });
  });

  it("prefers the registered verifier, without loading the test stack", async () => {
    const loadTest = vi.fn(async () => testStack);
    const source = await verifierSource({ network: TESTNET, reads: published(), loadTest });
    expect(source?.kind).toBe("registered");
    expect(loadTest).not.toHaveBeenCalled();
  });
});
