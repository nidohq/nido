/**
 * One-step onboarding through Nido's factory (`contracts/factory`
 * `create_and_enroll`): the account, its first document, its fee-budget
 * entry and the budget's allowance in one call, which the account's passkey
 * authorizes with one assertion.
 *
 * The factory requires the new account's authorization right after it
 * deploys it, so the account's one auth entry is rooted at the factory's
 * call: the assertion signs that call with every argument, and beneath it
 * `apply_doc` (when there is a document), the budget's `open` and the native
 * token's `approve`. {@link checkCreateAndEnrollAuth} holds a simulation to
 * exactly that tree before the passkey is asked, so a wrong budget, fee
 * account, amount or extra call never reaches the prompt.
 */

import { Buffer } from 'buffer';
import { Address, nativeToScVal, Operation, xdr } from '@stellar/stellar-sdk';
import { configToScVal, type BudgetConfig } from '../feeAccount/config.js';
import { setupPublicKey, signSetupEnrollBinding } from './setupKey.js';

/** The terms of the entry `create_and_enroll` opens: `fee` is both the
 *  entry's fee account and its executor. */
export interface Enrollment {
  fee: string;
  cap: bigint;
  low: bigint;
  target: bigint;
  expires: number;
}

/** The factory's `Enrollment` struct: a map keyed by field name, sorted. */
export function enrollmentToScVal(e: Enrollment): xdr.ScVal {
  const fields: [string, xdr.ScVal][] = [
    ['cap', nativeToScVal(e.cap, { type: 'i128' })],
    ['expires', nativeToScVal(e.expires, { type: 'u32' })],
    ['fee', new Address(e.fee).toScVal()],
    ['low', nativeToScVal(e.low, { type: 'i128' })],
    ['target', nativeToScVal(e.target, { type: 'i128' })],
  ];
  return xdr.ScVal.scvMap(
    fields.map(([k, v]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: v })),
  );
}

/** The entry `create_and_enroll` opens for `account` on `enrollment`'s
 *  terms: the account is the treasury and the native token the token. */
export function enrollmentBudgetConfig(account: string, nativeToken: string, e: Enrollment): BudgetConfig {
  return {
    treasury: account,
    token: nativeToken,
    fee: e.fee,
    executor: e.fee,
    cap: e.cap,
    low: e.low,
    target: e.target,
    expires: e.expires,
  };
}

export interface CreateAndEnrollArgs {
  factory: string;
  networkPassphrase: string;
  /** The setup secret whose public key fixes the account's address. */
  setupSecret: Uint8Array;
  /** The passkey's 65-byte public key. */
  key: Uint8Array;
  /** The first document's canonical bytes, or `null` for none. */
  doc: Uint8Array | null;
  enrollment: Enrollment;
}

/** The factory call's arguments, in order. */
export function createAndEnrollArgs(a: CreateAndEnrollArgs): xdr.ScVal[] {
  return [
    xdr.ScVal.scvBytes(setupPublicKey(a.setupSecret)),
    xdr.ScVal.scvBytes(Buffer.from(a.key)),
    xdr.ScVal.scvBytes(signSetupEnrollBinding(a.setupSecret, a.networkPassphrase, a.factory, a.key)),
    a.doc ? xdr.ScVal.scvBytes(Buffer.from(a.doc)) : xdr.ScVal.scvVoid(),
    enrollmentToScVal(a.enrollment),
  ];
}

/** `factory.create_and_enroll(setup_pk, key, setup_sig, doc, enrollment)`. */
export function createAndEnrollOperation(a: CreateAndEnrollArgs): xdr.Operation {
  return Operation.invokeContractFunction({
    contract: a.factory,
    function: 'create_and_enroll',
    args: createAndEnrollArgs(a),
  });
}

/** What the account's one auth entry must authorize, exactly. */
export interface CreateAndEnrollExpectation {
  factory: string;
  /** The account's address (`get_c_address(setup_pk)`). */
  account: string;
  feeBudget: string;
  nativeToken: string;
  /** The factory call's arguments ({@link createAndEnrollArgs}). */
  args: xdr.ScVal[];
  doc: Uint8Array | null;
  enrollment: Enrollment;
}

