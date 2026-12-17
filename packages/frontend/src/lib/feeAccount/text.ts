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

/** The toast once a recovery's move is done: what came back from the
 *  replaced fee account (`reclaimed`) and what stayed with it above its
 *  reserve (`left`, `null` where its balance could not be read). */
export function movedText(reclaimed: bigint, left: bigint | null): string {
  const moved = 'Your fee account moved to this passkey';
  const back = reclaimed > 0n ? `, and ${formatXlm(reclaimed)} XLM came back from the replaced one` : '';
  if (left === 0n) return moved + back;
  const stayed = left === null ? 'some XLM may have stayed' : `${formatXlm(left)} XLM stayed`;
  return `${moved}${back}, but ${stayed} with the replaced fee account`;
}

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

/** What the page says turning the fee account on takes: opening the budget
 *  and approving its allowance, after a prompt that reads the fee account's
 *  key from the passkey where there is one (`readsPrf`, `enrollReadsPrf`). */
export function turnOnText(readsPrf: boolean): string {
  return `Turn on your fee account to pay them from your Nido instead. It takes ${readsPrf ? 'three' : 'two'} passkey confirmations.`;
}

/** New-account setup's "Finalizing your wallet" after its fee-budget
 *  prompts were refused or closed (`finalizeRefusal`): the account exists
 *  and holds its starting balance; `left` confirmations finish it. */
export function finalizeContinueText(left: 1 | 2): string {
  const confirmations = left === 2 ? 'Two passkey confirmations are' : 'One passkey confirmation is';
  return `Your Nido is created and funded. ${confirmations} left to set up the budget that pays its network fees. Tap Continue when you're ready.`;
}

/** The toast once closing the budget has sent the account back to `path`. */
export function closedText(path: 'relayer' | 'classic'): string {
  return path === 'relayer' ? 'Fees are paid for you again' : "Fees are paid from this browser's testnet key again";
}

/** What the page shows while closing, for the passkey prompts it brings:
 *  reading the fee account's key from the passkey (`readsPrf`,
 *  `closeReadsPrf`) takes a prompt of its own, and an entry that already
 *  reads closed is not closed again. `null` where nothing prompts. */
export function closeProgressText(readsPrf: boolean, entryClosed: boolean): string | null {
  if (readsPrf) {
    return entryClosed
      ? "Confirm with your passkey so your fee account's XLM comes back to your Nido…"
      : 'Confirm twice with your passkey: once to reach your fee account so its XLM comes back to your Nido, once to end the budget…';
  }
  return entryClosed ? null : 'Confirm ending the budget with your passkey…';
}

/** What closing did with F's balance: `swept` is what F sent the account,
 *  or `null` where this browser has no key for F. */
export function sweptText(swept: bigint | null): string {
  if (swept === null) return "Your fee account keeps its XLM: this browser has no key for it.";
  return swept > 0n ? `Your fee account sent ${formatXlm(swept)} XLM back to your Nido.` : '';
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
  // Ended (closed, expired or used up): renew, or stop paying from it and
  // go back to the build's path.
  return view.entry.state === 'live' ? ['close'] : ['renew', 'close'];
}
