// The built component, called from Node through its generated bindings,
// with an in-memory store and stamper and a verifier that always refuses:
// the host the browser will be, minus localStorage.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { StrKey, xdr } from "@stellar/stellar-sdk";
import { instantiate } from "../dist/registry.js";

const PK = new Uint8Array(32).fill(9);

/** A fresh component over fresh host state. */
async function registry({ conflicts = 0 } = {}) {
  const host = { bytes: undefined, counter: 0n, swaps: 0, conflicts, checks: 0 };
  const store = {
    load: () => host.bytes,
    swap(expected, next) {
      host.swaps++;
      if (host.conflicts > 0) {
        host.conflicts--;
        return false;
      }
      const same =
        expected === undefined
          ? host.bytes === undefined
          : host.bytes !== undefined && Buffer.from(expected).equals(Buffer.from(host.bytes));
      if (!same) return false;
      host.bytes = new Uint8Array(next);
      return true;
    },
  };
  const stamper = { next: () => ({ device: "node", counter: ++host.counter }) };
  const verifier = {
    check(passphrase) {
      host.checks++;
      host.passphrases = [...(host.passphrases ?? []), passphrase];
      return { tag: "refused", val: "this wallet cannot check ownership proofs yet" };
    },
  };
  const ports = { store, stamper, verifier, types: {} };
  // The bindings' types name each import with its version; the bindings
  // themselves read it without one. Both are given.
  const imports = Object.fromEntries(
    Object.entries(ports).flatMap(([name, port]) => [
      [`nido:registry/${name}@0.2.0`, port],
      [`nido:registry/${name}`, port],
    ]),
  );
  const component = await instantiate(
    async (path) => WebAssembly.compile(await readFile(new URL(`../dist/${path}`, import.meta.url))),
    imports,
  );
  return { commands: component.commands, host };
}

const address = (fill) => StrKey.encodeContract(Buffer.alloc(32, fill));
const testnet = (fill) => ({ network: "testnet", address: address(fill) });

/** The error a command threw: jco throws the WIT error as the payload. */
function errorOf(run) {
  try {
    run();
  } catch (e) {
    return e.payload ?? e;
  }
  assert.fail("expected the command to fail");
}

function snapshot({ entries = [], absentKeys = [] } = {}) {
  return { protocolVersion: 25, sequence: 100, closeTime: 0n, entries, absentKeys };
}

/** A ledger snapshot holding the contract instance at `fill`'s address. */
function deployed(fill) {
  const entry = new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 1,
    data: xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: new xdr.ExtensionPoint(0),
        contract: xdr.ScAddress.scAddressTypeContract(Buffer.alloc(32, fill)),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent(),
        val: xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 7)),
            storage: null,
          }),
        ),
      }),
    ),
    ext: new xdr.LedgerEntryExt(0),
  });
  return snapshot({ entries: [{ entryXdr: entry.toXDR(), liveUntilLedger: 1000 }] });
}

test("parse-address answers the canonical form and refuses anything else", async () => {
  const { commands } = await registry();
  const parsed = commands.parseAddress(address(1));
  assert.equal(parsed.strkey, address(1));
  assert.deepEqual([...parsed.hash], [...Buffer.alloc(32, 1)]);
  assert.deepEqual(errorOf(() => commands.parseAddress(address(1).toLowerCase())), { tag: "invalid-address" });
});

test("a setup becomes owned here once the ledger shows its account", async () => {
  const { commands, host } = await registry();
  assert.equal(commands.reserve(testnet(1), PK).state, "pending");

  const needs = commands.finishSetup(testnet(1), snapshot());
  assert.equal(needs.tag, "needs-state");
  const [instanceKey] = needs.val;
  assert.equal(xdr.LedgerKey.fromXDR(Buffer.from(instanceKey)).switch().name, "contractData");

  assert.deepEqual(
    errorOf(() => commands.finishSetup(testnet(1), snapshot({ absentKeys: [instanceKey] }))),
    { tag: "not-deployed" },
  );
  const done = commands.finishSetup(testnet(1), deployed(1));
  assert.equal(done.tag, "done");
  assert.equal(done.val.state, "owned-here");
  assert.equal(typeof done.val.changed.counter, "bigint");

  assert.deepEqual(
    commands.list("owned-here").map((e) => e.key),
    [testnet(1)],
  );
  assert.ok(host.bytes.length > 0);
});

