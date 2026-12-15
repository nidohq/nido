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
  paused: 'Paused: your fee account no longer tops itself up. Renew to start again.',
  expired: 'Expired: your fee account no longer tops itself up. Renew to keep paying from it.',
  'cap-spent': 'Used up: your fee account no longer tops itself up. Renew to keep paying from it.',
};

/** What the page offers for `view`. */
export type FeeAction = 'turn-on' | 'finish' | 'renew' | 'pause';

export function feeActions(view: FeeAccountView): FeeAction[] {
  if (!view.record) return ['turn-on'];
  // Known F, but its entry or allowance never confirmed here.
  if (view.record.index === null || !view.entry) return ['finish'];
  switch (view.entry.state) {
    case 'live':
      return ['pause'];
    case 'paused':
      return ['renew'];
    default:
      // Ended: renew, or pause it and go back to the build's path.
      return ['renew', 'pause'];
  }
}
