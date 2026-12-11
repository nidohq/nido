/**
 * Draws the recovery warning (`warning.ts`) into a page's
 * `RecoveryWarning.astro` slot: the account home, every signing screen, and
 * the Security hub. Best-effort: a failed read leaves the slot empty and
 * never breaks the page around it.
 *
 * Under `loss` the owner cancels an authorized attempt from the warning
 * itself, with this device's passkey (the account's `cancel_recovery`). The
 * chain code loads only after the page has rendered.
 */

import { loadCredential } from '@nidohq/passkey-sdk';
import { esc } from '../html.js';
import { toast } from '../toast.js';
import { perchDeployment } from './deployment.js';
import { warningCopy, type RecoveryWarning } from './warning.js';

/** Where a warning is drawn. A page off the account's own subdomain (the
 *  account home on a name host) cannot sign with the passkey, so it shows no
 *  cancel and links to the settings on the account's subdomain. */
export interface RecoveryWarningPlace {
  cancel?: boolean;
  settingsHref?: string;
}

/** Read `account`'s recovery and show its warning, if any, in every
 *  `RecoveryWarning.astro` slot on the page. */
export async function mountRecoveryWarnings(account: string, place: RecoveryWarningPlace = {}): Promise<void> {
  if (!perchDeployment()) return;
  let warning: RecoveryWarning | undefined;
  try {
    const { readRecoveryWarning } = await import('./chain.js');
    warning = await readRecoveryWarning(account);
  } catch {
    return;
  }
  if (!warning) return;
  for (const slot of document.querySelectorAll<HTMLElement>('[data-recovery-warning-slot]')) {
    renderRecoveryWarning(slot, account, warning, place);
  }
}

/** Fill the slot's alert (`RecoveryWarning.astro`) with `warning`. */
export function renderRecoveryWarning(
  root: HTMLElement,
  account: string,
  warning: RecoveryWarning,
  place: RecoveryWarningPlace = {},
): void {
  const alert = root.querySelector('[data-recovery-alert]') as HTMLElement | null;
  const body = root.querySelector('[data-recovery-body]') as HTMLElement | null;
  if (!alert || !body) return;
  const copy = warningCopy(warning);
  const canCancel =
    place.cancel !== false && copy.cancel && warning.kind === 'authorized' && loadCredential(account) !== null;
  alert.className = `alert ${copy.tone}`;
  alert.setAttribute('role', copy.tone === 'danger' ? 'alert' : 'status');
  alert.dataset.recoveryWarning = warning.kind;
  body.innerHTML =
    `<div class="rw-title">${esc(copy.title)}</div>` +
    `<div class="rw-text">${esc(copy.body)}</div>` +
    '<div class="rw-actions">' +
    (canCancel ? '<button type="button" class="btn soft sm" data-recovery-cancel>Cancel this recovery</button>' : '') +
    `<a class="rw-link" href="${esc(place.settingsHref ?? '/security/recovery/')}">See recovery settings</a>` +
    '</div>' +
    '<div class="rw-status" data-recovery-status hidden></div>';
  root.hidden = false;
  if (!canCancel || warning.kind !== 'authorized') return;
  const button = body.querySelector('[data-recovery-cancel]') as HTMLButtonElement;
  const status = body.querySelector('[data-recovery-status]') as HTMLElement;
  const attemptId = warning.attemptId;
  button.addEventListener('click', () => void cancel(account, attemptId, alert, body, button, status));
}

async function cancel(
  account: string,
  attemptId: bigint,
  alert: HTMLElement,
  body: HTMLElement,
  button: HTMLButtonElement,
  status: HTMLElement,
): Promise<void> {
  button.disabled = true;
  status.hidden = false;
  status.textContent = 'Confirm with your passkey…';
  try {
    const { recoveryClient, submitAsOwner } = await import('./chain.js');
    const op = await recoveryClient().ownerCancel(account, attemptId);
    await submitAsOwner(account, op.operations[0]!);
    alert.className = 'alert good';
    alert.setAttribute('role', 'status');
    alert.dataset.recoveryWarning = 'cancelled';
    body.innerHTML = '<div class="rw-title">You cancelled the recovery. Your passkey stays.</div>';
    toast({ msg: 'Recovery cancelled', icon: 'check' });
  } catch (e) {
    status.textContent = e instanceof Error ? e.message : String(e);
    button.disabled = false;
  }
}
