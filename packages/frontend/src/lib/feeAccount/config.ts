/**
 * Whether and against what this build pays fees from an account's fee
 * account (`@nidohq/passkey-sdk`'s `feeAccount`): the build flag, Perch's
 * fee-budget instance, and the entry sizes.
 */

import { feeAccount } from '@nidohq/passkey-sdk';
import { NETWORK_NAME } from '../network';

/** `PUBLIC_FEE_ACCOUNT=true` turns the fee account on for this build. */
export const FEE_ACCOUNT_FLAG: boolean = import.meta.env.PUBLIC_FEE_ACCOUNT === 'true';

/** Perch's shared fee-budget contract on testnet (stellar-registry/perch#225),
 *  wasm sha256 459dd349089178c3b7a04a16c7aa14ea0cd58f950ba8f4d80e682380a1c2138f.
 *  No other network has one. */
export const FEE_BUDGET_TESTNET = 'CCBSCQRH2AHYNHJIDAUIJRKTR22IPOSKMGF2IS6T34T42AFKW46CR3UV';

/** This build's fee-budget contract, or `''` where there is none. */
export const FEE_BUDGET_CONTRACT: string = NETWORK_NAME === 'testnet' ? FEE_BUDGET_TESTNET : '';

/** Whether an account may pay fees from its fee account in this build. */
export function feeAccountEnabled(): boolean {
  return FEE_ACCOUNT_FLAG && FEE_BUDGET_CONTRACT !== '';
}

/** How big an entry the wallet opens. */
export const BUDGET_DEFAULTS: feeAccount.BudgetDefaults = feeAccount.TESTNET_BUDGET_DEFAULTS;

/** What a fee account with no subentries can never spend: the 2 x 0.5 XLM
 *  base reserve, which the native token's `balance` includes. */
export const FEE_ACCOUNT_RESERVE = 10_000_000n;

/** The inclusion fee a fee-account transaction bids, in stroops (0.01 XLM).
 *  F holds a few XLM, so it cannot bid the 1 XLM the relayer path does. */
export const FEE_ACCOUNT_INCLUSION_FEE = 100_000;
