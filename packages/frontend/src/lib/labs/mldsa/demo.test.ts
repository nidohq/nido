import { describe, expect, it } from "vitest";
import { devRawRecord } from "./custody";
import { demoStateKey, loadDemoState, PENDING_WINDOW_MS, saveDemoState, settlePending } from "./demo";
import { keyFromSeed, newSeed } from "./key";

function memoryStore() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

const factory = "CDDIW3F63PB6ZKMJN7CCGJSCYXTAVAVEEYNS36K2YFEJH7GQ3ADVZSVS";
const docHash = "ab".repeat(32);

function record() {
  const seed = newSeed();
  const key = keyFromSeed(seed);
  return devRawRecord({ seed, publicKey: key.publicKey, commitment: key.commitment });
}

describe("a pending enrolment", () => {
  it("survives a reload with its document hash and expiry", () => {
    const store = memoryStore();
    const pendingKey = record();
    saveDemoState({ v: 1, factory, pendingKey, pendingDocHash: docHash, pendingUntil: 1_000 }, store);
    const loaded = loadDemoState({ factory }, store);
    expect(loaded.pendingKey).toEqual(pendingKey);
    expect(loaded.pendingDocHash).toBe(docHash);
    expect(loaded.pendingUntil).toBe(1_000);
    expect(loaded.key).toBeUndefined();
  });

  it("is dropped on load when its record is malformed or a field is missing", () => {
    const store = memoryStore();
    const broken = [
      { pendingKey: { ...record(), commitment: "zz" }, pendingDocHash: docHash, pendingUntil: 1_000 },
      { pendingKey: record(), pendingUntil: 1_000 },
      { pendingKey: record(), pendingDocHash: docHash },
    ];
    for (const fields of broken) {
      store.setItem(demoStateKey(), JSON.stringify({ v: 1, factory, ...fields }));
      expect(loadDemoState({ factory }, store)).toEqual({ v: 1, factory });
    }
  });

  const pending = { docHash, until: 1_000 };
  const other = "cd".repeat(32);

  it("is promoted when the account applied its document, however late", () => {
    expect(settlePending(pending, docHash, 500)).toBe("promote");
    expect(settlePending(pending, docHash, 5_000)).toBe("promote");
  });

  it("waits while its transaction can still land", () => {
    expect(settlePending(pending, other, 500)).toBe("wait");
    expect(settlePending(pending, null, 1_000)).toBe("wait");
  });

  it("is dropped once its transaction can no longer land", () => {
    expect(settlePending(pending, other, 1_001)).toBe("drop");
    expect(settlePending(pending, null, 1_001)).toBe("drop");
  });

  it("stays pending for the transaction's time bound and a minute", () => {
    expect(PENDING_WINDOW_MS).toBe(360_000);
  });
});
