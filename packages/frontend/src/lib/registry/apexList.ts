// The apex's account list, kept by the registry core, and the Milestone 1
// lists beside it, which stay the storage bridge's whole world: the bridge
// page never loads the core, and its contract is unchanged.
//
// - Inbox. An account origin hands the apex its own account through the
//   bridge, which adds it to the apex's `nido:<network>:accounts`. Such an
//   entry becomes owned here only by finishing a setup this apex reserved:
//   the registry holds it as pending or unfinished, and the chain shows an
//   account there. A report the pass can't decide yet (the chain doesn't
//   show the account, or can't be read) stays in that list for the next
//   pass; anything else in it is ignored and, once the one-time migration
//   is done, written out of it.
// - Projection. After each pass the apex rewrites its Milestone 1 lists from
//   the registry: `accounts` is the live owned-here entries (plus the
//   undecided reports above), `pending` the
//   live setups (with their secrets, which only that list holds). That is
//   what the bridge hands every account origin, and what their menus show.
//   A setup whose secret is saved but which the registry has no record of
//   yet (live or removed) stays in `pending`: its reservation follows.
//
// Pure over its dependencies, so the tests run it with the real core and a
// fake ledger.

import { nidoKey } from "@nidohq/passkey-sdk/storage";
import type { AccountKey, Entry, LedgerSnapshot } from "@nidohq/registry/types";
import type { LockedCommands } from "./core";

type Network = "testnet" | "mainnet" | "local";

export interface ApexListDeps {
  network: Network;
  commands: LockedCommands;
  store: Pick<Storage, "getItem" | "setItem">;
  /** This build's setups that have not finished, after the 30-minute purge. */
  unfinished(): { contractId: string; setupKey?: string }[];
  /** Reads ledger entries by stellar-xdr LedgerKey. */
  readLedger(keys: Uint8Array[]): Promise<LedgerSnapshot>;
  /** The stellar-xdr LedgerKey of the contract instance at `contractId`. */
  instanceKey(contractId: string): Uint8Array;
  /** Whether the one-time migration has completed. */
  migrated: boolean;
}

export interface ApexListResult {
  /** Live entries after the pass. */
  entries: Entry[];
  /** Setups the inbox finished in this pass. */
  finished: string[];
}

function readList(store: Pick<Storage, "getItem">, key: string): string[] {
  try {
    const raw = JSON.parse(store.getItem(key) ?? "[]");
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Runs `command` with the ledger it asks for: once without evidence, and, if
 * it answers `needs-state`, again with those entries read.
 */
export async function withLedger(
  command: (
    snapshot: LedgerSnapshot,
  ) => Promise<{ tag: "done"; val: Entry } | { tag: "needs-state"; val: Uint8Array[] }>,
  readLedger: (keys: Uint8Array[]) => Promise<LedgerSnapshot>,
): Promise<Entry | null> {
  const empty: LedgerSnapshot = { protocolVersion: 0, sequence: 0, closeTime: 0n, entries: [], absentKeys: [] };
  let outcome = await command(empty);
  if (outcome.tag === "needs-state") outcome = await command(await readLedger(outcome.val));
  return outcome.tag === "done" ? outcome.val : null;
}

/** One pass over the apex's list: inbox, expiry, unfinishable setups, projection. */
export async function reconcileApexList(deps: ApexListDeps): Promise<ApexListResult> {
  const { commands, network, store } = deps;
  const key = (address: string): AccountKey => ({ network, address });
  const live = () => commands.list(undefined);
  const secrets = () => new Map(deps.unfinished().map((p) => [p.contractId, p.setupKey]));

  // Inbox: a setup this apex reserved, reported finished by its own origin.
  const reported = new Set(readList(store, nidoKey("accounts")));
  const finished: string[] = [];
  for (const entry of await live()) {
    const { address } = entry.key;
    if (!reported.has(address) || (entry.state !== "pending" && entry.state !== "unfinished")) continue;
    try {
      const done = await withLedger((s) => commands.finishSetup(key(address), s), deps.readLedger);
      if (done?.state === "owned-here") finished.push(address);
    } catch {
      /* not deployed yet, or the chain could not be read: decide on a later pass */
    }
  }

  // Expiry: a pending setup whose secret the host no longer holds.
  const held = secrets();
  for (const entry of await live()) {
    if (entry.state === "pending" && !held.get(entry.key.address)) await commands.expire(entry.key);
  }

  // A setup whose secret expired and whose address holds no account can
  // never finish: it is removed rather than offered as "Finish setup".
  const unfinishable = (await live()).filter((e) => e.state === "unfinished");
  if (unfinishable.length > 0) {
    try {
      const snapshot = await deps.readLedger(unfinishable.map((e) => deps.instanceKey(e.key.address)));
      const absent = new Set(snapshot.absentKeys.map((k) => Array.from(k).join(",")));
      for (const entry of unfinishable) {
        if (absent.has(Array.from(deps.instanceKey(entry.key.address)).join(","))) await commands.remove(entry.key);
      }
    } catch {
      /* the chain could not be read: decide on a later pass */
    }
  }

  const entries = await live();
  if (deps.migrated) await writeProjection(store, commands, secrets());
  return { entries, finished };
}

/** Every address the registry holds a record for, live or removed. */
async function recordedAddresses(commands: Pick<LockedCommands, "export">): Promise<Set<string>> {
  const doc = JSON.parse(new TextDecoder().decode(await commands.export())) as { records: { address: string }[] };
  return new Set(doc.records.map((r) => r.address));
}

/**
 * Rewrites the Milestone 1 lists the bridge serves from the registry's live
 * entries: owned-here accounts, and setups with their secrets. A setup in
 * `secrets` that the registry holds no record for keeps its place and secret.
 * An account origin's report of a setup this apex reserved stays in
 * `accounts` until a pass decides it: the registry still holds that address
 * as pending or unfinished.
 */
export async function writeProjection(
  store: Pick<Storage, "getItem" | "setItem">,
  commands: Pick<LockedCommands, "list" | "export">,
  secrets: Map<string, string | undefined>,
): Promise<void> {
  const entries = await commands.list(undefined);
  const recorded = await recordedAddresses(commands);
  const reported = new Set(readList(store, nidoKey("accounts")));
  const accounts = entries
    .filter(
      (e) =>
        e.state === "owned-here" ||
        ((e.state === "pending" || e.state === "unfinished") && reported.has(e.key.address)),
    )
    .map((e) => e.key.address);
  const pending: { contractId: string; setupKey?: string }[] = entries
    .filter((e) => e.state === "pending" || e.state === "unfinished")
    .map((e) => {
      const setupKey = e.state === "pending" ? secrets.get(e.key.address) : undefined;
      return setupKey ? { contractId: e.key.address, setupKey } : { contractId: e.key.address };
    });
  for (const [contractId, setupKey] of secrets) {
    if (setupKey && !recorded.has(contractId)) pending.push({ contractId, setupKey });
  }
  const write = (k: string, value: unknown) => {
    const text = JSON.stringify(value);
    if (store.getItem(k) !== text) store.setItem(k, text);
  };
  write(nidoKey("accounts"), accounts);
  write(nidoKey("pending"), pending);
}
