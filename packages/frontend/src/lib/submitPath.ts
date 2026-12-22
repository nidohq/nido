/**
 * How one account's transactions reach the network, chosen per account
 * rather than per build:
 *
 * - `relayer`: the Channels relayer submits the passkey-signed host function
 *   and pays its fee (`signing/submit.ts` `relayerSubmitAndConfirm`).
 * - `classic`: this browser submits over RPC from a Friendbot-funded key it
 *   keeps (`getSubmitter`, `classicSubmitAndPoll`). Testnet builds without a
 *   relayer.
 * - `fee-account`: the account's own fee account, F, submits and pays,
 *   refilling itself through the account's fee-budget entry
 *   (`feeAccount/submit.ts`). Only for an account this browser has enrolled,
 *   in a build that turns the fee account on.
 *
 * Every signing path asks here once per ceremony and threads the answer to
 * the simulation source and the submit, so the two always agree. On every
 * path the signed authorization is valid for the SDK's
 * `DEFAULT_EXPIRATION_OFFSET` ledgers, plus an allowance for each further
 * passkey prompt (`ceremonyExpirationOffset`). A dApp's raw transaction signed on `/sign/` takes the
 * same path as the account's own actions (`signing/runSign.ts`).
 */

import { relayerEnabled } from './relayerClient';
import { feeAccountEnabled } from './feeAccount/config';
import { enrolledFeeAccount } from './feeAccount/account';

export type SubmitPath = 'relayer' | 'classic' | 'fee-account';

/** The build's own path: the relayer when one is configured. */
function buildPath(): 'relayer' | 'classic' {
  return relayerEnabled() ? 'relayer' : 'classic';
}

/** The path `account` submits through: its own actions, and the dApp
 *  transactions it signs on `/sign/`. */
export function submitPathFor(account: string): SubmitPath {
  if (feeAccountEnabled() && enrolledFeeAccount(account)) return 'fee-account';
  return buildPath();
}
