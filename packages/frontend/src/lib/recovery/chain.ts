/**
 * The wallet's recovery operations against the chain: reads, and the three
 * ways a recovery transaction gets authorized.
 *
 * - Owner-signed: the account's own passkey. `applyDoc` runs perch-js's apply
 *   lifecycle (`applyDocWithPasskey`) against the revision the document was
 *   composed from; `submitAsOwner` signs `cancel_recovery` and upgrades
 *   through `signAndSubmit`.
 * - Guardian-signed (`submitAsGuardian`): a Nido guardian's passkey through
 *   its `guardian` rule (scoped to the controller), or a classic Stellar
 *   wallet for a `G…` guardian.
 * - Permissionless (`submitOpen`): anyone pays; for opening attempts, ZK
 *   evidence, baselines, and completions.
 */

import type { xdr } from '@stellar/stellar-sdk';
import { loadCredential, parsePolicyDocJson, perch, type PolicyDoc } from '@nidohq/passkey-sdk';
import { NETWORK_PASSPHRASE, RPC_URL, latestLedgerSequence } from '../network.js';
import { NO_DEVICE_PASSKEY } from '../devicePasskey.js';
import { adminBaseline } from '../policy/docDraft.js';
import { fetchAdminScope, fetchVerifierAddress } from '../policyChainFetch.js';
import { applyDocWithPasskey, signAndSubmit } from '../primaryPasskeySigner.js';
import { submitGuardianOp, submitPermissionlessOp } from '../recoverySubmit.js';
import { requireDeployment } from './deployment.js';
import { summarizeRecovery, type RecoverySummary } from './model.js';
import { mayBeCollecting, recoveryWarning, type AttemptAt, type RecoveryWarning } from './warning.js';

/** The guardian rule name a guardian's document scopes to the controller. */
export const GUARDIAN_RULE = 'guardian';

/** A client for each account's own recovery stack (`perch.RecoveryWiring`).
 *  It reads an account's stack once, so make a new one after an `apply_doc`
 *  that may have moved it. */
export function recoveryClient(): perch.PerchRecovery {
  return new perch.PerchRecovery({ deployment: requireDeployment(), rpcUrl: RPC_URL });
}

export function accountArgs(account: string): perch.AccountArgs {
  return { account, rpcUrl: RPC_URL, networkPassphrase: NETWORK_PASSPHRASE };
}

/** The sha256 of the wasm `account` runs (lowercase hex), or `null` when
 *  nothing, or no wasm, is deployed there. */
export async function accountWasmHash(account: string): Promise<string | null> {
  return (await perch.readAccountCode(accountArgs(account)))?.wasmHash ?? null;
}

export interface RecoveryState {
  doc: PolicyDoc | undefined;
  /** The configuration revision `doc` belongs to: what an apply composed
   *  from it names as `expected_revision`. */
  revision: bigint;
  summary: RecoverySummary | undefined;
  /** Where the account's recovery runs: the controller it adopted, which
   *  `gate` and `epoch` come from, not the deployment's. */
  wiring: perch.RecoveryWiring;
  gate: perch.ActivityGate | undefined;
  epoch: bigint;
}

/** What the account's applied document says about recovery, and whether an
 *  attempt is authorized right now at the account's own controller. */
export async function readRecoveryState(account: string, client = recoveryClient()): Promise<RecoveryState> {
  const { revision, canonical } = await client.document(account);
  const wiring = await client.wiring(account);
  const doc = canonical ? parsePolicyDocJson(canonical) : undefined;
  const summary = summarizeRecovery(doc);
  const [gate, epoch] = summary
    ? await Promise.all([client.activityGate(account), client.epoch(account)])
    : [undefined, 0n];
  return { doc, revision, summary, wiring, gate, epoch };
}

/** How many of the newest attempt ids the warning looks at for one still
 *  collecting. Anyone can open attempts, so this bounds the reads a page
 *  makes; an authorized attempt is found through the gate, never a scan. */
export const COLLECTING_SCAN = 4;

