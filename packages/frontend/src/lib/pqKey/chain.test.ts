import { afterEach, describe, expect, it, vi } from "vitest";
import { Address } from "@stellar/stellar-sdk";
import { keyFromSeed } from "./key";
import { devRawRecord, seedToMnemonic } from "./custody";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  enrolKey,
  executeZeroTransfer,
  forgetStoredKey,
  keyTransfer,
  loadStoredKey,
  newKeyRecord,
  NoPrf,
  PENDING_WINDOW_MS,
  saveStoredKey,
  seedFromPhrase,
  settleStoredKey,
  zeroTransfer,
  type StoredKey,
} from "./chain";

const ACCOUNT = "CDXZ5YYKY3VPV7HEVY2LRJW56R6PA75MCQ24Y4M25K376BKAT2AO2RJ6";
const seed = new Uint8Array(32).fill(3);
const key = keyFromSeed(seed);
const record = devRawRecord({ seed, publicKey: key.publicKey, commitment: key.commitment });
const otherSeed = new Uint8Array(32).fill(4);
const otherKey = keyFromSeed(otherSeed);
const other = devRawRecord({ seed: otherSeed, publicKey: otherKey.publicKey, commitment: otherKey.commitment });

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
  it("is kept per account and kind under the wallet's network namespace", () => {
    const store = memoryStore();
    saveStoredKey(ACCOUNT, "registered", { record, pendingUntil: 5 }, store);
    saveStoredKey(ACCOUNT, "test", { record: other }, store);
    expect(store.keys()).toEqual([`nido:testnet:pq-key:${ACCOUNT}`, `nido:testnet:pq-test-key:${ACCOUNT}`]);
    expect(loadStoredKey(ACCOUNT, "registered", store)).toEqual({ record, pendingUntil: 5 });
    expect(loadStoredKey(ACCOUNT, "test", store)).toEqual({ record: other });
    forgetStoredKey(ACCOUNT, "registered", store);
    expect(loadStoredKey(ACCOUNT, "registered", store)).toBeNull();
    expect(loadStoredKey(ACCOUNT, "test", store)).toEqual({ record: other });
  });

  it("reads nothing from a malformed entry", () => {
    const store = memoryStore();
    store.setItem(`nido:testnet:pq-key:${ACCOUNT}`, JSON.stringify({ record: { v: 1 } }));
    expect(loadStoredKey(ACCOUNT, "registered", store)).toBeNull();
  });
});

describe("a pending enrolment", () => {
  const pending: StoredKey = { record, pendingUntil: 1_000 + PENDING_WINDOW_MS };

  it("is kept once the chain holds its key", () => {
    expect(settleStoredKey(pending, record.commitment, 1_000)).toBe("keep");
  });

  it("is waited for while its transaction may still land", () => {
    expect(settleStoredKey(pending, null, 1_000)).toBe("wait");
    expect(settleStoredKey(pending, other.commitment, 1_000)).toBe("wait");
  });

  it("is dropped once it can no longer land", () => {
    expect(settleStoredKey(pending, null, 2_000 + PENDING_WINDOW_MS)).toBe("drop");
    expect(settleStoredKey(pending, other.commitment, 2_000 + PENDING_WINDOW_MS)).toBe("drop");
  });
});

describe("a settled key", () => {
  it("is kept while the chain holds it, or holds none", () => {
    expect(settleStoredKey({ record }, record.commitment, 9e15)).toBe("keep");
    expect(settleStoredKey({ record }, null, 9e15)).toBe("keep");
  });

  it("is dropped once the chain holds a different key", () => {
    expect(settleStoredKey({ record }, other.commitment, 0)).toBe("drop");
  });
});

describe("starting an enrolment", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is refused while an earlier one may still land, and leaves its record", async () => {
    const store = memoryStore();
    vi.stubGlobal("localStorage", store);
    const pending: StoredKey = { record, pendingUntil: Date.now() + PENDING_WINDOW_MS };
    saveStoredKey(ACCOUNT, "test", pending);
    const source = { kind: "test", verifier: ACCOUNT, verifierName: "v@0.0.1", label: "THROWAWAY" } as const;
    await expect(enrolKey(ACCOUNT, source, { allowDevRaw: true })).rejects.toThrow(/may still be landing/);
    expect(loadStoredKey(ACCOUNT, "test")).toEqual(pending);
  });

  it("is refused for a backup key whose phrase was not confirmed first, and stores nothing", async () => {
    const store = memoryStore();
    vi.stubGlobal("localStorage", store);
    const source = { kind: "registered", verifier: ACCOUNT, verifierName: "perch-mldsa-verifier@0.2.0" } as const;
    await expect(enrolKey(ACCOUNT, source, { allowDevRaw: false })).rejects.toThrow(/Confirm the backup key's 24 words/);
    expect(store.keys()).toEqual([]);
  });
});

