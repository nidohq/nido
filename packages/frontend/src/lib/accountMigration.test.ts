// @vitest-environment node
import { beforeAll, describe, expect, it, vi } from "vitest";
import { StrKey } from "@stellar/stellar-sdk";
import type { RegistryCommands } from "./registry/core";
import { testRegistry } from "../test/registryCore";

// The migration runs on a mainnet build here, so the storage network is set
// to mainnet before anything builds a key (the shared test setup sets testnet).
let migrateAccountList: typeof import("./accountMigration").migrateAccountList;
beforeAll(async () => {
  vi.resetModules();
  (await import("@nidohq/passkey-sdk/storage")).setStorageNetwork("mainnet");
  ({ migrateAccountList } = await import("./accountMigration"));
});

const MAIN = StrKey.encodeContract(Buffer.alloc(32, 1)); // mainnet, passkey held here
const VISITED = StrKey.encodeContract(Buffer.alloc(32, 2)); // mainnet, no passkey here
const TESTNET = StrKey.encodeContract(Buffer.alloc(32, 3)); // passkey held, not on mainnet
const SLOW = StrKey.encodeContract(Buffer.alloc(32, 4)); // its origin never answers
const SETUP = StrKey.encodeContract(Buffer.alloc(32, 6)); // a setup started here
const DONE_KEY = "nido:mainnet:registry:migrated:v1";

class MemoryStore {
  values = new Map<string, string>();
  constructor(initial: Record<string, unknown> = {}) {
    for (const [k, v] of Object.entries(initial)) this.values.set(k, typeof v === "string" ? v : JSON.stringify(v));
  }
  getItem(k: string) {
    return this.values.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.values.set(k, v);
  }
  removeItem(k: string) {
    this.values.delete(k);
  }
}

/** Signers (passkey records) this browser holds, what mainnet has deployed, and the registry. */
async function world(
  store: MemoryStore,
  owned: string[],
  onMainnet: string[],
  silent: string[] = [],
  separated: string[] = [],
  setups: { contractId: string; setupKey?: string }[] = [],
) {
  const probes: string[] = [];
  const chainReads: string[] = [];
  const commands = await testRegistry("mainnet", store);
  return {
    probes,
    chainReads,
    commands,
    deps: {
      network: "mainnet" as const,
      store,
      migrate: commands.migrate,
      unfinished: () => setups,
      setupPublicKey: () => new Uint8Array(32).fill(7),
      holdsSigner: async (c: string) => {
        probes.push(c);
        if (separated.includes(c)) return "separated" as const;
        return silent.includes(c) ? null : owned.includes(c);
      },
      deployedHere: async (c: string) => {
        chainReads.push(c);
        return onMainnet.includes(c);
      },
    },
  };
}

const ownedHere = (commands: RegistryCommands) =>
  commands
    .list("owned-here")
    .map((e) => e.key.address)
    .sort();

