// @vitest-environment node
import { describe, expect, it } from "vitest";
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import type { LedgerSnapshot } from "@nidohq/registry/types";
import { testRegistry } from "../../test/registryCore";
import { answerBridgeRequest, NIDO_STORAGE_REQUEST, FIRST_PARTY_KEY } from "../nidoSharedStorage";
import { reconcileApexList } from "./apexList";
import { underLock } from "./core";
import { instanceKey } from "./ledger";

const RESERVED = StrKey.encodeContract(Buffer.alloc(32, 1));
const STRANGER = StrKey.encodeContract(Buffer.alloc(32, 2));
const NOTED = StrKey.encodeContract(Buffer.alloc(32, 3));
const ABANDONED = StrKey.encodeContract(Buffer.alloc(32, 4));
const SECRET = "ab".repeat(32);

class MemoryStore {
  values = new Map<string, string>();
  get length() {
    return this.values.size;
  }
  key(i: number) {
    return [...this.values.keys()][i] ?? null;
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


/** A fake chain: `deployed` hold a contract instance; every other key is absent. */
function chain(deployed: string[]) {
  const reads: number[] = [];
  const byKey = new Map(deployed.map((c) => [Buffer.from(instanceKey(c)).toString("hex"), c]));
  return {
    reads,
    deploy: (contract: string) => byKey.set(Buffer.from(instanceKey(contract)).toString("hex"), contract),
    readLedger: async (keys: Uint8Array[]): Promise<LedgerSnapshot> => {
      reads.push(keys.length);
      const entries = [];
      const absentKeys = [];
      for (const k of keys) {
        const contract = byKey.get(Buffer.from(k).toString("hex"));
        if (!contract) {
          absentKeys.push(k);
          continue;
        }
        const entry = new xdr.LedgerEntry({
          lastModifiedLedgerSeq: 1,
          data: xdr.LedgerEntryData.contractData(
            new xdr.ContractDataEntry({
              ext: xdr.ExtensionPoint.v0(),
              contract: Address.fromString(contract).toScAddress(),
              key: xdr.ScVal.scvLedgerKeyContractInstance(),
              durability: xdr.ContractDataDurability.persistent,
              val: xdr.ScVal.scvContractInstance(
                new xdr.ScContractInstance({
                  executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 7)),
                  storage: null,
                }),
              ),
            }),
          ),
          ext: xdr.LedgerEntryExt.v0(),
        });
        entries.push({ entryXdr: new Uint8Array(entry.toXDR()), liveUntilLedger: 1000 });
      }
      return { protocolVersion: 0, sequence: 100, closeTime: 0n, entries, absentKeys };
    },
  };
}

async function apex(opts: { deployed?: string[]; setups?: { contractId: string; setupKey?: string }[] } = {}) {
  const store = new MemoryStore();
  store.setItem(FIRST_PARTY_KEY, "1");
  const commands = await testRegistry("testnet", store);
  const { readLedger: readChain, reads, deploy } = chain(opts.deployed ?? []);
  const setups = opts.setups ?? [];
  /** Runs in place of the next ledger reads, when a test sets it. */
  const ledger: { read: (keys: Uint8Array[]) => Promise<LedgerSnapshot> } = { read: readChain };
  const readLedger = (keys: Uint8Array[]) => ledger.read(keys);
  const pass = (migrated = true) =>
    reconcileApexList({
      network: "testnet",
      commands: underLock(commands, "nido:testnet:registry", null),
      store,
      unfinished: () => setups,
      readLedger,
      instanceKey,
      migrated,
    });
  const states = () => Object.fromEntries(commands.list(undefined).map((e) => [e.key.address, e.state]));
  const projected = () => JSON.parse(store.getItem("nido:testnet:accounts") ?? "[]") as string[];
  return { store, commands, pass, states, projected, reads, deploy, setups, ledger, readChain };
}

const key = (address: string) => ({ network: "testnet" as const, address });

/** What the storage bridge does when an account origin reports itself active. */
function reportThroughBridge(store: MemoryStore, contractId: string) {
  const origin = `https://${contractId.toLowerCase()}.nido.fyi`;
  const response = answerBridgeRequest(
    {
      origin,
      fromParent: true,
      data: { type: NIDO_STORAGE_REQUEST, id: "1", snapshot: { accounts: [contractId], pending: [], names: {} } },
    },
    "nido.fyi",
    store,
  );
  expect(response?.separated).toBeUndefined();
}

