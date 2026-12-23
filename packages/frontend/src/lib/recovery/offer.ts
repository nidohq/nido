/**
 * Whether Nido offers ZK recovery (a recovery kit) to set up. One switch for
 * every new-enrollment surface, on every network:
 *
 * - the settings' "recovery kit only" and "friends and kit" choices, and
 *   making or replacing a kit there or when moving recovery to the current
 *   service (`settingsPage.ts`);
 * - the explainer at `/how-recovery-works/`, and the one-line summary on
 *   the Security page before it loads (`pages/security/index.astro`).
 *
 * An account that already has a kit enrolled keeps every path that reads its
 * on-chain mode, whatever this says: the settings show its setup and let it
 * switch to friends only, a cancellation or a recovery proves with the kit,
 * and a recovery declares the fresh kit it must (`recoverPage.ts`, `ui.ts`).
 *
 * Static text that cannot read this switch and says friends only:
 * `pages/docs/concepts.md`.
 */
import type { RecoveryMode } from './model.js';

export const ZK_RECOVERY_OFFERED = false;

/** The modes the settings let an owner pick: all three when kits are
 *  offered, otherwise friends only, plus the account's enrolled mode so an
 *  account with a kit sees its setup and can keep it. */
export function modeChoices(enrolled: RecoveryMode | undefined, offered: boolean): RecoveryMode[] {
  if (offered) return ['guardian-only', 'zk-only', 'combined'];
  return enrolled === undefined || enrolled === 'guardian-only' ? ['guardian-only'] : ['guardian-only', enrolled];
}
