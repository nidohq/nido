import { describe, expect, it } from "vitest";
import { keyFromSeed } from "./key";
import { devRawRecord } from "./custody";
import { forgetStoredKey, loadStoredKey, PENDING_WINDOW_MS, saveStoredKey, settleStoredKey, zeroTransfer, type StoredKey } from "./chain";

const ACCOUNT = "CDXZ5YYKY3VPV7HEVY2LRJW56R6PA75MCQ24Y4M25K376BKAT2AO2RJ6";
const seed = new Uint8Array(32).fill(3);
const key = keyFromSeed(seed);
const record = devRawRecord({ seed, publicKey: key.publicKey, commitment: key.commitment });

function memoryStore() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    keys: () => [...m.keys()],
  };
}

describe("the stored key", () => {
  it("is kept per account under the wallet's network namespace", () => {
    const store = memoryStore();
    saveStoredKey(ACCOUNT, { record, kind: "test", pendingUntil: 5 }, store);
    expect(store.keys()).toEqual([`nido:testnet:pq-key:${ACCOUNT}`]);
    expect(loadStoredKey(ACCOUNT, store)).toEqual({ record, kind: "test", pendingUntil: 5 });
    forgetStoredKey(ACCOUNT, store);
    expect(loadStoredKey(ACCOUNT, store)).toBeNull();
  });

  it("reads nothing from a malformed entry", () => {
    const store = memoryStore();
    store.setItem(`nido:testnet:pq-key:${ACCOUNT}`, JSON.stringify({ record: { v: 1 }, kind: "test" }));
    expect(loadStoredKey(ACCOUNT, store)).toBeNull();
    store.setItem(`nido:testnet:pq-key:${ACCOUNT}`, JSON.stringify({ record, kind: "other" }));
    expect(loadStoredKey(ACCOUNT, store)).toBeNull();
  });
});

describe("a pending enrolment", () => {
  const pending: StoredKey = { record, kind: "registered", pendingUntil: 1_000 + PENDING_WINDOW_MS };

  it("is kept once the chain holds the key", () => {
    expect(settleStoredKey(pending, true, 1_000)).toBe("keep");
  });

  it("is waited for while its transaction may still land", () => {
    expect(settleStoredKey(pending, false, 1_000)).toBe("wait");
  });

  it("is dropped once it can no longer land", () => {
    expect(settleStoredKey(pending, false, 2_000 + PENDING_WINDOW_MS)).toBe("drop");
  });

  it("leaves a settled key alone", () => {
    expect(settleStoredKey({ record, kind: "registered" }, false, 9e15)).toBe("keep");
  });
});

describe("the test transfer", () => {
  it("moves nothing: transfer(account, account, 0) on the XLM token", () => {
    const op = zeroTransfer(ACCOUNT);
    const invoke = op.body.type === "invokeHostFunction" ? op.body.invokeHostFunctionOp.hostFunction : null;
    expect(invoke?.type).toBe("hostFunctionTypeInvokeContract");
    const call = invoke!.type === "hostFunctionTypeInvokeContract" ? invoke!.invokeContract : null;
    expect(call?.functionName.toString()).toBe("transfer");
    expect(call?.args.map((a) => a.type)).toEqual(["scvAddress", "scvAddress", "scvI128"]);
  });
});