/** The recovery warning for `account`'s owner, or `undefined` when there is
 *  nothing to say (recovery off, or no live attempt). */
export async function readRecoveryWarning(account: string): Promise<RecoveryWarning | undefined> {
  const client = recoveryClient();
  const state = await readRecoveryState(account, client);
  if (!state.summary) return undefined;
  const ledger = await latestLedger();
  const authorizedId = state.gate?.authorized_attempt;
  if (authorizedId != null) {
    const id = BigInt(authorizedId);
    const attempt = await client.attempt(account, id);
    return recoveryWarning({
      summary: state.summary,
      gate: state.gate,
      authorized: attempt && { id, attempt },
      collecting: [],
      ledger,
    });
  }
  const collecting: AttemptAt[] = [];
  const next = await client.nextAttemptId(account);
  const oldest = next > BigInt(COLLECTING_SCAN) ? next - BigInt(COLLECTING_SCAN) : 0n;
  for (let id = next - 1n; id >= oldest; id--) {
    const attempt = await client.attempt(account, id);
    if (attempt && mayBeCollecting(attempt, state.epoch, ledger) && (await client.attemptLive(account, id))) {
      collecting.push({ id, attempt });
    }
  }
  return recoveryWarning({ summary: state.summary, gate: state.gate, authorized: undefined, collecting, ledger });
}

/** The account's applied document, or, before its first `apply_doc`, the
 *  baseline every first apply composes against (this browser's passkey as
 *  the admin), with the revision it was read at. */
export async function currentOrFirstDoc(account: string): Promise<{ doc: PolicyDoc; revision: bigint }> {
  const { revision, canonical } = await recoveryClient().document(account);
  if (canonical) return { doc: parsePolicyDocJson(canonical), revision };
  const cred = loadCredential(account);
  if (!cred) throw new Error(NO_DEVICE_PASSKEY);
  const [verifier, scope] = await Promise.all([fetchVerifierAddress(account), fetchAdminScope(account)]);
  const doc = adminBaseline({ verifier, publicKeyHex: cred.publicKey, scope }, NETWORK_PASSPHRASE);
  return { doc, revision };
}

export async function latestLedger(): Promise<number> {
  return latestLedgerSequence();
}

/** Apply `doc` with the owner's passkey, landing only at `baseRevision`,
 *  the revision `doc` was composed from. `approvalValidUntil` is the bound a
 *  `Protected` change's recorded evidence was given for. */
export async function applyDoc(
  account: string,
  doc: PolicyDoc,
  opts: { baseRevision: bigint; approvalValidUntil?: number },
): Promise<string> {
  const { hash } = await applyDocWithPasskey({
    account,
    doc,
    baseRevision: opts.baseRevision,
    approvalValidUntil: opts.approvalValidUntil,
  });
  return hash;
}

export async function submitAsOwner(account: string, operation: xdr.Operation): Promise<string> {
  const result = await signAndSubmit({ account, operation });
  return result.hash;
}

/** A guardian's approval. A Nido guardian signs on its own subdomain with
 *  its passkey through `rule`, its guardian rule scoped to the controller
 *  `operation` calls (`guardianRuleName`); a `G…` guardian signs the whole
 *  transaction with a connected Stellar wallet, once that transaction is
 *  checked to authorize exactly `approval`. */
export async function submitAsGuardian(
  guardian: string,
  operation: xdr.Operation,
  approval: perch.GuardianApproval,
  rule = GUARDIAN_RULE,
): Promise<string> {
  if (guardian.startsWith('G')) {
    return (await submitGuardianOp(operation, guardian, approval)).hash;
  }
  const result = await signAndSubmit({ account: guardian, operation, ruleName: rule });
  return result.hash;
}

/** A permissionless transaction, paid by the relayer where the build has
 *  one, otherwise by this browser's Friendbot-funded submitter
 *  (`submitPermissionlessOp`). */
export async function submitOpen(
  operation: xdr.Operation,
  authMode?: 'enforce',
): Promise<{ hash: string; retval?: xdr.ScVal }> {
  return submitPermissionlessOp(operation, authMode);
}

