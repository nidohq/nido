// The apex pages' registry: one core per page load, synced once (the
// one-time migration, then a pass over the list) before any page reads it.
// On any other origin there is no registry: those pages read the projection
// the apex writes, through the storage bridge.

import { Address, xdr } from "@stellar/stellar-sdk";
import { loadUnfinishedAccounts } from "@nidohq/passkey-sdk";
import type { Entry } from "@nidohq/registry/types";
import { NETWORK_NAME, RPC_URL } from "../network";
import { apexHostForHost } from "../nidoSharedStorage";
import { accountMigrationDone } from "../accountMigration";
import { runAccountMigration } from "../runAccountMigration";
import type { RegistryCommands } from "./core";
import { apexRegistry } from "./apexCore";
import { readLedgerSnapshot } from "./ledger";
import { reconcileApexList, withLedger, writeProjection, type ApexListResult } from "./apexList";

export { apexRegistry };

let synced: Promise<ApexListResult> | null = null;

/** Whether this page is on the apex, the only origin that holds the registry. */
export function onApex(host: string = window.location.host): boolean {
  return apexHostForHost(host) === host;
}

/** The stellar-xdr LedgerKey of the contract instance at `contractId`. */
export function instanceKey(contractId: string): Uint8Array {
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
  return new Uint8Array(key.toXDR());
}

const readLedger = (keys: Uint8Array[]) => readLedgerSnapshot(RPC_URL, keys);

async function pass(): Promise<ApexListResult> {
  const commands = await apexRegistry();
  await runAccountMigration().catch(() => null);
  return reconcileApexList({
    network: NETWORK_NAME,
    commands,
    store: localStorage,
    unfinished: loadUnfinishedAccounts,
    readLedger,
    instanceKey,
    migrated: accountMigrationDone(localStorage),
  });
}

/**
 * Syncs the apex's list once per page load and answers its live entries.
 * `again` runs another pass, for a page that learned something changed (a
 * `storage` event from the bridge, a setup finished in another tab).
 */
export function syncApexList(again = false): Promise<ApexListResult> {
  if (!synced || again) {
    const previous = synced ?? Promise.resolve(null);
    synced = previous.catch(() => null).then(pass);
  }
  return synced;
}

async function project(commands: RegistryCommands): Promise<Entry[]> {
  const entries = commands.list(undefined);
  if (accountMigrationDone(localStorage)) {
    writeProjection(
      localStorage,
      commands,
      new Map(loadUnfinishedAccounts().map((p) => [p.contractId, p.setupKey])),
    );
  }
  return entries;
}

const key = (address: string) => ({ network: NETWORK_NAME, address });

/** Setup starts: the address this apex reserved for a setup secret. */
export async function reserveOnApex(contractId: string, setupPublicKey: Uint8Array): Promise<void> {
  const commands = await apexRegistry();
  commands.reserve(key(contractId), setupPublicKey);
  await project(commands);
}

/**
 * A setup this apex reserved, finished: owned here once the chain shows the
 * account. The caller has already checked it is the account the setup's
 * passkey made (verifyNewNidoAccount).
 */
export async function finishOnApex(contractId: string): Promise<boolean> {
  const commands = await apexRegistry();
  const done = await withLedger((s) => commands.finishSetup(key(contractId), s), readLedger);
  await project(commands);
  return done?.state === "owned-here";
}

/** "Already have a Nido?": known, not owned, once an account is deployed there. */
export async function noteOnApex(contractId: string): Promise<Entry | null> {
  const commands = await apexRegistry();
  const entry = await withLedger((s) => commands.note(key(contractId), s), readLedger);
  await project(commands);
  return entry;
}

/** Removes an entry from this device's list, leaving a marker. Nothing on chain changes. */
export async function removeOnApex(contractId: string): Promise<void> {
  const commands = await apexRegistry();
  commands.remove(key(contractId));
  await project(commands);
}
