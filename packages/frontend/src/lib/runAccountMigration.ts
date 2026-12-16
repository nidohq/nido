import { perch, hex2buf, loadUnfinishedAccounts } from "@nidohq/passkey-sdk";
import { migrateAccountList, type AccountMigrationResult } from "./accountMigration";
import { NETWORK_NAME } from "./network";
import { accountDeployed } from "./newAccount/verifyNewAccount";
import { apexHostForHost, BRIDGE_ANSWER_BUDGET_MS, probeAccountOwnership } from "./nidoSharedStorage";
import { apexRegistry } from "./registry/apexCore";

let running: Promise<AccountMigrationResult> | null = null;

/**
 * Run the sign-in list's one-time migration into the registry
 * (accountMigration.ts) on the apex, once per page load. Elsewhere there is
 * no registry to migrate into.
 */
export function runAccountMigration(): Promise<AccountMigrationResult> {
  if (apexHostForHost(window.location.host) !== window.location.host) {
    return Promise.resolve({ ran: false, kept: [], dropped: [], undecided: [] });
  }
  running ??= apexRegistry().then((commands) =>
    migrateAccountList({
      network: NETWORK_NAME,
      store: localStorage,
      migrate: (legacy, held) => commands.migrate(legacy, held),
      unfinished: loadUnfinishedAccounts,
      setupPublicKey: (secretHex) => new Uint8Array(perch.setupPublicKey(hex2buf(secretHex))),
      holdsSigner: (contractId) => probeAccountOwnership(contractId),
      // The RPC client has no timeout of its own; an unanswered read is unknown.
      deployedHere: (contractId) =>
        Promise.race([
          accountDeployed(contractId),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), BRIDGE_ANSWER_BUDGET_MS)),
        ]),
    }),
  );
  return running;
}