/** The simulated auth is not the one-step setup the wallet asked for. */
export class UnexpectedSetupAuth extends Error {
  constructor(why: string) {
    super(`The setup the network would have you approve is not this one (${why}), so nothing was signed.`);
    this.name = 'UnexpectedSetupAuth';
  }
}

interface Call {
  contract: string;
  fn: string;
  args: xdr.ScVal[];
}

function call(contract: string, fn: string, args: xdr.ScVal[]): Call {
  return { contract, fn, args };
}

function sameCall(inv: xdr.SorobanAuthorizedInvocation, want: Call): boolean {
  if (inv.function.type !== 'sorobanAuthorizedFunctionTypeContractFn') return false;
  const c = inv.function.contractFn;
  return (
    Address.fromScAddress(c.contractAddress).toString() === want.contract &&
    c.functionName.toString() === want.fn &&
    c.args.length === want.args.length &&
    c.args.every((a, i) => a.toXdr('base64') === want.args[i]!.toXdr('base64'))
  );
}

/** The address an entry's credentials name, or `null` for the source
 *  account's own authorization. */
function credentialAddress(creds: xdr.SorobanCredentials): string | null {
  switch (creds.type) {
    case 'sorobanCredentialsAddress':
      return Address.fromScAddress(creds.address.address).toString();
    case 'sorobanCredentialsAddressV2':
      return Address.fromScAddress(creds.addressV2.address).toString();
    default:
      return null;
  }
}

/**
 * Check a simulation's auth entries against the one-step setup the wallet
 * asked for, before the passkey signs anything: exactly one entry, the
 * account's (address credentials); its root exactly the factory's
 * `create_and_enroll` with these arguments; beneath it exactly
 * `account.apply_doc(doc, 0, Some(0))` (when there is a document), then
 * `budget.open(config)` with the account as treasury and the native token,
 * then `token.approve(account, budget, cap, expires)`, and nothing deeper.
 * Returns how many of the account's contexts the entry holds: the length of
 * the `context_rule_ids` its signature carries.
 */
export function checkCreateAndEnrollAuth(
  auth: readonly xdr.SorobanAuthorizationEntry[],
  want: CreateAndEnrollExpectation,
): { contexts: number } {
  if (auth.length !== 1) throw new UnexpectedSetupAuth(`${auth.length} authorizations, not 1`);
  const entry = auth[0]!;
  const address = credentialAddress(entry.credentials);
  if (address === null) throw new UnexpectedSetupAuth('not an address authorization');
  if (address !== want.account) throw new UnexpectedSetupAuth('another address authorizes it');
  const root = entry.rootInvocation;
  if (!sameCall(root, call(want.factory, 'create_and_enroll', want.args))) {
    throw new UnexpectedSetupAuth('another factory call');
  }
  const subs: Call[] = [];
  if (want.doc) {
    subs.push(
      call(want.account, 'apply_doc', [
        xdr.ScVal.scvBytes(Buffer.from(want.doc)),
        nativeToScVal(0, { type: 'u32' }),
        nativeToScVal(0n, { type: 'u64' }),
      ]),
    );
  }
  subs.push(
    call(want.feeBudget, 'open', [configToScVal(enrollmentBudgetConfig(want.account, want.nativeToken, want.enrollment))]),
  );
  subs.push(
    call(want.nativeToken, 'approve', [
      new Address(want.account).toScVal(),
      new Address(want.feeBudget).toScVal(),
      nativeToScVal(want.enrollment.cap, { type: 'i128' }),
      nativeToScVal(want.enrollment.expires, { type: 'u32' }),
    ]),
  );
  const got = root.subInvocations;
  if (got.length !== subs.length) throw new UnexpectedSetupAuth(`${got.length} calls beneath it, not ${subs.length}`);
  got.forEach((inv, i) => {
    if (!sameCall(inv, subs[i]!)) throw new UnexpectedSetupAuth(`call ${i + 1} beneath it differs`);
    if (inv.subInvocations.length !== 0) throw new UnexpectedSetupAuth(`call ${i + 1} beneath it calls further`);
  });
  return { contexts: 1 + subs.length };
}