describe("the sign-in list's one-time migration into the registry (mainnet build)", () => {
  it("keeps a mainnet entry this browser holds a passkey for, as owned here", async () => {
    const store = new MemoryStore({ "nido:testnet:accounts": [MAIN], [`nido:testnet:names:${MAIN}`]: "alice" });
    const { deps, commands } = await world(store, [MAIN], [MAIN]);
    const result = await migrateAccountList(deps);
    expect(result).toEqual({ ran: true, kept: [MAIN], dropped: [], undecided: [] });
    expect(ownedHere(commands)).toEqual([MAIN]);
    expect(commands.list(undefined)[0]!.key).toEqual({ network: "mainnet", address: MAIN });
    expect(store.getItem("nido:mainnet:names:" + MAIN)).toBe("alice");
  });

  it("drops an entry this browser holds no signer for", async () => {
    const store = new MemoryStore({ "nido:testnet:accounts": [MAIN, VISITED], "nido:mainnet:accounts": [VISITED] });
    const { deps, commands } = await world(store, [MAIN], [MAIN, VISITED]);
    const result = await migrateAccountList(deps);
    expect(result.kept).toEqual([MAIN]);
    expect(result.dropped).toEqual([VISITED]);
    expect(commands.list(undefined).map((e) => e.key.address)).toEqual([MAIN]);
  });

  it("drops an address the stored data doesn't place on mainnet and the chain doesn't either", async () => {
    const store = new MemoryStore({ "nido:testnet:accounts": [TESTNET, MAIN] });
    const { deps, chainReads, commands } = await world(store, [TESTNET, MAIN], [MAIN]);
    const result = await migrateAccountList(deps);
    expect(result.kept).toEqual([MAIN]);
    expect(result.dropped).toEqual([TESTNET]);
    expect(chainReads.sort()).toEqual([MAIN, TESTNET].sort());
    expect(ownedHere(commands)).toEqual([MAIN]);
  });

  it("asks the chain only about entries whose network the store doesn't say", async () => {
    const store = new MemoryStore({ "nido:mainnet:accounts": [MAIN] });
    const { deps, chainReads } = await world(store, [MAIN], []);
    expect((await migrateAccountList(deps)).kept).toEqual([MAIN]);
    expect(chainReads).toEqual([]);
  });

  it("keeps a setup started here as a setup, never as owned here", async () => {
    const store = new MemoryStore();
    const { deps, commands } = await world(store, [], [], [], [], [
      { contractId: SETUP, setupKey: "ab".repeat(32) },
      { contractId: SLOW },
    ]);
    await migrateAccountList(deps);
    expect(commands.list(undefined).map((e) => [e.key.address, e.state])).toEqual(
      [
        [SETUP, "pending"],
        [SLOW, "unfinished"],
      ].sort(([a], [b]) => a!.localeCompare(b!)),
    );
  });

  it("removes the mistaken testnet-namespace list and its setup entries once done", async () => {
    const store = new MemoryStore({
      "nido:testnet:accounts": [MAIN],
      "nido:testnet:pending": [{ contractId: SLOW, setupKey: "secret" }],
      "nido:testnet:pending:ts": { [SLOW]: 1 },
      [`passkey:${MAIN}:credentialId`]: "cred",
    });
    const { deps } = await world(store, [MAIN], [MAIN]);
    await migrateAccountList(deps);
    for (const key of ["accounts", "pending", "pending:ts"]) expect(store.getItem(`nido:testnet:${key}`)).toBeNull();
    // No passkey record is touched.
    expect(store.getItem(`passkey:${MAIN}:credentialId`)).toBe("cred");
    expect(store.getItem(DONE_KEY)).not.toBeNull();
  });

  it("is a no-op on a second run", async () => {
    const store = new MemoryStore({ "nido:testnet:accounts": [MAIN, VISITED] });
    const first = await world(store, [MAIN], [MAIN, VISITED]);
    await migrateAccountList(first.deps);
    const registry = store.getItem("nido:mainnet:registry");

    // Even an entry written since, which the rule would drop, is left alone.
    store.setItem("nido:mainnet:accounts", JSON.stringify([MAIN, VISITED]));
    const again = await world(store, [MAIN], [MAIN, VISITED]);
    expect(await migrateAccountList(again.deps)).toEqual({ ran: false, kept: [], dropped: [], undecided: [] });
    expect(again.probes).toEqual([]);
    expect(store.getItem("nido:mainnet:registry")).toBe(registry);
  });

  it("leaves an entry it couldn't check for the next run, and doesn't finish", async () => {
    const store = new MemoryStore({ "nido:testnet:accounts": [MAIN, SLOW, VISITED] });
    const first = await world(store, [MAIN], [MAIN, SLOW], [SLOW]);
    expect(await migrateAccountList(first.deps)).toEqual({
      ran: true,
      kept: [MAIN],
      dropped: [VISITED],
      undecided: [SLOW],
    });
    expect(ownedHere(first.commands)).toEqual([MAIN]);
    // The legacy list survives until every entry is decided.
    expect(JSON.parse(store.getItem("nido:testnet:accounts")!)).toEqual([MAIN, SLOW, VISITED]);
    expect(store.getItem(DONE_KEY)).toBeNull();

    const second = await world(store, [MAIN, SLOW], [MAIN, SLOW]);
    const result = await migrateAccountList(second.deps);
    expect(result.kept.sort()).toEqual([MAIN, SLOW].sort());
    expect(ownedHere(second.commands)).toEqual([MAIN, SLOW].sort());
    expect(store.getItem("nido:testnet:accounts")).toBeNull();
  });

  it("keeps an entry whose origin answers that it can't tell, and finishes", async () => {
    // WebKit: the framed account origin sees storage apart from its own, on
    // every load, so asking again would never decide it.
    const store = new MemoryStore({ "nido:mainnet:accounts": [MAIN, VISITED] });
    const first = await world(store, [], [], [], [MAIN]);
    expect(await migrateAccountList(first.deps)).toEqual({ ran: true, kept: [MAIN], dropped: [VISITED], undecided: [] });
    expect(first.chainReads).toEqual([]);
    expect(ownedHere(first.commands)).toEqual([MAIN]);
    expect(store.getItem(DONE_KEY)).not.toBeNull();

    const again = await world(store, [], [], [], [MAIN]);
    expect((await migrateAccountList(again.deps)).ran).toBe(false);
    expect(again.probes).toEqual([]);
  });

  it("carries over a mistaken-list entry whose origin can't tell only if mainnet holds it", async () => {
    const store = new MemoryStore({ "nido:testnet:accounts": [MAIN, TESTNET] });
    const { deps, commands } = await world(store, [], [MAIN], [], [MAIN, TESTNET]);
    expect(await migrateAccountList(deps)).toEqual({ ran: true, kept: [MAIN], dropped: [TESTNET], undecided: [] });
    expect(ownedHere(commands)).toEqual([MAIN]);
    expect(store.getItem("nido:testnet:accounts")).toBeNull();
  });

  it("treats a failed probe or chain read as undecided, never as a drop", async () => {
    const store = new MemoryStore({ "nido:testnet:accounts": [MAIN] });
    const { deps, commands } = await world(store, [], []);
    const result = await migrateAccountList({
      ...deps,
      holdsSigner: async () => true,
      deployedHere: async () => {
        throw new Error("rpc down");
      },
    });
    expect(result).toEqual({ ran: true, kept: [], dropped: [], undecided: [MAIN] });
    expect(commands.list(undefined)).toEqual([]);
    expect(JSON.parse(store.getItem("nido:testnet:accounts")!)).toEqual([MAIN]);
  });
});
