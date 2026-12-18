import { expect, type Page } from '@playwright/test';

/**
 * Carry a new-account flow past "Fund your Nido" whenever it shows. A build
 * with the fee account on (`PUBLIC_FEE_ACCOUNT=true`, as the testnet tier
 * builds) asks the person to fund the fee account before setup; on testnet
 * its Friendbot button does that. Registered once per page: Playwright runs
 * the handler before any action or assertion that the step would block, so
 * a spec's own steps stay as they are, and a build without the step never
 * triggers it.
 */
export async function passFundStep(page: Page): Promise<void> {
  await page.addLocatorHandler(page.locator('#fund-section'), async () => {
    const proceed = page.locator('#fund-continue');
    // Continue enables once the page's balance poll (every 5 s) sees enough.
    if (await proceed.isDisabled()) await page.locator('#fund-friendbot').click();
    await expect(proceed).toBeEnabled({ timeout: 120_000 });
    await proceed.click();
  });
}
