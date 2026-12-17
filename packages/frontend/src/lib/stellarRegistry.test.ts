import { describe, it, expect } from "vitest";
import { Address, scValToNative } from "@stellar/stellar-sdk";
import { moveLegacyNidoKeys } from "@nidohq/passkey-sdk/storage";
import {
  classifyRegistryName,
  hasPendingRegistryRequest,
  isNoSuchAccount,
  preauthorizeAccountArgs,
  registryDisplayName,
  saveRegistryRequest,
  STELLAR_REGISTRY_NIDO,
} from "./stellarRegistry";
import { buildOperation } from "./signing/operationBuilders";
import { invokeContractOf } from "./testXdr";

const C1 = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
const C2 = "CCV2XK5LVOV2XK5LVOV2XK5LVOV2XK5LVOV2XK5LVOV2XK5LVOV2XMCW";
const DAY = 24 * 60 * 60 * 1000;

function memoryStore(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
    key: (i) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  };
}

describe("classifyRegistryName", () => {
  it("is available when the name resolves to nothing", () => {
    expect(classifyRegistryName(null, C1)).toBe("available");
  });
  it("is listed when the name resolves to this account", () => {
    expect(classifyRegistryName(C1, C1)).toBe("listed");
  });
  it("is taken when the name resolves to another address", () => {
    expect(classifyRegistryName(C2, C1)).toBe("taken");
  });
});

describe("isNoSuchAccount", () => {
  it("matches the registry's NoSuchAccountRegistered only", () => {
    expect(isNoSuchAccount(new Error("simulateView fetch_account_id: HostError: Error(Contract, #23)"))).toBe(true);
    expect(isNoSuchAccount(new Error("HostError: Error(Contract, #2)"))).toBe(false);
    expect(isNoSuchAccount(new Error("HostError: Error(Contract, #230)"))).toBe(false);
  });
});

describe("a pending request", () => {
  it("lasts as long as the registry keeps the preauthorization", () => {
    const store = memoryStore();
    saveRegistryRequest(C1, "alice", 0, store);
    expect(hasPendingRegistryRequest(C1, "alice", 6 * DAY, store)).toBe(true);
    expect(hasPendingRegistryRequest(C1, "alice", 7 * DAY, store)).toBe(false);
  });
  it("is for one account and one name", () => {
    const store = memoryStore();
    saveRegistryRequest(C1, "alice", 0, store);
    expect(hasPendingRegistryRequest(C2, "alice", 0, store)).toBe(false);
    expect(hasPendingRegistryRequest(C1, "bob", 0, store)).toBe(false);
  });
});

describe("the pending request's storage key", () => {
  it("is namespaced by network, so the legacy-key move leaves it alone", () => {
    const store = memoryStore();
    saveRegistryRequest(C1, "alice", 0, store);
    expect(moveLegacyNidoKeys(store)).toBe(0);
    expect(hasPendingRegistryRequest(C1, "alice", 0, store)).toBe(true);
  });
});

describe("registry-name-request", () => {
  it("writes names as nido/<name>", () => {
    expect(registryDisplayName("alice")).toBe("nido/alice");
  });

  it("names the account and makes it the owner", () => {
    const [name, address, owner] = preauthorizeAccountArgs("alice", C1).map((v) => scValToNative(v));
    expect(name).toBe("alice");
    expect(address).toBe(C1);
    expect(owner).toBe(C1);
  });

  it("builds preauthorize_account on testnet's nido subregistry", async () => {
    const op = await buildOperation({ type: "registry-name-request", name: "alice" }, C1);
    const call = invokeContractOf(op);
    expect(Address.fromScAddress(call.contractAddress).toString()).toBe(C1);
    expect(STELLAR_REGISTRY_NIDO).toBe("CDTMMWLBD2F4OCQXTJYNVUFXOWGAPA3OQBZPPZUINN7VITCKOAVXRG4T");
    expect(call.functionName.toString()).toBe("execute");
    expect(call.args.map((v) => scValToNative(v))).toEqual([
      STELLAR_REGISTRY_NIDO,
      "preauthorize_account",
      ["alice", C1, C1],
    ]);
  });

  it("refuses a name Nido wouldn't claim", async () => {
    await expect(buildOperation({ type: "registry-name-request", name: "Alice" }, C1)).rejects.toThrow(/can't be requested/);
  });
});
