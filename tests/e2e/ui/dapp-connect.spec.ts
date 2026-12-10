// Connect needs no passkey (just account selection + redirect), so use the
// base Playwright test — not the shim fixture.
import { test, expect } from '@playwright/test';

const PORT = Number(process.env.E2E_PORT || 4399);
const FAKE_CONTRACT_ID = 'CBNFUWS2LJNFUWS2LJNFUWS2LJNFUWS2LJNFUWS2LJNFUWS2LJNFU7WI';
const SECOND_CONTRACT_ID = 'CCS2LJNFUWS2LJNFUWS2LJNFUWS2LJNFUWS2LJNFUWS2LJNFUWS2LSSM';
const DAPP = `http://dapp.localhost:${PORT}`;

/** Seeds the wallet origin's account registry (crates/registry's version 1
 *  document) with accounts owned here, as finishing setup would leave it. */
function seedOwned(page: import('@playwright/test').Page, accounts: string[]) {
  return page.evaluate((ids) => {
    const records = ids.map((address, i) => ({
      network: 'testnet',
      address,
      state: 'owned-here',
      changed: { device: 'seed', counter: i + 1 },
      removed: false,
    }));
    localStorage.setItem('nido:testnet:registry', JSON.stringify({ version: 1, records, clock: ids.length }));
    localStorage.setItem('nido:testnet:registry:migrated:v1', 'seeded');
  }, accounts);
}

test.describe('@fast dapp connect ceremony', () => {
  test('picker returns the chosen account via redirect', async ({ page }) => {
    // Seed the account registry on the WALLET origin (nido.localhost:PORT)
    // before loading the connect page, so the chooser finds the account.
    await page.goto(`http://nido.localhost:${PORT}/`, { waitUntil: 'load' });
    await seedOwned(page, [FAKE_CONTRACT_ID]);

    const ret = `${DAPP}/cb`;
    await page.goto(
      `http://nido.localhost:${PORT}/connect/?dapp=${encodeURIComponent(DAPP)}&return=${encodeURIComponent(ret)}`,
      { waitUntil: 'load' },
    );
    await expect(page.locator('#accounts-list .account-row')).toHaveCount(1);
    await expect(page.locator('#dapp-origin')).toContainText('dapp.localhost');
    await page.locator('#accounts-list .account-row').first().click();
    await page.waitForURL(`**/cb?nido_address=${FAKE_CONTRACT_ID}**`, { timeout: 10_000 });
    expect(new URL(page.url()).searchParams.get('nido_address')).toBe(FAKE_CONTRACT_ID);
  });

  test('cancel returns nido_connect=cancelled', async ({ page }) => {
    const ret = `${DAPP}/cb`;
    await page.goto(
      `http://nido.localhost:${PORT}/connect/?dapp=${encodeURIComponent(DAPP)}&return=${encodeURIComponent(ret)}`,
      { waitUntil: 'load' },
    );
    await page.locator('#cancel').click();
    await page.waitForURL('**/cb?nido_connect=cancelled**', { timeout: 10_000 });
  });

  // #89: reconnect with a previously connected account.
  test('previous= highlights the connected account but still shows the full list', async ({ page }) => {
    await page.goto(`http://nido.localhost:${PORT}/`, { waitUntil: 'load' });
    await seedOwned(page, [FAKE_CONTRACT_ID, SECOND_CONTRACT_ID]);

    const ret = `${DAPP}/cb`;
    await page.goto(
      `http://nido.localhost:${PORT}/connect/?dapp=${encodeURIComponent(DAPP)}&return=${encodeURIComponent(ret)}&previous=${FAKE_CONTRACT_ID}`,
      { waitUntil: 'load' },
    );
    // Both accounts listed — a reconnect is always a switch opportunity.
    await expect(page.locator('#accounts-list .account-row')).toHaveCount(2);
    // The previously connected one is highlighted, not auto-confirmed.
    await expect(page.locator('#accounts-list .account-row.current')).toHaveCount(1);
    await expect(page.locator('.account-row.current .account-current')).toHaveText('Connected');
    // Picking the OTHER account switches.
    await page
      .locator('#accounts-list .account-row:not(.current)')
      .click();
    await page.waitForURL(`**/cb?nido_address=${SECOND_CONTRACT_ID}**`, { timeout: 10_000 });
  });

  test('single-account device matching previous= auto-confirms without a click', async ({ page }) => {
    await page.goto(`http://nido.localhost:${PORT}/`, { waitUntil: 'load' });
    await seedOwned(page, [FAKE_CONTRACT_ID]);

    const ret = `${DAPP}/cb`;
    await page.goto(
      `http://nido.localhost:${PORT}/connect/?dapp=${encodeURIComponent(DAPP)}&return=${encodeURIComponent(ret)}&previous=${FAKE_CONTRACT_ID}`,
      { waitUntil: 'load' },
    );
    // No interaction needed: the picker fast-paths straight back to the dApp.
    await page.waitForURL(`**/cb?nido_address=${FAKE_CONTRACT_ID}**`, { timeout: 10_000 });
  });
});
