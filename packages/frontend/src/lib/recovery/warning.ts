/**
 * The recovery warning the owner sees on the account home and on every
 * signing screen: what the account's recovery attempts mean for them right
 * now. Pure: `readRecoveryWarning` (chain.ts) does the reads, and
 * `warningBanner.ts` draws it.
 *
 * Two levels, from Perch's attempt states (spec §6.2):
 *
 * - `authorized`: the condition was met and the attempt is waiting out its
 *   delay, or can already finish. Under `loss` the owner's passkey can still
 *   cancel it (spec §6.3 T7); under `protected` the account is frozen and
 *   only the enrolled helpers can.
 * - `collecting`: someone opened an attempt, which changes nothing until the
 *   condition is met (spec D2). Anyone may open one, so this is a note, not
 *   an alarm; it is the earliest sign a recovery is being tried.
 */

import type { perch } from '@nidohq/passkey-sdk';
import { condition, ledgersToText, type RecoveryProfile, type RecoverySummary } from './model.js';

/** One attempt as the controller stores it, with its id. */
export interface AttemptAt {
  id: bigint;
  attempt: perch.Attempt;
}

/** What the reads found, for `recoveryWarning`. */
export interface WarningInput {
  summary: RecoverySummary | undefined;
  gate: perch.ActivityGate | undefined;
  /** The gate's authorized attempt, read by its id. */
  authorized: AttemptAt | undefined;
  /** Live attempts still collecting evidence, newest first. */
  collecting: AttemptAt[];
  /** The latest closed ledger. */
  ledger: number;
}

export type RecoveryWarning =
  | {
      kind: 'authorized';
      attemptId: bigint;
      profile: RecoveryProfile;
      frozen: boolean;
      /** Ledgers until it can finish; 0 once it can. */
      ledgersLeft: number;
    }
  | {
      kind: 'collecting';
      /** The newest live collecting attempt. */
      attemptId: bigint;
      count: number;
      /** Distinct guardians that approved the newest one so far. */
      approvals: number;
      summary: RecoverySummary;
    };

/** The warning the account's recovery state calls for, or `undefined`. */
export function recoveryWarning(input: WarningInput): RecoveryWarning | undefined {
  const { summary, gate } = input;
  if (!summary) return undefined;
  if (gate?.authorized_attempt != null) {
    const executableAfter = input.authorized?.attempt.executable_after ?? 0;
    return {
      kind: 'authorized',
      attemptId: BigInt(gate.authorized_attempt),
      profile: summary.profile,
      frozen: gate.frozen,
      ledgersLeft: Math.max(0, executableAfter - input.ledger),
    };
  }
  const newest = input.collecting[0];
  if (!newest) return undefined;
  return {
    kind: 'collecting',
    attemptId: newest.id,
    count: input.collecting.length,
    approvals: newest.attempt.guardians.length,
    summary,
  };
}

/** Whether `attempt`, read at `ledger` under `epoch`, may still be live and
 *  collecting: a stored `Collecting` state, the current epoch, and its
 *  evidence window open (spec §6.2). A sibling's authorization can still
 *  have invalidated it, which only the controller's `attempt_live` knows. */
export function mayBeCollecting(attempt: perch.Attempt, epoch: bigint, ledger: number): boolean {
  return (
    attempt.state.tag === 'Collecting' &&
    BigInt(attempt.epoch) === epoch &&
    ledger <= attempt.evidence_deadline
  );
}

/** The words for a warning. `cancel` says the owner's passkey can cancel it
 *  from where the warning is shown. */
export interface WarningCopy {
  tone: 'danger' | 'info';
  title: string;
  body: string;
  cancel: boolean;
}

/** What it takes to authorize an attempt, as the owner would say it. */
export function conditionText(summary: RecoverySummary): string {
  const need = condition(summary);
  const friends =
    need.guardians === 1
      ? summary.guardians.length === 1
        ? 'your friend approves it'
        : 'one of your friends approves it'
      : `${need.guardians} of your friends approve it`;
  if (need.guardians && need.zk) return `${friends.replace(/ it$/, '')} and your recovery kit is used`;
  if (need.zk) return 'someone uses your recovery kit';
  return friends;
}

export function warningCopy(w: RecoveryWarning): WarningCopy {
  if (w.kind === 'collecting') {
    const someone = w.count > 1 ? `${w.count} recovery requests are open` : 'Someone opened a recovery request';
    const progress =
      w.approvals > 0 ? ` ${w.approvals} ${w.approvals === 1 ? 'friend has' : 'friends have'} approved it so far.` : '';
    return {
      tone: 'info',
      title: `${someone} for this Nido`,
      body: `Nothing changes unless ${conditionText(w.summary)}.${progress} If this wasn’t you, check your recovery settings.`,
      cancel: false,
    };
  }
  const when =
    w.ledgersLeft > 0
      ? `It can replace your passkey in about ${ledgersToText(w.ledgersLeft)}.`
      : 'It can replace your passkey now.';
  if (w.profile === 'loss') {
    return {
      tone: 'danger',
      title: 'A recovery of this Nido was approved',
      body: `${when} If you didn’t ask for it, cancel it with your passkey.`,
      cancel: true,
    };
  }
  return {
    tone: 'danger',
    title: 'A recovery of this Nido was approved',
    body: `${when} ${w.frozen ? 'This Nido is frozen until it finishes or your helpers cancel it.' : 'Only your helpers can cancel it.'}`,
    cancel: false,
  };
}
