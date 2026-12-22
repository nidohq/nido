import { describe, expect, it } from 'vitest';
import { modeChoices, ZK_RECOVERY_OFFERED } from './offer';

describe('recovery modes on offer', () => {
  it('does not offer ZK recovery', () => {
    expect(ZK_RECOVERY_OFFERED).toBe(false);
  });

  it('offers a new setup, or a friends-only one, friends only', () => {
    expect(modeChoices(undefined, false)).toEqual(['guardian-only']);
    expect(modeChoices('guardian-only', false)).toEqual(['guardian-only']);
  });

  it('keeps an enrolled kit mode beside friends only', () => {
    expect(modeChoices('zk-only', false)).toEqual(['guardian-only', 'zk-only']);
    expect(modeChoices('combined', false)).toEqual(['guardian-only', 'combined']);
  });

  it('offers every mode when ZK recovery is offered', () => {
    for (const enrolled of [undefined, 'guardian-only', 'zk-only', 'combined'] as const) {
      expect(modeChoices(enrolled, true)).toEqual(['guardian-only', 'zk-only', 'combined']);
    }
  });
});
