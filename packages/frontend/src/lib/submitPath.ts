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
 *
 * Every signing path asks here once per ceremony and threads the answer to
 * the simulation source, the signature expiration and the submit, so the
 * three always agree.
 */

import { relayerEnabled } from './relayerClient';

export type SubmitPath = 'relayer' | 'classic';

/** The path `account` submits through. Today every account follows the
 *  build: the relayer when one is configured, `classic` otherwise. */
export function submitPathFor(account: string): SubmitPath {
  void account;
  return relayerEnabled() ? 'relayer' : 'classic';
}
