/**
 * One-step setup (testnet builds where `feeAccountEnabled()`, against a
 * factory that takes it): the factory's `create_and_enroll` creates the
 * account, applies a hybrid account's first document, opens the account's
 * fee-budget entry and approves its allowance in one transaction, which F
 * sources and pays and the passkey approves with one assertion
 * (`perch.createAndEnrollOperation`). It replaces three of today's prompts
 * on a hybrid account (the document, `open`, `approve`) and two on a
 * passkey-only one with that one.
 *
 * 1. `takesOnestep` decides from the factory's own reads: its pinned fee
 *    budget is this build's, it has no manager, and it deploys the account
 *    this build's deployment names (Perch account interface 5, whose
 *    any-contract admin rule accepts an assertion over the factory's call).
 *    Anything else, an older factory included, keeps today's steps.
 * 2. Before the person funds F and before the passkey is asked,
 *    `prepareOnestep` simulates the whole call, with the real passkey and
 *    document, and holds the auth the network asks for to exactly this setup
 *    (`perch.checkCreateAndEnrollAuth`). "Fund your Nido" then asks for
 *    `onestepFundingMinimum` of that simulation: what F keeps, the call's
 *    fee once signed, and F's grant to the account where the call does not
 *    make it.
 * 3. A factory whose `create_and_enroll_version` is 2 or more also has F
 *    grant the account its allowance (nido#469) in the same call
 *    (`onestepGrant`): F authorizes the call at its root through its
 *    source-account credentials, so the grant costs no prompt and no
 *    transaction of its own. An earlier factory (no such view) takes no
 *    grant, and F makes it afterwards, as before.
 * 4. After the call lands, `finishNewFeeAccount` (create.ts) finds the entry
 *    open and the allowance approved, and the grant made where the call
 *    made it; F makes the grant only where it is not on chain, and then
 *    sends the account everything above what it keeps, net of that
 *    transfer's own fee: F ends at its keep, and a hybrid account gets what
 *    setup did not cost (nido#489).
 *
 * A call that fails leaves nothing: no account, no document, no entry, no
 * allowance, no grant. The same setup key retries it.
 */

import { Buffer } from 'buffer';
import { Account, TransactionBuilder, rpc, type Transaction, type xdr } from '@stellar/stellar-sdk';
import { canonicalJson, feeAccount, perch, type PolicyDoc } from '@nidohq/passkey-sdk';
import { NATIVE_SAC_ID, NETWORK_PASSPHRASE } from '../network';
import { DUMMY_SOURCE } from '../simulateRead';
import {
  BUDGET_DEFAULTS,
  FEE_ACCOUNT_INCLUSION_FEE,
  FEE_ACCOUNT_KEEPS,
  FEE_BUDGET_CONTRACT,
  FEE_GRANT_AMOUNT,
  MAX_ENTRY_TTL,
  feeAccountEnabled,
} from './config';

/** What the factory reports about one-step setup, read before deploy. */
export interface FactoryReads {
  /** `fee_budget()`, or `null` where it has none pinned or no such entry point. */
  feeBudget: string | null;
  /** `manager()`; `null` lets anyone create an account. */
  manager: string | null;
  /** `account_wasm_hash()`, hex. */
  accountWasmHash: string | null;
  /** `create_and_enroll_version()`: 2 where the call also makes F's grant;
   *  1 where the factory has no such view (it predates the grant). */
  createAndEnrollVersion: number;
}

/** Read the factory's one-step reads with `read` (a read-only simulation
 *  that yields `null` when the contract refuses, as `simulateRead` does). */
export async function readFactory(
  factory: string,
  read: (contract: string, fn: string) => Promise<unknown>,
): Promise<FactoryReads> {
  const [feeBudget, manager, hash, version] = await Promise.all([
    read(factory, 'fee_budget'),
    read(factory, 'manager'),
    read(factory, 'account_wasm_hash'),
    read(factory, 'create_and_enroll_version'),
  ]);
  return {
    feeBudget: typeof feeBudget === 'string' ? feeBudget : null,
    manager: typeof manager === 'string' ? manager : null,
    accountWasmHash: hash instanceof Uint8Array ? Buffer.from(hash).toString('hex') : null,
    createAndEnrollVersion: typeof version === 'number' ? version : 1,
  };
}

