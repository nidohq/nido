/**
 * Whether and against what this build pays fees from an account's fee
 * account (`@nidohq/passkey-sdk`'s `feeAccount`): the build flag, Perch's
 * fee-budget instance, the entries the wallet opens, and what F bids and
 * must keep.
 */

import { feeAccount } from '@nidohq/passkey-sdk';
import { NETWORK_NAME } from '../network';

/** `PUBLIC_FEE_ACCOUNT=true` turns the fee account on for this build. */
export const FEE_ACCOUNT_FLAG: boolean = import.meta.env.PUBLIC_FEE_ACCOUNT === 'true';

/** Perch's shared fee-budget contract on testnet (stellar-registry/perch#225):
 *  `perch-fee-budget` 0.2.0, wasm sha256
 *  da45a8cf3d2acc2c7a750c1a7800335c879f1dfa3c8d0ab1924c8a237b3faac8, at its
 *  content address in Perch's testnet registry
 *  (CDZGU4AIND6QRCGAN72I7DCS2EKRZ76JSKYY7KKJR4CG5IR2AMFIBZTM). Perch's
 *  `deployments/testnet.json` at Nido's Perch pin does not record it yet;
 *  once it does, the address comes from there. No other network has one in
 *  this build. */
export const FEE_BUDGET_TESTNET = 'CBZB3ZGEFD3VFXPNKVNUIDUHQXHR7HJFAI3XSPMSUXRAEXX2LHWZZUOH';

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

/** What F keeps above its reserve whenever it pays, in stroops (0.05 XLM),
 *  so its next refill always fits: on testnet a refill costs
 *  about 0.0016 XLM plus F's 0.01 XLM inclusion bid. */
export const REFILL_HEADROOM = 500_000n;

/** The entry the wallet opens: 2 XLM `low`, 5 XLM `target`, a 50 XLM cap,
 *  lasting as long as an allowance can. */
export const BUDGET_DEFAULTS: feeAccount.BudgetDefaults = feeAccount.TESTNET_BUDGET_DEFAULTS;

/** Testnet's `maxEntryTtl` network setting, in ledgers (read 2026-12-15):
 *  an allowance's expiration ledger must be less than this many ledgers
 *  ahead, and `approve`'s simulation fails before anything is sent if the
 *  setting shrinks below it. */
export const MAX_ENTRY_TTL = 3_110_400;

/** What F must be able to spend, above its reserve and `REFILL_HEADROOM`,
 *  to pay for a budget call itself (1 XLM): opening an entry cost
 *  0.59 XLM on testnet, for the new persistent entry. Below it the wallet's
 *  Friendbot-funded submitter pays instead. */
export const BUDGET_CALL_FEE = 10_000_000n;

/** What a working F keeps: its reserve, a refill's target and one budget
 *  call. Everything above it at enrolment goes to the account. */
export const FEE_ACCOUNT_KEEPS = FEE_ACCOUNT_RESERVE + BUDGET_DEFAULTS.target + BUDGET_CALL_FEE;

/** The allowance F gives the account, so that after a recovery the account
 *  can take back what the replaced passkey's F holds: all F could ever hold,
 *  since native balances are i64 stroops. */
export const RECLAIM_ALLOWANCE = 9_223_372_036_854_775_807n;

/** What F must be able to spend, above its reserve and `REFILL_HEADROOM`,
 *  to renew that allowance with a budget renewal (0.02 XLM): its 0.01 XLM
 *  inclusion bid and room for the call's resource fee. */
export const RECLAIM_APPROVE_FEE = 200_000n;