describe("the apex's account list: the bridge's inbox", () => {
  it("finishes a setup this apex reserved, once its origin reports it and the chain shows it", async () => {
    const a = await apex({ deployed: [RESERVED], setups: [{ contractId: RESERVED, setupKey: SECRET }] });
    a.commands.reserve(key(RESERVED), new Uint8Array(32).fill(9));
    reportThroughBridge(a.store, RESERVED);

    const result = await a.pass();
    expect(result.finished).toEqual([RESERVED]);
    expect(a.states()).toEqual({ [RESERVED]: "owned-here" });
    expect(a.projected()).toEqual([RESERVED]);
  });

  it("keeps a reported setup in the inbox while the chain shows nothing there, and finishes it later", async () => {
    const a = await apex({ setups: [{ contractId: RESERVED, setupKey: SECRET }] });
    a.commands.reserve(key(RESERVED), new Uint8Array(32).fill(9));
    reportThroughBridge(a.store, RESERVED);

    await a.pass();
    expect(a.states()).toEqual({ [RESERVED]: "pending" });
    // Undecided: the report stays for the next pass, which no longer needs
    // the account origin to report again.
    expect(a.projected()).toEqual([RESERVED]);
    expect(JSON.parse(a.store.getItem("nido:testnet:pending")!)).toEqual([{ contractId: RESERVED, setupKey: SECRET }]);

    a.deploy(RESERVED);
    await a.pass();
    expect(a.states()).toEqual({ [RESERVED]: "owned-here" });
    expect(a.projected()).toEqual([RESERVED]);
  });

  it("builds the contract instance's key exactly as the core does", async () => {
    const a = await apex({ setups: [{ contractId: RESERVED, setupKey: SECRET }] });
    a.commands.reserve(key(RESERVED), new Uint8Array(32).fill(9));
    const empty = { protocolVersion: 0, sequence: 0, closeTime: 0n, entries: [], absentKeys: [] };
    const outcome = a.commands.finishSetup(key(RESERVED), empty);
    expect(outcome.tag).toBe("needs-state");
    expect(outcome.val).toEqual([instanceKey(RESERVED)]);
  });

  it("runs every command under the registry's lock", async () => {
    const store = new MemoryStore();
    const names: string[] = [];
    const locks = {
      request: (name: string, callback: () => unknown) => {
        names.push(name);
        return Promise.resolve(callback());
      },
    } as unknown as Pick<LockManager, "request">;
    const locked = underLock(await testRegistry("testnet", store), "nido:testnet:registry", locks);
    await locked.reserve(key(RESERVED), new Uint8Array(32).fill(9));
    await locked.list(undefined);
    expect(names).toEqual(["nido:testnet:registry", "nido:testnet:registry"]);
    await expect(locked.reserve(key(RESERVED), new Uint8Array(32).fill(8))).rejects.toMatchObject({ tag: "wrong-state" });
  });

  it("never lists an account origin that reports itself with no reservation here", async () => {
    // Deployed, and its own origin says it is active: neither makes it owned here.
    const a = await apex({ deployed: [STRANGER] });
    reportThroughBridge(a.store, STRANGER);
    expect(a.projected()).toEqual([STRANGER]);

    await a.pass();
    expect(a.states()).toEqual({});
    expect(a.projected()).toEqual([]);
  });

  it("does not turn a known account into an owned one on its origin's word", async () => {
    const a = await apex({ deployed: [NOTED] });
    const noted = a.commands.note(key(NOTED), (await chain([NOTED]).readLedger([instanceKey(NOTED)])));
    expect(noted.tag).toBe("done");
    reportThroughBridge(a.store, NOTED);

    await a.pass();
    expect(a.states()).toEqual({ [NOTED]: "known" });
    expect(a.projected()).toEqual([]);
  });

  it("still lists and projects an owned account when the chain cannot be read", async () => {
    const a = await apex({ deployed: [RESERVED], setups: [{ contractId: RESERVED, setupKey: SECRET }] });
    a.commands.reserve(key(RESERVED), new Uint8Array(32).fill(9));
    reportThroughBridge(a.store, RESERVED);
    await a.pass();
    expect(a.states()).toEqual({ [RESERVED]: "owned-here" });

    a.setups.push({ contractId: ABANDONED, setupKey: SECRET });
    a.commands.reserve(key(ABANDONED), new Uint8Array(32).fill(8));
    reportThroughBridge(a.store, ABANDONED);
    a.ledger.read = async () => {
      throw new TypeError("Failed to fetch");
    };

    const result = await a.pass();
    expect(result.finished).toEqual([]);
    expect(result.entries.map((e) => e.key.address).sort()).toEqual([RESERVED, ABANDONED].sort());
    expect(a.states()).toEqual({ [RESERVED]: "owned-here", [ABANDONED]: "pending" });
    // The undecided report stays in the inbox for the next pass.
    expect(a.projected().sort()).toEqual([RESERVED, ABANDONED].sort());
  });

  it("writes nothing over the lists before the one-time migration is done", async () => {
    const a = await apex({ deployed: [STRANGER] });
    reportThroughBridge(a.store, STRANGER);
    await a.pass(false);
    expect(a.projected()).toEqual([STRANGER]);
  });
});

