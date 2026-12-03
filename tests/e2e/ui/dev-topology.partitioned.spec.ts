import { test, expect } from '@playwright/test';
import { Address, StrKey, xdr } from '@stellar/stellar-sdk';

// Local development serves the main site at nido.localhost and each account
// one label below it, so the two share a registrable domain the way nido.fyi
// and <c>.nido.fyi do (packages/frontend/src/lib/devHost.ts). On bare
// localhost every <c>.localhost is a site of its own: with storage partitioned
// as browsers ship it (this spec runs only in the *-partitioned projects), the
// account page's storage bridge writes into a partition the main site never
// reads, and the main site keeps the account on "Finishing setup…".

const PORT = Number(process.env.E2E_PORT || 4399);
const APEX = `http://nido.localhost:${PORT}`;
const A = StrKey.encodeContract(Buffer.alloc(32, 7));
const ACCOUNT = `http://${A.toLowerCase()}.nido.localhost:${PORT}`;

// The one ledger read the main site makes: the account's contract instance.
const instance = {
  key: xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(A).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  ).toXDR('base64'),
  xdr: xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: new xdr.ExtensionPoint(0),
      contract: Address.fromString(A).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
      val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 9)),
          storage: null,
        }),
      ),
    }),
  ).toXDR('base64'),
};

test.describe('@fast local development topology', () => {
  test('the main site sees an account set up on its account address', async ({ page }) => {
    // No chain but the account's instance: balances, names and setup checks fail fast.
    await page.context().route(/^https:\/\//, (route) => {
      const body = route.request().postData() ?? '';
      if (!body.includes('getLedgerEntries')) return route.abort();
      const { id } = JSON.parse(body);
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: { entries: [{ ...instance, lastModifiedLedgerSeq: 1, liveUntilLedgerSeq: 1000 }], latestLedger: 100 },
        }),
      });
    });

    // The main site started the setup: its registry holds the reservation,
    // and its pending list the setup secret.
    await page.goto(`${APEX}/`);
    await page.evaluate((a) => {
      const reservation = {
        network: 'testnet',
        address: a,
        state: 'pending',
        changed: { device: 'seed', counter: 1 },
        removed: false,
        setupPublicKey: '11'.repeat(32),
      };
      localStorage.setItem('nido:testnet:registry', JSON.stringify({ version: 1, records: [reservation], clock: 1 }));
      localStorage.setItem('nido:testnet:registry:migrated:v1', 'seeded');
      localStorage.setItem('nido:testnet:pending', JSON.stringify([{ contractId: a, setupKey: 'salt-a' }]));
    }, A);

    // The account's own address finishes it and hands it to the main site
    // through the storage bridge.
    await page.goto(`${ACCOUNT}/account/`);
    await page.evaluate((a) => localStorage.setItem('nido:testnet:accounts', JSON.stringify([a])), A);
    const bridged = page.waitForEvent('framedetached', (f) => f.url().includes('/nido-storage-bridge/'));
    await page.reload();
    await bridged;

    await page.goto(`${APEX}/`);
    await page.locator('[data-mynido-trigger]:visible').first().click();
    const panel = page.locator('[data-mynido-panel]:visible').first();
    await expect(panel.locator(`.mn-row[data-balance-for="${A}"]`)).toBeVisible();
    await expect(panel).not.toContainText('Finishing setup…');
  });
});
