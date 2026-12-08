import { test, expect } from '@playwright/test';

// Real-chain, quarantined with the testnet tier. The labs ML-DSA demo end to
// end on the throwaway Perch test stack, with Chromium's virtual authenticator
// (CDP) standing in for a PRF-capable passkey: create a 0.6.0 account, enrol
// an ML-DSA-65 key (apply_doc signed by the passkey; the seed encrypted with
// the passkey's PRF output), confirm the 24-word backup, then submit one call
// the ML-DSA key alone signs, and see a tampered signature refused.
// Friendbot funds the demo's throwaway fee payer.

const PORT = Number(process.env.E2E_PORT || 4399);

test.describe('@testnet labs: ML-DSA signer on the Perch test stack', () => {
  test.describe.configure({ timeout: 300_000 });

  test('enrols an ML-DSA key and submits a call it alone signs', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'needs the CDP virtual authenticator');
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
        hasPrf: true,
      },
    });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));

    await page.goto(`http://nido.localhost:${PORT}/labs/mldsa/`, { waitUntil: 'networkidle' });
    await page.locator('#labs-toggle').check();
    await expect(page.locator('#labs-demo')).toBeVisible();

    await page.locator('#create-btn').click();
    await expect(page.locator('#account-addr')).toHaveText(/^C[A-Z2-7]{55}$/, { timeout: 90_000 });

    await page.locator('#enrol-btn').click();
    await expect(page.locator('#phrase li')).toHaveCount(24, { timeout: 90_000 });
    await expect(page.locator('#custody')).toHaveText('Encrypted with your passkey (PRF)');
    await expect(page.locator('#backup-nag')).toBeVisible();

    const words = await page.locator('#phrase li').allTextContents();
    await expect(page.locator('#confirm-box')).toBeHidden();
    await page.locator('#written-btn').click();
    await expect(page.locator('#phrase')).toBeHidden();
    for (const input of await page.locator('#confirm-inputs input').all()) {
      const position = Number(await input.getAttribute('data-position'));
      await input.fill(words[position - 1]!);
    }
    await page.locator('#confirm-btn').click();
    await expect(page.locator('#backup-done')).toBeVisible();
    await expect(page.locator('#backup-nag')).toBeHidden();

    await page.locator('#mldsa-btn').click();
    await expect(page.locator('#cost-mldsa-hash a')).toHaveAttribute('href', /stellar\.expert\/explorer\/testnet\/tx\/[0-9a-f]{64}$/, {
      timeout: 90_000,
    });
    await expect(page.locator('#cost-mldsa-sig')).toHaveText('5,332 B');
    await expect(page.locator('#error')).toBeHidden();

    await page.locator('#passkey-btn').click();
    await expect(page.locator('#cost-passkey-hash a')).toBeVisible({ timeout: 90_000 });

    await page.locator('#tamper-btn').click();
    await expect(page.locator('#tamper-result')).toContainText('Refused', { timeout: 90_000 });

    console.log(
      JSON.stringify({
        account: await page.locator('#account-addr').textContent(),
        mldsa: await page.locator('#cost-table').innerText(),
      }),
    );
    expect(errors).toEqual([]);
  });

  test('without PRF, enrols only after the dev fallback is accepted', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'needs the CDP virtual authenticator');
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
        hasPrf: false,
      },
    });

    await page.goto(`http://nido.localhost:${PORT}/labs/mldsa/`, { waitUntil: 'networkidle' });
    await page.locator('#labs-toggle').check();
    await page.locator('#create-btn').click();
    await expect(page.locator('#account-addr')).toHaveText(/^C[A-Z2-7]{55}$/, { timeout: 90_000 });

    // The passkey signs, but gives no PRF secret: nothing is submitted.
    await page.locator('#enrol-btn').click();
    await expect(page.locator('#noprf-box')).toBeVisible({ timeout: 90_000 });
    await expect(page.locator('#enrol-info')).toBeHidden();

    await page.locator('#devraw-btn').click();
    await expect(page.locator('#custody')).toHaveText("Dev fallback: unencrypted in this browser's storage", { timeout: 90_000 });
    await expect(page.locator('#backup-nag')).toBeVisible();

    await page.locator('#mldsa-btn').click();
    await expect(page.locator('#cost-mldsa-hash a')).toBeVisible({ timeout: 90_000 });
  });
});
