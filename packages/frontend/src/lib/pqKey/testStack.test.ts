import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  isPreviewHost,
  loadTestStack,
  parseTestStack,
  setTestStackEnabled,
  TEST_STACK_BUILD,
  testStackEnabled,
  testStackOffered,
  testStackSettingKey,
} from "./testStack";

function memoryStore(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

const stack = {
  label: "THROWAWAY TEST STACK (perch-test-stack): testnet only.",
  network: "Test SDF Network ; September 2015",
  verifiersRegistry: "CDW5EAPCOPDWBX2WE3JGZP72RQYN2UU6IKPZL6D5FNXEG6FML57PFSS7",
  mldsaVerifier: "CDXZ5YYKY3VPV7HEVY2LRJW56R6PA75MCQ24Y4M25K376BKAT2AO2RJ6",
  mldsaVerifierName: "perch-mldsa-verifier@0.1.1",
};

const PREVIEW = "cabcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz234--404.test.nido.fyi";
const on = () => memoryStore({ [testStackSettingKey()]: "on" });

describe("where the test verifier is offered", () => {
  it("is a testnet-build setting under the wallet's testnet namespace", () => {
    expect(TEST_STACK_BUILD).toBe(true);
    expect(testStackSettingKey()).toBe("nido:testnet:labs:perch-test-stack");
  });

  it("is offered on PR previews and local development only", () => {
    for (const host of ["404.test.nido.fyi", PREVIEW, "nido.localhost:4321", "cabc.nido.localhost:4321"]) {
      expect([host, isPreviewHost(host)]).toEqual([host, true]);
    }
    for (const host of ["test.nido.fyi", "cabc.test.nido.fyi", "nido.fyi", "cabc.nido.fyi", "alice.test.nido.fyi"]) {
      expect([host, isPreviewHost(host)]).toEqual([host, false]);
    }
  });

  it("is never offered outside a testnet build", () => {
    expect(testStackOffered(PREVIEW, false)).toBe(false);
    expect(testStackEnabled(on(), PREVIEW, false)).toBe(false);
  });
});

describe("the setting", () => {
  it("is off by default", () => {
    expect(testStackEnabled(memoryStore(), PREVIEW)).toBe(false);
    expect(testStackEnabled(null, PREVIEW)).toBe(false);
  });

  it("turns on and off in this browser", () => {
    const store = memoryStore();
    setTestStackEnabled(true, store);
    expect(testStackEnabled(store, PREVIEW)).toBe(true);
    setTestStackEnabled(false, store);
    expect(testStackEnabled(store, PREVIEW)).toBe(false);
  });

  it("is off on test.nido.fyi and mainnet hosts whatever storage says", () => {
    expect(testStackEnabled(on(), "cabc.test.nido.fyi")).toBe(false);
    expect(testStackEnabled(on(), "cabc.nido.fyi")).toBe(false);
  });

  it("is off when storage throws", () => {
    const store = {
      getItem: () => {
        throw new Error("blocked");
      },
    };
    expect(testStackEnabled(store, PREVIEW)).toBe(false);
  });
});

describe("loading the test stack", () => {
  it("never imports the config while the setting is off or off a preview", async () => {
    const importConfig = vi.fn(async () => ({ default: stack }));
    expect(await loadTestStack({ store: memoryStore(), host: PREVIEW, importConfig })).toBeNull();
    expect(await loadTestStack({ store: null, host: PREVIEW, importConfig })).toBeNull();
    expect(await loadTestStack({ store: on(), host: "cabc.test.nido.fyi", importConfig })).toBeNull();
    expect(importConfig).not.toHaveBeenCalled();
  });

  it("imports and checks the config once opted in on a preview", async () => {
    const importConfig = vi.fn(async () => ({ default: stack }));
    expect(await loadTestStack({ store: on(), host: PREVIEW, importConfig })).toEqual(stack);
    expect(importConfig).toHaveBeenCalledOnce();
  });

  it("refuses a config that is not a labelled testnet throwaway", () => {
    expect(() => parseTestStack({ ...stack, label: "Perch testnet" })).toThrow(/throwaway/);
    expect(() => parseTestStack({ ...stack, network: "Public Global Stellar Network ; September 2015" })).toThrow(/testnet/);
    expect(() => parseTestStack({ ...stack, mldsaVerifier: null })).toThrow(/mldsaVerifier is not set/);
    expect(() => parseTestStack({ ...stack, mldsaVerifierName: "perch-mldsa-verifier" })).toThrow(/<name>@<version>/);
  });

  it("parses the committed config", () => {
    const committed = JSON.parse(readFileSync(join(__dirname, "perch-test-stack.testnet.json"), "utf8"));
    expect(parseTestStack(committed).mldsaVerifierName).toMatch(/^perch-mldsa-verifier@/);
  });
});