/** Why new accounts here set up in today's steps, or `null` when they set
 *  up in one step: the build pays from a fee account, and the factory's
 *  pinned budget is the build's, it has no manager, and it deploys
 *  `accountWasmHash` (the deployment's account). */
export function steppedReason(
  reads: FactoryReads,
  accountWasmHash: string | undefined,
  enabled: boolean = feeAccountEnabled(),
  budget: string = FEE_BUDGET_CONTRACT,
): string | null {
  if (!enabled || budget === '') return 'this build does not pay from a fee account';
  if (reads.feeBudget === null) return 'the factory has no fee budget pinned (or predates create_and_enroll)';
  if (reads.feeBudget !== budget) return `the factory's fee budget ${reads.feeBudget} is not this build's ${budget}`;
  if (reads.manager !== null) return `the factory has a manager (${reads.manager})`;
  if (accountWasmHash === undefined) return 'this build names no account wasm';
  if (reads.accountWasmHash !== accountWasmHash) {
    return `the factory deploys account wasm ${reads.accountWasmHash ?? 'unknown'}, not this build's ${accountWasmHash}`;
  }
  return null;
}

/** Whether new accounts set up in one step here (`steppedReason` is null). */
export function takesOnestep(
  reads: FactoryReads,
  accountWasmHash: string | undefined,
  enabled: boolean = feeAccountEnabled(),
  budget: string = FEE_BUDGET_CONTRACT,
): boolean {
  return steppedReason(reads, accountWasmHash, enabled, budget) === null;
}

/** The entry one-step setup opens for `account` and fee account `fee` at
 *  `ledger`: the build's defaults, as the Fees page opens them. */
export function onestepEnrollment(account: string, fee: string, ledger: number): perch.Enrollment {
  const c = feeAccount.buildBudgetConfig({
    account,
    fee,
    nativeToken: NATIVE_SAC_ID,
    ledger,
    maxEntryTtl: MAX_ENTRY_TTL,
    defaults: BUDGET_DEFAULTS,
  });
  return { fee, cap: c.cap, low: c.low, target: c.target, expires: c.expires };
}

/** F's grant to the account for one-step setup at `ledger` (nido#469), where
 *  the factory takes it (`create_and_enroll_version` 2 or more): as much as
 *  `grantToAccount` asks for, until the latest ledger the network lets an
 *  allowance live to from `ledger` on. `undefined` for an earlier factory. */
export function onestepGrant(reads: Pick<FactoryReads, 'createAndEnrollVersion'>, ledger: number): perch.Grant | undefined {
  if (reads.createAndEnrollVersion < 2) return undefined;
  return { amount: FEE_GRANT_AMOUNT, expires: ledger + MAX_ENTRY_TTL - 1 };
}

/** A first document's bytes as `apply_doc` takes them; `null` for none. */
export function docBytes(doc: PolicyDoc | null): Uint8Array | null {
  return doc ? Buffer.from(canonicalJson(doc), 'utf8') : null;
}

export interface OnestepArgs {
  factory: string;
  account: string;
  setupSecret: Uint8Array;
  key: Uint8Array;
  doc: Uint8Array | null;
  enrollment: perch.Enrollment;
  /** F's grant, where the factory makes it (`onestepGrant`). */
  grant?: perch.Grant;
}

/** A simulated, checked one-step call: assembled for F to sign and submit
 *  once the passkey has signed `entry`. */
export interface PreparedOnestep {
  tx: Transaction;
  entry: xdr.SorobanAuthorizationEntry;
  latestLedger: number;
  /** The account's contexts in `entry`: one rule id each. */
  contexts: number;
  /** The simulation's resource fee, unsigned, in stroops. */
  resourceFee: bigint;
  /** Whether the call makes F's grant, so F need not make it after. */
  grants: boolean;
}