describe("signing with a backup key's phrase", () => {
  const commitment = bytesToHex(key.commitment);

  it("gives the seed of the key the chain holds", () => {
    expect(bytesToHex(seedFromPhrase(seedToMnemonic(seed), commitment))).toBe(bytesToHex(seed));
  });

  it("refuses another key's phrase, or one that is not a phrase", () => {
    expect(() => seedFromPhrase(seedToMnemonic(otherSeed), commitment)).toThrow(/different key/);
    expect(() => seedFromPhrase("not a phrase", commitment)).toThrow(/24 words/);
  });
});

describe("a new key's record", () => {
  const base = {
    seed,
    publicKey: key.publicKey,
    commitment: key.commitment,
    credentialId: new Uint8Array([1, 2, 3]),
    salt: new Uint8Array(32).fill(9),
  };

  it("is sealed under the passkey's PRF output for either kind", async () => {
    for (const kind of ["registered", "test"] as const) {
      const r = await newKeyRecord({ ...base, kind, prfOutput: new Uint8Array(32).fill(7), allowDevRaw: true });
      expect(r.custody.kind).toBe("prf");
    }
  });

  it("is unencrypted for a test key only when the dev fallback is accepted", async () => {
    await expect(newKeyRecord({ ...base, kind: "test", prfOutput: null, allowDevRaw: false })).rejects.toBeInstanceOf(NoPrf);
    const r = await newKeyRecord({ ...base, kind: "test", prfOutput: null, allowDevRaw: true });
    expect(r.custody.kind).toBe("dev-raw");
  });

  it("keeps no copy of a backup key without PRF: its confirmed phrase is the custody", async () => {
    for (const allowDevRaw of [false, true]) {
      const r = await newKeyRecord({ ...base, kind: "registered", prfOutput: null, allowDevRaw });
      expect(r).toEqual({ v: 1, commitment: bytesToHex(key.commitment), custody: { kind: "phrase" }, backupConfirmed: true });
    }
  });

  it("seals a backup key's copy under PRF on top of its already confirmed phrase", async () => {
    const r = await newKeyRecord({ ...base, kind: "registered", prfOutput: new Uint8Array(32).fill(7), allowDevRaw: false });
    expect(r.custody.kind).toBe("prf");
    expect(r.backupConfirmed).toBe(true);
  });
});

/** The contract call an operation makes: target, function, argument types. */
function callOf(op: ReturnType<typeof zeroTransfer>) {
  const invoke = op.body.type === "invokeHostFunction" ? op.body.invokeHostFunctionOp.hostFunction : null;
  const call = invoke?.type === "hostFunctionTypeInvokeContract" ? invoke.invokeContract : null;
  if (!call) throw new Error("not a contract call");
  return {
    contract: call.contractAddress.type === "scAddressTypeContract" ? "contract" : "other",
    fn: call.functionName.toString(),
    args: call.args.map((a) => a.type),
  };
}

describe("the zero transfer a key signs alone", () => {
  it("moves nothing: transfer(account, account, 0) on the XLM token", () => {
    expect(callOf(zeroTransfer(ACCOUNT))).toEqual({
      contract: "contract",
      fn: "transfer",
      args: ["scvAddress", "scvAddress", "scvI128"],
    });
  });

  it("is that call on the token for a test key, which its grant covers", () => {
    expect(keyTransfer(ACCOUNT, "test").toXDR("base64")).toBe(zeroTransfer(ACCOUNT).toXDR("base64"));
  });

  it("is made by the account itself for a backup key, which its self-admin rule covers", () => {
    const op = keyTransfer(ACCOUNT, "registered");
    expect(op.toXDR("base64")).toBe(executeZeroTransfer(ACCOUNT).toXDR("base64"));
    expect(callOf(op)).toEqual({ contract: "contract", fn: "execute", args: ["scvAddress", "scvSymbol", "scvVec"] });
    const invoke = op.body.type === "invokeHostFunction" ? op.body.invokeHostFunctionOp.hostFunction : null;
    const call = invoke?.type === "hostFunctionTypeInvokeContract" ? invoke.invokeContract : null;
    expect(call && Address.fromScAddress(call.contractAddress).toString()).toBe(ACCOUNT);
  });
});
