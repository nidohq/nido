import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { StrKey } from '@stellar/stellar-sdk';
import { accountViews, deploymentViews, mockPerchChain } from '../../support/perchRpcMock.mts';

// The Security page's post-quantum key card on a testnet build, over a
// mocked chain where Perch's verifier registry has not published the ML-DSA
// verifier (its read is unmocked, so it fails as an unknown name does). On a
// local development host, which counts as a preview, the card offers only the
// test-stack setting: off by default, and until it is on no response carries
// the test stack's config. The testnet tier (pq-key.testnet.spec.ts) runs the
// key end to end. Needs `packages/frontend/dist-perch`.

const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 41));
const SECURITY = `http://${ACCOUNT.toLowerCase()}.nido.localhost:4397/security/`;
const STACK = JSON.parse(
  readFileSync(join(process.cwd(), 'packages/frontend/src/lib/pqKey/perch-test-stack.testnet.json'), 'utf8'),
);

/** Every response the page receives that names the test stack's verifier. */
function watchForStack(page: Page): string[] {
  const hits: string[] = [];
  page.on('response', async (response) => {
    try {
      if ((await response.text()).includes(STACK.mldsaVerifier)) hits.push(response.url());
    } catch {
      // Redirects and aborted responses have no body.
    }
  });
  return hits;
}

async function openSecurity(page: Page): Promise<void> {
  await mockPerchChain(
    page,
    { ...deploymentViews(), ...accountViews(ACCOUNT, {}), [`${ACCOUNT}:grant`]: null },
    { deployedContracts: [ACCOUNT] },
  );
  // This device's passkey record, so the page treats the account as its own.
  await page.addInitScript((account) => {
    localStorage.setItem(`passkey:${account}:credentialId`, 'AAAA');
    localStorage.setItem(`passkey:${account}:publicKey`, `04${'11'.repeat(64)}`);
  }, ACCOUNT);
  await page.goto(SECURITY);
}

test.describe('@fast security page: post-quantum key', () => {
  test('offers only the test-stack setting, off, until it is turned on', async ({ page }) => {
    const hits = watchForStack(page);
    await openSecurity(page);

    await expect(page.locator('#pq-test-toggle-row')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('#pq-test-toggle')).not.toBeChecked();
    await expect(page.locator('#pq-body')).toBeHidden();
    await expect(page.locator('#pq-chip')).toHaveText('Off');
    expect(hits).toEqual([]);

    await page.locator('#pq-test-toggle').check();
    await expect(page.locator('#pq-body')).toBeVisible();
    await expect(page.locator('#pq-title')).toHaveText('Post-quantum test key');
    await expect(page.locator('#pq-test-note')).toContainText('Test verifier, not a backup');
    await expect(page.locator('#pq-add')).toHaveText('Add a test key');
    await expect(page.locator('#pq-key')).toBeHidden();
    await expect.poll(() => hits.length).toBeGreaterThan(0);

    // The choice is this browser's: it survives a reload, and turning it off
    // hides the key again.
    await page.reload();
    await expect(page.locator('#pq-test-toggle')).toBeChecked({ timeout: 20_000 });
    await expect(page.locator('#pq-body')).toBeVisible();
    await page.locator('#pq-test-toggle').uncheck();
    await expect(page.locator('#pq-body')).toBeHidden();
  });
});
