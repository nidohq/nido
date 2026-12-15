/**
 * The fee account, F: a classic G account whose key the wallet holds, the
 * source and fee payer of the account's transactions, refilled from the smart
 * account through an entry in Perch's shared fee-budget contract. F has no
 * authority over the account.
 */

export * from './derive.js';
export * from './config.js';
export * from './budget.js';
export * from './record.js';
