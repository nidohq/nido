import type { BrowserContext } from '@playwright/test';

/**
 * WebKit's storage model (Safari, and every browser on iOS): a frame whose
 * origin differs from the top page's gets its own localStorage, apart from
 * that origin's real storage, even when both are one site. Playwright's
 * WebKit doesn't do this, and Chromium and Firefox share a same-site frame's
 * storage, so the storage bridge looked fine in every engine here. This
 * imitates it in any engine.
 */
export async function emulateWebKitPartitioning(context: BrowserContext) {
  await context.addInitScript(() => {
    if (window.top === window) return;
    const ancestors = location.ancestorOrigins;
    const top = ancestors?.length
      ? ancestors[ancestors.length - 1]!
      : document.referrer
        ? new URL(document.referrer).origin
        : null;
    if (!top || top === location.origin) return;
    const real = window.localStorage;
    const prefix = `__partition(${top})__`;
    const keys = () => {
      const out: string[] = [];
      for (let i = 0; i < real.length; i++) {
        const key = real.key(i);
        if (key?.startsWith(prefix)) out.push(key.slice(prefix.length));
      }
      return out;
    };
    const partitioned = {
      getItem: (key: string) => real.getItem(prefix + key),
      setItem: (key: string, value: string) => real.setItem(prefix + key, String(value)),
      removeItem: (key: string) => real.removeItem(prefix + key),
      clear: () => keys().forEach((key) => real.removeItem(prefix + key)),
      key: (i: number) => keys()[i] ?? null,
      get length() {
        return keys().length;
      },
    };
    Object.defineProperty(window, 'localStorage', { configurable: true, get: () => partitioned });
  });
}