describe("the apex's account list: setups", () => {
  it("marks a pending setup unfinished once the host no longer holds its secret", async () => {
    const a = await apex({ deployed: [RESERVED], setups: [{ contractId: RESERVED }] });
    a.commands.reserve(key(RESERVED), new Uint8Array(32).fill(9));
    await a.pass();
    expect(a.states()).toEqual({ [RESERVED]: "unfinished" });
    expect(JSON.parse(a.store.getItem("nido:testnet:pending")!)).toEqual([{ contractId: RESERVED }]);
  });

  it("keeps a setup reserved while the pass was reading the chain, with its secret", async () => {
    const a = await apex({ setups: [{ contractId: RESERVED, setupKey: SECRET }] });
    a.commands.reserve(key(RESERVED), new Uint8Array(32).fill(9));
    reportThroughBridge(a.store, RESERVED);
    // Another tab starts a setup during this pass's first ledger read.
    a.ledger.read = (keys) => {
      a.ledger.read = a.readChain;
      a.commands.reserve(key(ABANDONED), new Uint8Array(32).fill(8));
      a.setups.push({ contractId: ABANDONED, setupKey: SECRET });
      return a.readChain(keys);
    };

    await a.pass();
    expect(a.states()).toEqual({ [RESERVED]: "pending", [ABANDONED]: "pending" });
    expect(JSON.parse(a.store.getItem("nido:testnet:pending")!)).toEqual(
      expect.arrayContaining([
        { contractId: RESERVED, setupKey: SECRET },
        { contractId: ABANDONED, setupKey: SECRET },
      ]),
    );
  });

  it("keeps a secret saved before its reservation, and reserves it with the secret intact", async () => {
    const a = await apex({ setups: [{ contractId: RESERVED, setupKey: SECRET }] });
    a.store.setItem("nido:testnet:pending", JSON.stringify(a.setups));
    const pending = () => JSON.parse(a.store.getItem("nido:testnet:pending")!);

    await a.pass();
    expect(a.states()).toEqual({});
    expect(pending()).toEqual([{ contractId: RESERVED, setupKey: SECRET }]);

    a.commands.reserve(key(RESERVED), new Uint8Array(32).fill(9));
    await a.pass();
    expect(a.states()).toEqual({ [RESERVED]: "pending" });
    expect(pending()).toEqual([{ contractId: RESERVED, setupKey: SECRET }]);
  });

  it("does not keep the secret of a setup that was removed", async () => {
    const a = await apex({ setups: [{ contractId: RESERVED, setupKey: SECRET }] });
    a.store.setItem("nido:testnet:pending", JSON.stringify(a.setups));
    a.commands.reserve(key(RESERVED), new Uint8Array(32).fill(9));
    a.commands.remove(key(RESERVED));

    await a.pass();
    expect(a.states()).toEqual({});
    expect(JSON.parse(a.store.getItem("nido:testnet:pending")!)).toEqual([]);
  });

  it("removes an unfinished setup whose address holds no account, and keeps one that does", async () => {
    const a = await apex({ deployed: [RESERVED], setups: [] });
    a.commands.reserve(key(RESERVED), new Uint8Array(32).fill(9));
    a.commands.reserve(key(ABANDONED), new Uint8Array(32).fill(8));
    await a.pass();
    expect(a.states()).toEqual({ [RESERVED]: "unfinished" });
    const exported = JSON.parse(new TextDecoder().decode(a.commands.export()));
    expect(exported.records.find((r: { address: string }) => r.address === ABANDONED).removed).toBe(true);
  });
});
