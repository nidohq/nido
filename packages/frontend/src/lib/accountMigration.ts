// One-time migration of the apex's sign-in list (Milestone 1's
// `nido:<network>:accounts` and `pending`) into the account registry
// (crates/registry, through its `migrate` command), run on the apex.
//
// Rule (#369): an account entry becomes owned here only if this browser can
// authorize for that address on that network, because it holds a signer
// the account accepts; every other account entry is dropped. The only signer
// this wallet keeps is a passkey, so today that means its passkey record. A setup started here stays a setup: pending while the
// host still holds its secret, unfinished after. No passkey record is ever
// deleted.
//
// Where the entries come from:
//
// - `nido:<network>:accounts` and `nido:<network>:pending`, this build's own
//   lists. Their network is the one the key names. The account list also
//   holds what account origins handed the apex through the storage bridge,
//   which is why every entry is asked about, not only the oldest.
// - On a mainnet build only, `nido:testnet:accounts`: the list the mainnet
//   `/connect/` and storage bridge read and wrote by mistake (they never set
//   the storage network, which then defaulted to testnet). It holds mainnet
//   accounts the bridge wrote since the mainnet switchover alongside testnet
//   accounts from when this origin served testnet, and nothing records which
//   is which. For those entries the chain decides: an address whose contract
//   is deployed on mainnet is a mainnet address (a contract address commits
//   to the network passphrase, so a testnet address can't exist on mainnet).
//   Once the migration completes, that list and the setup entries stored
//   beside it are removed.
//
// The passkey record of an account, its signer in this wallet, lives on its
// own origin (`passkey:<C>:*` at `<c>.<apex>`), so whether this browser
// holds one is asked of that origin (`probeAccountOwnership`). An origin that answers that
// its frame can't see its own storage (`separated`: WebKit) will never answer
// otherwise from this browser, so that is a decision: the entry is kept
// rather than dropped on an answer that proves nothing (a legacy entry still
// only if the chain places it on this network). An entry neither check could
// decide (no answer, RPC unreachable) is left out of this run, the migration
// is not marked done, and the next page load tries again. `migrate` adds only
// what the registry does not hold yet, so running it again is safe.

import { nidoKey } from "@nidohq/passkey-sdk/storage";
import type { AccountKey, Entry, LegacyEntry } from "@nidohq/registry/types";

type Network = "testnet" | "mainnet" | "local";
type MigrationStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface AccountMigrationDeps {
  /** This build's network. */
  network: Network;
  store: MigrationStore;
  /** The registry's `migrate` command. */
  migrate(legacy: LegacyEntry[], held: AccountKey[]): Entry[] | Promise<Entry[]>;
  /** This build's setups that have not finished, after the 30-minute purge:
   *  `setupKey` is the setup secret while it is still kept. */
  unfinished(): { contractId: string; setupKey?: string }[];
  /** The public key of a setup secret (hex), the address's fixing key. */
  setupPublicKey(secretHex: string): Uint8Array;
  /** Whether this browser holds a signer for `contractId` (in this wallet,
   *  its passkey record); `separated` if its origin answered that it can't
   *  tell; null if it did not answer. */
  holdsSigner(contractId: string): Promise<boolean | "separated" | null>;
  /** Whether a contract is deployed at `contractId` on this build's network;
   *  null if unknown. Asked only of entries whose network the store doesn't
   *  say. */
  deployedHere(contractId: string): Promise<boolean | null>;
}

export interface AccountMigrationResult {
  /** False when the migration had already completed: nothing was read or written. */
  ran: boolean;
  kept: string[];
  dropped: string[];
  /** Entries neither kept nor dropped yet; the next run decides them. */
  undecided: string[];
}

/** Set once the migration has decided every entry. */
export const MIGRATION_DONE_KEY = () => nidoKey("registry:migrated:v1");
const LEGACY = "nido:testnet:";
/** Ownership probes in flight at once (each frames one account origin). */
const PROBE_CONCURRENCY = 4;

function readList(store: MigrationStore, key: string): string[] {
  try {
    const raw = JSON.parse(store.getItem(key) ?? "[]");
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const safely = async <T>(read: () => Promise<T | null>): Promise<T | null> => {
  try {
    return await read();
  } catch {
    return null;
  }
};

/** Whether the one-time migration has completed on this build's network. */
export function accountMigrationDone(store: Pick<Storage, "getItem">): boolean {
  return store.getItem(MIGRATION_DONE_KEY()) !== null;
}

export async function migrateAccountList(deps: AccountMigrationDeps): Promise<AccountMigrationResult> {
  const { store, network } = deps;
  if (accountMigrationDone(store)) return { ran: false, kept: [], dropped: [], undecided: [] };

  const current = readList(store, nidoKey("accounts"));
  const legacy = network === "mainnet" ? readList(store, `${LEGACY}accounts`).filter((c) => !current.includes(c)) : [];
  const candidates = [...current, ...legacy];

  const verdicts = await mapLimited(candidates, PROBE_CONCURRENCY, async (contractId) => {
    const owned = await safely(() => deps.holdsSigner(contractId));
    if (owned === false || owned === null) return owned;
    return legacy.includes(contractId) ? safely(() => deps.deployedHere(contractId)) : true;
  });

  const kept = candidates.filter((_, i) => verdicts[i] === true);
  const dropped = candidates.filter((_, i) => verdicts[i] === false);
  const undecided = candidates.filter((_, i) => verdicts[i] === null);

  const key = (address: string): AccountKey => ({ network, address });
  const setups: LegacyEntry[] = deps.unfinished().flatMap((p): LegacyEntry[] => {
    if (undecided.includes(p.contractId)) return [];
    if (!p.setupKey) return [{ tag: "unfinished", val: key(p.contractId) }];
    try {
      return [{ tag: "pending", val: [key(p.contractId), deps.setupPublicKey(p.setupKey)] }];
    } catch {
      return [{ tag: "unfinished", val: key(p.contractId) }];
    }
  });
  await deps.migrate(
    [...[...kept, ...dropped].map((c): LegacyEntry => ({ tag: "account", val: key(c) })), ...setups],
    kept.map(key),
  );

  for (const contractId of kept.filter((c) => legacy.includes(c))) {
    const name = store.getItem(`${LEGACY}names:${contractId}`);
    const nameKey = nidoKey(`names:${contractId}`);
    if (name !== null && store.getItem(nameKey) === null) store.setItem(nameKey, name);
  }

  if (undecided.length === 0) {
    if (network === "mainnet") {
      for (const rest of ["accounts", "pending", "pending:ts"]) store.removeItem(`${LEGACY}${rest}`);
    }
    store.setItem(MIGRATION_DONE_KEY(), new Date().toISOString());
  }
  return { ran: true, kept, dropped, undecided };
}
