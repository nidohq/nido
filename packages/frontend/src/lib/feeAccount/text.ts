/** What the Fees page says about a fee account (`readFeeAccountView`). */

import type { BudgetState, FeeAccountView } from './enroll';

/** Stroops as XLM, trailing zeros dropped: 12_500_000n -> "1.25". */
export function formatXlm(stroops: bigint): string {
  const sign = stroops < 0n ? '-' : '';
  const abs = stroops < 0n ? -stroops : stroops;
  const frac = (abs % 10_000_000n).toString().padStart(7, '0').replace(/0+$/, '');
  return `${sign}${abs / 10_000_000n}${frac ? `.${frac}` : ''}`;
}

export const STATE_TEXT: Record<BudgetState, string> = {
  live: 'Your fee account tops itself up from your Nido as it pays.',
  closed: 'Closed for good: your fee account no longer tops itself up. Renew to open a new budget.',
  expired: 'Expired: your fee account no longer tops itself up. Renew to keep paying from it.',
  'cap-spent': 'Used up: your fee account no longer tops itself up. Renew to keep paying from it.',
};

/** The Fees page while a recovery's move is pending. */
export const MOVE_TEXT = {
  state: 'Your Nido was recovered',
  detail:
    'Its fee account belonged to the passkey you replaced. Move it to this passkey: ' +
    "the old fee account's budget is closed, then one opens for this passkey's fee account. " +
    'Each step asks for your passkey.',
};

/** Why the Fees page has nothing to set up. */
export type FeesUnavailable = 'not-enabled' | 'no-account' | 'no-passkey';

export const UNAVAILABLE_TEXT: Record<FeesUnavailable, string> = {
  'not-enabled': 'The fee account is not enabled in this build, so there is nothing to set up here.',
  'no-account': 'Open this page from your Nido to set up its fees.',
  'no-passkey': 'This device has no passkey for this Nido, so it cannot set up its fees.',
};

/** Who pays an account's fees while its fee account is off: the relayer,
 *  or this browser's own testnet key on a build without one. */
export function payerText(path: 'relayer' | 'classic'): string {
  return path === 'relayer' ? 'Fees are paid for you today.' : "Fees are paid from this browser's testnet key today.";
}

/** The toast once closing the budget has sent the account back to `path`. */
export function closedText(path: 'relayer' | 'classic'): string {
  return path === 'relayer' ? 'Fees are paid for you again' : "Fees are paid from this browser's testnet key again";
}

/** What the page offers for `view`. */
export type FeeAction = 'turn-on' | 'finish' | 'renew' | 'close' | 'move';

export function feeActions(view: FeeAccountView): FeeAction[] {
  // Recovered here: the replaced passkey's budget is closed before anything
  // else, which the move does as its first step.
  if (view.toMove > 0) return ['move'];
  if (!view.record) return ['turn-on'];
  // Known F, but its entry or allowance never confirmed here.
  if (view.record.index === null || !view.entry) return ['finish'];
  switch (view.entry.state) {
    case 'live':
      return ['close'];
    case 'closed':
      return ['renew'];
    default:
      // Ended: renew, or close it and go back to the build's path.
      return ['renew', 'close'];
  }
}
