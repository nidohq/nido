import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// UI-only checks for the recovery pages on the Perch stack. No chain, no
// passkey: the fast tier builds with `PUBLIC_PERCH_DEPLOYMENT=none`, so every
// recovery page must say recovery is not deployed instead of guessing
// addresses, and must boot without script errors. The flows themselves run
// against live testnet in tests/e2e/testnet/perch-recovery.testnet.spec.ts.

const PORT = Number(process.env.E2E_PORT || 4399);
const DIST_DIR = join(process.cwd(), 'packages/frontend/dist');
const FAKE_CONTRACT_ID = 'CDLZFC2SYJYDZT7K7VJRL2CU7LQV6AFZ2K2QJLY7QV53KIGWXJOANPYY';
const host = `http://${FAKE_CONTRACT_ID.toLowerCase()}.nido.localhost:${PORT}`;

function collectFatal(page: import('@playwright/test').Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

test.describe('recovery pages — UI only (no chain) @fast', () => {
  test('the built pages carry the recovery mount points @fast', () => {
    for (const page of ['security/recovery', 'security/recover', 'security/guardian']) {
      const html = readFileSync(join(DIST_DIR, page, 'index.html'), 'utf-8');
      expect(html).toContain('id="recovery-root"');
    }
  });

  for (const path of ['/security/recovery/', '/security/recover/']) {
    test(`${path} says recovery is not deployed yet @fast`, async ({ page }) => {
      const errors = collectFatal(page);
      await page.goto(`${host}${path}`, { waitUntil: 'networkidle' });
      await expect(page.locator('#recovery-root')).toContainText('not deployed on this network yet');
      expect(errors).toEqual([]);
    });
  }

  test('the guardian page says recovery is not deployed yet @fast', async ({ page }) => {
    const errors = collectFatal(page);
    await page.goto(`${host}/security/guardian/#bm90LWEtcmVxdWVzdA`, { waitUntil: 'networkidle' });
    await expect(page.locator('#recovery-root')).toContainText('not deployed on this network yet');
    expect(errors).toEqual([]);
  });

  test('the security hub links to the recovery pages @fast', async ({ page }) => {
    await page.goto(`${host}/security/`, { waitUntil: 'networkidle' });
    await expect(page.locator('#recovery-section a[href="/security/recovery/"]')).toBeVisible();
    await expect(page.locator('a[href="/security/recover/"]')).toBeVisible();
    await expect(page.locator('#recovery-summary')).toContainText('Not available on this network yet');
  });

  // ZK recovery is not offered (packages/frontend/src/lib/recovery/offer.ts).
  test('the explainer describes recovery with friends, and no recovery kit to set up @fast', async ({ page }) => {
    await page.goto(`http://nido.localhost:${PORT}/how-recovery-works/`, { waitUntil: 'networkidle' });
    await expect(page.getByText('Friends never hold a key')).toBeVisible();
    await expect(page.getByText('Recovery with friends')).toBeVisible();
    await expect(page.getByText('Zero-knowledge recovery')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Read the circuit' })).toHaveCount(0);
    await expect(page.locator('#privacy')).toHaveCount(0);
  });
});