/** Simulate one-step setup (recording, classic address credentials) from
 *  `source` (F once it exists; an all-zero account before), and check the
 *  account's auth entry is exactly this setup. */
export async function prepareOnestep(
  server: Pick<rpc.Server, 'simulateTransaction' | 'getAccount'>,
  args: OnestepArgs,
  source: string | null,
): Promise<PreparedOnestep> {
  const call = { ...args, networkPassphrase: NETWORK_PASSPHRASE };
  const from = source ? await server.getAccount(source) : new Account(DUMMY_SOURCE, '0');
  const tx = new TransactionBuilder(new Account(from.accountId(), from.sequenceNumber()), {
    fee: String(FEE_ACCOUNT_INCLUSION_FEE),
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(perch.createAndEnrollOperation(call))
    .setTimeout(300)
    .build();
  const sim = await server.simulateTransaction(tx, undefined, undefined, false);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`Simulation failed: ${sim.error}`);
  if (rpc.Api.isSimulationRestore(sim)) throw new Error('Simulation failed: a ledger entry needs restoring first.');
  const auth = sim.result?.auth ?? [];
  const { contexts } = perch.checkCreateAndEnrollAuth(auth, {
    factory: args.factory,
    account: args.account,
    feeBudget: FEE_BUDGET_CONTRACT,
    nativeToken: NATIVE_SAC_ID,
    args: perch.createAndEnrollArgs(call),
    doc: args.doc,
    enrollment: args.enrollment,
    grant: args.grant,
  });
  return {
    tx: rpc.assembleTransaction(tx, sim).build(),
    entry: auth[0]!,
    latestLedger: sim.latestLedger,
    contexts,
    resourceFee: BigInt(sim.minResourceFee),
    grants: args.grant !== undefined,
  };
}

/** The one-step call's resource fee once signed, at most: the unsigned
 *  simulation's, plus 5% and 0.05 XLM for the WebAuthn check and the
 *  assertion's bytes (about 8M instructions and 1 KB) and for state that
 *  moves before it is submitted. */
export function signedFeeBound(resourceFee: bigint): bigint {
  return resourceFee + resourceFee / 20n + 500_000n;
}

/** What F's grant to the account (`approve(F, C, …)`, nido#469) may cost F,
 *  its inclusion bid included (0.4 XLM): F must hold the grant's maximum
 *  fee to submit it, 0.34 XLM on testnet (0.29 XLM charged). */
export const GRANT_FEE = 4_000_000n;

/** What the starting-balance transfer costs F at most, its inclusion bid
 *  included (0.1 XLM; 0.074 XLM charged on testnet). F sends the account what
 *  it holds above its keep less this, so the transfer's own fee never takes
 *  F below its keep. */
export const TRANSFER_FEE = 1_000_000n;

/** What F must hold before one-step setup, from the simulation's resource
 *  fee: what it keeps, the call once signed with F's bid, and F's grant
 *  transaction unless the call `grants` itself. */
export function onestepFundingMinimum(resourceFee: bigint, grants = false): bigint {
  return (
    FEE_ACCOUNT_KEEPS + signedFeeBound(resourceFee) + BigInt(FEE_ACCOUNT_INCLUSION_FEE) + (grants ? 0n : GRANT_FEE)
  );
}

/** What F must hold before setup where the factory takes one step (`takes`,
 *  from `takesOnestep`): the minimum of `simulate`'s whole call. `null`
 *  where it does not, which keeps today's steps. A simulation that fails
 *  throws: only the factory chooses today's steps. */
export async function onestepPlan(
  takes: boolean,
  simulate: () => Promise<Pick<PreparedOnestep, 'resourceFee' | 'grants'>>,
): Promise<bigint | null> {
  if (!takes) return null;
  const { resourceFee, grants } = await simulate();
  return onestepFundingMinimum(resourceFee, grants);
}
