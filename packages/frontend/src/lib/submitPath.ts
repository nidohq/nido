/**
 * How one account's transactions reach the network, chosen per account
 * rather than per build:
 *
 * - `relayer`: the Channels relayer submits the passkey-signed host function
 *   and pays its fee (`signing/submit.ts` `relayerSubmitAndConfirm`). The
 *   signed authorization leaves the browser, so it is valid for
 *   `RELAYER_EXPIRATION_OFFSET` ledgers only.
 * - `classic`: this browser submits over RPC from a Friendbot-funded key it
 *   keeps (`getSubmitter`, `classicSubmitAndPoll`). Testnet builds without a
 *   relayer.
 * - `fee-account`: the account's own fee account, F, submits and pays,
 *   refilling itself through the account's fee-budget entry
 *   (`feeAccount/submit.ts`). Only for an account this browser has enrolled,
 *   in a build that turns the fee account on. An action whose fee F cannot
 *   pay goes through the build's own path instead (`prepareInvocation`).
 *
 * Every signing path asks here once per ceremony and threads the answer to
 * the simulation source, the signature expiration and the submit, so the
 * three always agree.
 */

import { relayerEnabled } from './relayerClient';
import { feeAccountEnabled } from './feeAccount/config';
import { enrolledFeeAccount } from './feeAccount/account';

export type SubmitPath = 'relayer' | 'classic' | 'fee-account';

/** The build's own path: the relayer when one is configured. It also
 *  carries an action too costly for an account's fee account
 *  (`feeAccountCovers`). */
export function buildPath(): 'relayer' | 'classic' {
  return relayerEnabled() ? 'relayer' : 'classic';
}

/** The path `account` submits its own actions through. */
export function submitPathFor(account: string): SubmitPath {
  if (feeAccountEnabled() && enrolledFeeAccount(account)) return 'fee-account';
  return buildPath();
}

/** The path a dApp's raw transaction signed on `/sign/` is submitted
 *  through: the build's, for every account. That path has no fee-account
 *  branch yet, so its signature keeps the relayer's expiration window. */
export function dappSubmitPathFor(account: string): 'relayer' | 'classic' {
  void account;
  return buildPath();
}
