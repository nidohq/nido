import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from '@playwright/test';

// The labs ML-DSA page (packages/frontend/src/pages/labs/mldsa/) on a testnet
// build: off until the person turns it on, and until then no response the
// browser receives carries the throwaway test stack's config. No chain: the
// demo's buttons are not pressed here (see the testnet tier's
// labs-mldsa.testnet.spec.ts).

const PORT = Number(process.env.E2E_PORT || 4399);
const STACK = JSON.parse(
  readFileSync(join(process.cwd(), 'packages/frontend/src/lib/labs/perch-test-stack.testnet.json'), 'utf8'),
);

/** Record every response body the page receives that names the stack. */
function watchForStack(page: Page): string[] {
  const hits: string[] = [];
  page.on('response', async (response) => {
    try {
      if ((await response.text()).includes(STACK.factory)) hits.push(response.url());
    } catch {
      // Redirects and aborted responses have no body.
    }
  });
  return hits;
}

test.describe('@fast labs: the Perch test stack setting', () => {
  test('is off by default, and the stack config loads only after opting in', async ({ page }) => {
    const hits = watchForStack(page);
    await page.goto(`http://nido.localhost:${PORT}/`, { waitUntil: 'networkidle' });
    await page.goto(`http://nido.localhost:${PORT}/labs/mldsa/`, { waitUntil: 'networkidle' });

    const toggle = page.locator('#labs-toggle');
    await expect(toggle).not.toBeChecked();
    await expect(page.locator('#labs-demo')).toBeHidden();
    await expect(page.locator('#labs-root')).toContainText('This is not your Nido.');
    expect(hits).toEqual([]);

    await toggle.check();
    await expect(page.locator('#labs-demo')).toBeVisible();
    await expect(page.locator('#labs-stack-label')).toContainText('THROWAWAY TEST STACK');
    await expect.poll(() => hits.length).toBeGreaterThan(0);

    // The choice is this browser's, and survives a reload; turning it off
    // hides the demo again.
    await page.reload({ waitUntil: 'networkidle' });
    await expect(toggle).toBeChecked();
    await expect(page.locator('#labs-demo')).toBeVisible();
    await toggle.uncheck();
    await expect(page.locator('#labs-demo')).toBeHidden();
  });
});
