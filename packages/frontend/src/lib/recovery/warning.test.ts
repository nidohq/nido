import { describe, expect, it } from 'vitest';
import type { perch } from '@nidohq/passkey-sdk';
import type { RecoverySummary } from './model.js';
import { conditionText, mayBeCollecting, recoveryWarning, warningCopy, type WarningInput } from './warning.js';

const G = (n: number) => `C${String(n).padStart(55, 'A')}`;

function summary(more: Partial<RecoverySummary> = {}): RecoverySummary {
  return {
    profile: 'loss',
    mode: 'guardian-only',
    controller: G(9),
    guardians: [G(1), G(2), G(3)],
    quorum: 2,
    zk: undefined,
    baselineDocHash: undefined,
    replaceable: ['admin'],
    delayLedgers: 120_960,
    expiryLedgers: 241_920,
    maxCancels: 3,
    ...more,
  };
}

function attempt(more: Partial<perch.Attempt> = {}): perch.Attempt {
  return {
    action: 1,
    authorized_at: 0,
    cancel_guardians: [],
    cancel_until: 0,
    cancel_zk: false,
    created_at: 900,
    epoch: 4n,
    evidence_deadline: 900 + 241_920,
    executable_after: 0,
    expires_at: 0,
    guardians: [],
    id: 0n,
    replaced: [],
    replacements_hash: Buffer.alloc(32),
    source_doc_hash: Buffer.alloc(32),
    state: { tag: 'Collecting', values: undefined },
    target_bytes_hash: Buffer.alloc(32),
    target_config_hash: Buffer.alloc(32),
    target_doc_hash: Buffer.alloc(32),
    zk_nullifier: undefined,
    ...more,
  } as perch.Attempt;
}

const noGate: perch.ActivityGate = { authorized_attempt: undefined, frozen: false, until: 0 };

function input(more: Partial<WarningInput> = {}): WarningInput {
  return { summary: summary(), gate: noGate, authorized: undefined, collecting: [], ledger: 1_000, ...more };
}

describe('recoveryWarning', () => {
  it('says nothing with recovery off, or with no live attempt', () => {
    expect(recoveryWarning(input({ summary: undefined }))).toBeUndefined();
    expect(recoveryWarning(input())).toBeUndefined();
  });

  it('warns of an authorized attempt with the ledgers left in its delay', () => {
    const w = recoveryWarning(
      input({
        gate: { authorized_attempt: 7n, frozen: false, until: 999_999 },
        authorized: { id: 7n, attempt: attempt({ executable_after: 1_000 + 17_280 }) },
      }),
    );
    expect(w).toEqual({ kind: 'authorized', attemptId: 7n, profile: 'loss', frozen: false, ledgersLeft: 17_280 });
  });

  it('says an authorized attempt past its delay can finish now', () => {
    const w = recoveryWarning(
      input({
        gate: { authorized_attempt: 7n, frozen: false, until: 999_999 },
        authorized: { id: 7n, attempt: attempt({ executable_after: 400 }) },
      }),
    );
    expect(w).toMatchObject({ kind: 'authorized', ledgersLeft: 0 });
  });

  it('prefers the authorized attempt over collecting ones', () => {
    const w = recoveryWarning(
      input({
        gate: { authorized_attempt: 2n, frozen: true, until: 999_999 },
        authorized: undefined,
        collecting: [{ id: 3n, attempt: attempt() }],
        summary: summary({ profile: 'protected' }),
      }),
    );
    expect(w).toMatchObject({ kind: 'authorized', attemptId: 2n, profile: 'protected', frozen: true });
  });

  it('notes the newest collecting attempt and how many are open', () => {
    const w = recoveryWarning(
      input({
        collecting: [
          { id: 5n, attempt: attempt({ guardians: [G(1)] }) },
          { id: 4n, attempt: attempt() },
        ],
      }),
    );
    expect(w).toMatchObject({ kind: 'collecting', attemptId: 5n, count: 2, approvals: 1 });
  });
});

describe('mayBeCollecting', () => {
  it('needs the Collecting state, the current epoch, and an open evidence window', () => {
    expect(mayBeCollecting(attempt(), 4n, 1_000)).toBe(true);
    expect(mayBeCollecting(attempt(), 5n, 1_000)).toBe(false);
    expect(mayBeCollecting(attempt({ evidence_deadline: 999 }), 4n, 1_000)).toBe(false);
    expect(mayBeCollecting(attempt({ evidence_deadline: 1_000 }), 4n, 1_000)).toBe(true);
    for (const tag of ['Authorized', 'Completed', 'Cancelled', 'Invalidated'] as const) {
      expect(mayBeCollecting(attempt({ state: { tag, values: undefined } }), 4n, 1_000)).toBe(false);
    }
  });
});

describe('conditionText', () => {
  it('names what authorizes an attempt for each mode', () => {
    expect(conditionText(summary())).toBe('2 of your friends approve it');
    expect(conditionText(summary({ quorum: 1 }))).toBe('one of your friends approves it');
    expect(conditionText(summary({ quorum: 1, guardians: [G(1)] }))).toBe('your friend approves it');
    const zk = { enrollmentId: 'ab', pool: G(5), adapter: G(6) };
    expect(conditionText(summary({ mode: 'zk-only', guardians: [], quorum: 0, zk }))).toBe('someone uses your recovery kit');
    expect(conditionText(summary({ mode: 'combined', zk }))).toBe('2 of your friends approve and your recovery kit is used');
  });
});

describe('warningCopy', () => {
  it('lets a loss owner cancel an authorized attempt, and says when it can finish', () => {
    const copy = warningCopy({ kind: 'authorized', attemptId: 1n, profile: 'loss', frozen: false, ledgersLeft: 120_960 });
    expect(copy).toMatchObject({ tone: 'danger', cancel: true, title: 'A recovery of this Nido was approved' });
    expect(copy.body).toContain('in about 7 days');
    expect(copy.body).toContain('cancel it with your passkey');
  });

  it('says a loss attempt past its delay can finish now', () => {
    const copy = warningCopy({ kind: 'authorized', attemptId: 1n, profile: 'loss', frozen: false, ledgersLeft: 0 });
    expect(copy.body).toContain('It can replace your passkey now.');
  });

  it('never offers the owner a cancel under protected', () => {
    const copy = warningCopy({ kind: 'authorized', attemptId: 1n, profile: 'protected', frozen: true, ledgersLeft: 10 });
    expect(copy).toMatchObject({ tone: 'danger', cancel: false });
    expect(copy.body).toContain('frozen until it finishes or your helpers cancel it');
  });

  it('keeps a collecting attempt to a note', () => {
    const one = warningCopy({ kind: 'collecting', attemptId: 3n, count: 1, approvals: 0, summary: summary() });
    expect(one).toMatchObject({ tone: 'info', cancel: false, title: 'Someone opened a recovery request for this Nido' });
    expect(one.body).toBe(
      'Nothing changes unless 2 of your friends approve it. If this wasn’t you, check your recovery settings.',
    );
    const two = warningCopy({ kind: 'collecting', attemptId: 3n, count: 2, approvals: 1, summary: summary() });
    expect(two.title).toBe('2 recovery requests are open for this Nido');
    expect(two.body).toContain('1 friend has approved it so far.');
  });
});
