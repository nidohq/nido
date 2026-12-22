/** How long a read-back waits for a write this page just made. An RPC read
 *  can come from a node a ledger or two behind the one that confirmed the
 *  write, so a check that fails once is tried again before it counts as
 *  failed. Tests set `delayMs` to 0. */
export const readBack = { attempts: 8, delayMs: 1000 };

/** `check()`, tried until it holds or `readBack.attempts` reads have failed. */
export async function settled(check: () => Promise<boolean>): Promise<boolean> {
  for (let i = 1; ; i++) {
    if (await check()) return true;
    if (i >= readBack.attempts) return false;
    await new Promise((r) => setTimeout(r, readBack.delayMs));
  }
}
