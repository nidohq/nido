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
 *  once it does, the address comes from there. */
export const FEE_BUDGET_TESTNET = 'CBZB3ZGEFD3VFXPNKVNUIDUHQXHR7HJFAI3XSPMSUXRAEXX2LHWZZUOH';

/** Perch's shared fee-budget contract on mainnet: `perch-fee-budget` 0.2.0
 *  (the same wasm as testnet, sha256 da45a8cf…, read back from mainnet), at
 *  its content address in Perch's mainnet registry
 *  (CC236AK2RX7MUO7BV7JYDDW5KHZ3X7YYJOJKCVDC543BQBNNSUCZB7NN): the contract
 *  id that registry derives with the wasm hash as salt, which gives
 *  FEE_BUDGET_TESTNET from the testnet registry too. Perch's
 *  `deployments/mainnet.json` does not record it yet. */
export const FEE_BUDGET_MAINNET = 'CDCSYF3K4P4T7HFKJILNX4D23MYYI6MBJNPNFPYOW2PQRIZQYN7GGFJV';

/** This build's fee-budget contract, or `''` where there is none. */
export const FEE_BUDGET_CONTRACT: string =
  NETWORK_NAME === 'testnet' ? FEE_BUDGET_TESTNET : NETWORK_NAME === 'mainnet' ? FEE_BUDGET_MAINNET : '';

/** Whether an account may pay fees from its fee account in this build. */
export function feeAccountEnabled(): boolean {
  return FEE_ACCOUNT_FLAG && FEE_BUDGET_CONTRACT !== '';
}

/** What a fee account with no subentries can never spend: the 2 x 0.5 XLM
 *  base reserve, which the native token's `balance` includes. */
export const FEE_ACCOUNT_RESERVE = 10_000_000n;

/** What F lets the account move out of it (nido#469): more than F will
 *  ever hold, so the account can always take back all of it. The grant's
 *  only other limit is its expiration. */
export const FEE_GRANT_AMOUNT = 2n ** 62n;

/** The least a replaced F must hold above its reserve before a move takes
 *  it back (0.1 XLM): below it the extra passkey prompt and fee are not
 *  worth it. */
export const RECLAIM_MINIMUM = 1_000_000n;

/** The inclusion fee a fee-account transaction bids, in stroops (0.01 XLM).
 *  F holds a few XLM, so it cannot bid the 1 XLM the classic path's
 *  submitter does. */
export const FEE_ACCOUNT_INCLUSION_FEE = 100_000;

/** What F keeps above its reserve whenever it pays, in stroops (0.05 XLM),
 *  so its next refill always fits: on testnet a refill costs
 *  about 0.0016 XLM plus F's 0.01 XLM inclusion bid. */
export const REFILL_HEADROOM = 500_000n;

/** The entry the wallet opens: 2 XLM `low`, 7 XLM `target`, a 50 XLM cap,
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