test("the chooser's query leaves out known and removed entries", async () => {
  const { commands } = await registry();
  commands.note(testnet(2), deployed(2));
  commands.reserve(testnet(3), PK);
  commands.finishSetup(testnet(3), deployed(3));
  commands.remove(testnet(3));
  assert.deepEqual(commands.list("owned-here"), []);
  assert.deepEqual(
    commands.list(undefined).map((e) => [e.key.address, e.state]),
    [[address(2), "known"]],
  );
});

test("a proof the refusing verifier sees is not proven and uses the challenge up", async () => {
  const { commands, host } = await registry();
  const challenge = commands.issueChallenge(testnet(4), new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), 50);
  assert.equal(challenge.expirationLedger, 110);
  const preimage = xdr.HashIdPreimage.fromXDR(Buffer.from(challenge.preimageXdr));
  assert.equal(preimage.switch().name, "envelopeTypeSorobanAuthorization");

  const invocation = preimage.sorobanAuthorization().invocation();
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: xdr.ScAddress.scAddressTypeContract(Buffer.alloc(32, 4)),
        nonce: xdr.Int64.fromString(Buffer.from(challenge.nonce).readBigInt64BE().toString()),
        signatureExpirationLedger: challenge.expirationLedger,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: invocation,
  });
  const proof = { entryXdr: entry.toXDR() };

  const refused = errorOf(() => commands.prove(challenge.nonce, proof, snapshot()));
  assert.equal(refused.tag, "not-proven");
  assert.equal(host.checks, 1);
  assert.deepEqual(errorOf(() => commands.prove(challenge.nonce, proof, snapshot())), {
    tag: "unknown-challenge",
  });
  assert.deepEqual(commands.list(undefined), []);
});

test("an export imports elsewhere as known, never owned here", async () => {
  const here = await registry();
  here.commands.reserve(testnet(5), PK);
  here.commands.finishSetup(testnet(5), deployed(5));
  const bytes = here.commands.export();
  assert.doesNotMatch(new TextDecoder().decode(bytes), /setupPublicKey|challenges/);

  const there = await registry();
  const changed = there.commands.import(bytes);
  assert.deepEqual(
    changed.map((e) => e.state),
    ["known"],
  );
  assert.deepEqual(
    errorOf(() => there.commands.import(new TextEncoder().encode('{"version":2,"records":[]}'))),
    { tag: "unsupported-version", val: 2 },
  );
});

test("the one-time migration keeps only held accounts as owned here", async () => {
  const { commands } = await registry();
  const added = commands.migrate(
    [
      { tag: "account", val: testnet(6) },
      { tag: "account", val: testnet(7) },
      { tag: "unfinished", val: testnet(8) },
    ],
    [testnet(6)],
  );
  assert.deepEqual(
    added.map((e) => [e.key.address, e.state]),
    [
      [address(6), "owned-here"],
      [address(8), "unfinished"],
    ],
  );
  assert.deepEqual(commands.migrate([{ tag: "account", val: testnet(6) }], [testnet(6)]), []);
});

test("a write from another tab makes the command run again on top of it", async () => {
  const { commands, host } = await registry({ conflicts: 2 });
  commands.note(testnet(9), deployed(9));
  assert.equal(host.swaps, 3);
  assert.deepEqual(
    commands.list(undefined).map((e) => e.key),
    [testnet(9)],
  );
});

test("a local network keeps its own records and proves with the standalone passphrase", async () => {
  const { commands, host } = await registry();
  const local = (fill) => ({ network: "local", address: address(fill) });
  commands.note(local(1), deployed(1));
  commands.note(testnet(1), deployed(1));
  assert.deepEqual(
    commands.list(undefined).map((e) => e.key.network).sort(),
    ["local", "testnet"],
  );

  const challenge = commands.issueChallenge(local(2), new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2]), 50);
  const preimage = xdr.HashIdPreimage.fromXDR(Buffer.from(challenge.preimageXdr));
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: xdr.ScAddress.scAddressTypeContract(Buffer.alloc(32, 2)),
        nonce: xdr.Int64.fromString(Buffer.from(challenge.nonce).readBigInt64BE().toString()),
        signatureExpirationLedger: challenge.expirationLedger,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: preimage.sorobanAuthorization().invocation(),
  });
  errorOf(() => commands.prove(challenge.nonce, { entryXdr: entry.toXDR() }, snapshot()));
  assert.deepEqual(host.passphrases, ["Standalone Network ; February 2017"]);
});
