import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  LABS_BUILD,
  loadTestStack,
  parseTestStack,
  setTestStackEnabled,
  testStackEnabled,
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
  rpcUrl: "https://soroban-testnet.stellar.org",
  factory: "CDDIW3F63PB6ZKMJN7CCGJSCYXTAVAVEEYNS36K2YFEJH7GQ3ADVZSVS",
  accountWasmHash: "2c976bfd98678f3b6fcf5514420a81ef5e5b9fc1c5b6c60ec6f2dd64448479d5",
  docCompiler: "CAYCPM5O6SGGAZOCCAUJ27CZZ7SMHU4VYSA25ZHDMGKILP4Z5RGF467E",
  verifiersRegistry: "CDW5EAPCOPDWBX2WE3JGZP72RQYN2UU6IKPZL6D5FNXEG6FML57PFSS7",
  webauthnVerifier: "CBKABZ4ZJIJ3BEYEXAPFDOF45HBU4MLCAIHUV2Y2NJ37RLRS5OOWVA3C",
  webauthnVerifierName: "perch-webauthn-verifier@0.1.3",
  mldsaVerifier: "CBFDU5AREW4KO73BME7INQDTCXUPBGZEMAQZSYNJBZ3AXZN7JC262M6Z",
  mldsaVerifierName: "perch-mldsa-verifier@0.1.1",
};

describe("the labs setting", () => {
  it("is a testnet-build setting under the wallet's testnet namespace", () => {
    expect(LABS_BUILD).toBe(true);
    expect(testStackSettingKey()).toBe("nido:testnet:labs:perch-test-stack");
  });

  it("is off by default", () => {
    expect(testStackEnabled(memoryStore())).toBe(false);
    expect(testStackEnabled(null)).toBe(false);
  });

  it("turns on and off in this browser", () => {
    const store = memoryStore();
    setTestStackEnabled(true, store);
    expect(testStackEnabled(store)).toBe(true);
    setTestStackEnabled(false, store);
    expect(testStackEnabled(store)).toBe(false);
  });

  it("is off outside a testnet build, whatever storage says", () => {
    const store = memoryStore({ [testStackSettingKey()]: "on" });
    expect(testStackEnabled(store, false)).toBe(false);
  });

  it("is off when storage throws", () => {
    const store = {
      getItem: () => {
        throw new Error("blocked");
      },
    };
    expect(testStackEnabled(store)).toBe(false);
  });
});

describe("loading the test stack", () => {
  it("never imports the config while the setting is off", async () => {
    const importConfig = vi.fn(async () => ({ default: stack }));
    expect(await loadTestStack({ store: memoryStore(), importConfig })).toBeNull();
    expect(await loadTestStack({ store: null, importConfig })).toBeNull();
    expect(importConfig).not.toHaveBeenCalled();
  });

  it("imports and checks the config once opted in", async () => {
    const importConfig = vi.fn(async () => ({ default: stack }));
    const store = memoryStore({ [testStackSettingKey()]: "on" });
    expect(await loadTestStack({ store, importConfig })).toEqual(stack);
    expect(importConfig).toHaveBeenCalledOnce();
  });

  it("refuses a config that is not a labelled testnet throwaway", () => {
    expect(() => parseTestStack({ ...stack, label: "Perch testnet" })).toThrow(/throwaway/);
    expect(() => parseTestStack({ ...stack, network: "Public Global Stellar Network ; September 2015" })).toThrow(/testnet/);
    expect(() => parseTestStack({ ...stack, factory: null })).toThrow(/factory is not set/);
    expect(() => parseTestStack({ ...stack, mldsaVerifierName: "perch-mldsa-verifier" })).toThrow(/<name>@<version>/);
  });

  it("is the committed config's shape", async () => {
    const committed = JSON.parse(readFileSync(join(__dirname, "perch-test-stack.testnet.json"), "utf8"));
    expect(committed.label).toMatch(/THROWAWAY/);
    expect(committed.network).toBe("Test SDF Network ; September 2015");
  });
});

/** Every source file under `dir`. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|astro|mjs|js)$/.test(name) ? [path] : [];
  });
}

describe("the default build", () => {
  const src = join(__dirname, "../..");

  it("names the test-stack config from the labs loader alone", () => {
    const naming = sources(src)
      .filter((f) => !f.endsWith(".test.ts"))
      .filter((f) => readFileSync(f, "utf8").includes("perch-test-stack.testnet.json"))
      .map((f) => relative(src, f));
    expect(naming).toEqual(["lib/labs/testStack.ts"]);
  });

  it("reaches the labs loader from the labs page alone", () => {
    const importing = sources(src)
      .filter((f) => !f.endsWith(".test.ts") && !f.includes("/lib/labs/"))
      .filter((f) => /from\s+["'][^"']*labs\/(testStack|mldsa)/.test(readFileSync(f, "utf8")))
      .map((f) => relative(src, f));
    expect(importing).toEqual(["pages/labs/mldsa/index.astro"]);
  });
});
