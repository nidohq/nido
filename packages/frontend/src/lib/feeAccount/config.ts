/**
 * Whether and against what this build pays fees from an account's fee
 * account (`@nidohq/passkey-sdk`'s `feeAccount`): the build flag, Perch's
 * fee-budget instance, and what F bids and must keep.
 */

import { NETWORK_NAME } from '../network';

/** `PUBLIC_FEE_ACCOUNT=true` turns the fee account on for this build. */
export const FEE_ACCOUNT_FLAG: boolean = import.meta.env.PUBLIC_FEE_ACCOUNT === 'true';

/** Perch's shared fee-budget contract on testnet (stellar-registry/perch#225),
 *  wasm sha256 81d286a92e490c28d6eee6c902cd1f18e0f6588ba7966ddf3ffd7251ef89c22e:
 *  an instance built from Perch main's source (83d1143, perch#227) and
 *  deployed for testnet. It moves to the address Perch publishes in
 *  `vendor/perch/deployments/testnet.json` once the fee budget is published
 *  through Perch's release path. No other network has one. */
export const FEE_BUDGET_TESTNET = 'CAYP32PVC7JX6IAF3W7UEYQOCBQ2YVSTTPWHEU4E3YVPTVX7SHG4GZBL';

/** This build's fee-budget contract, or `''` where there is none. */
export const FEE_BUDGET_CONTRACT: string = NETWORK_NAME === 'testnet' ? FEE_BUDGET_TESTNET : '';

/** Whether an account may pay fees from its fee account in this build. */
export function feeAccountEnabled(): boolean {
  return FEE_ACCOUNT_FLAG && FEE_BUDGET_CONTRACT !== '';
}

/** What a fee account with no subentries can never spend: the 2 x 0.5 XLM
 *  base reserve, which the native token's `balance` includes. */
export const FEE_ACCOUNT_RESERVE = 10_000_000n;

/** The inclusion fee a fee-account transaction bids, in stroops (0.01 XLM).
 *  F holds a few XLM, so it cannot bid the 1 XLM the classic path's
 *  submitter does. */
export const FEE_ACCOUNT_INCLUSION_FEE = 100_000;

/** What F keeps above its reserve when it pays without a refill, in stroops
 *  (0.05 XLM), so its next refill always fits: on testnet a refill costs
 *  about 0.0016 XLM plus F's 0.01 XLM inclusion bid. */
export const REFILL_HEADROOM = 500_000n;
