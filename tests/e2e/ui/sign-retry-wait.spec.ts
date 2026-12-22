import { test, expect, SEED_HEX } from '../../support/fixtures';
import { seedCredential } from '../../support/auth/seed';
import { StrKey, xdr } from '@stellar/stellar-sdk';

// After a submit that failed on the ledger (or whose outcome is unknown),
// /sign/ keeps Approve off until the earlier signed authorization has expired
// with its nonce unused (lib/signing/authSettle.ts). A reload of the request
// waits too, and so does another request for the same account. The RPC is
// answered here: the chain tip moves when the test says.

const PORT = Number(process.env.E2E_PORT || 4399);
const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 7));
const ORIGIN = `http://${ACCOUNT.toLowerCase()}.nido.localhost:${PORT}`;
const RPC = 'https://soroban-testnet.stellar.org';
const EXPIRES = 1_020;
// Testnet's state-archival config entry (minimum temporary TTL 720 ledgers).
const STATE_ARCHIVAL = 'AAAACAAAAAoAL3YAAAAC0AAB2IAAAAAAAAAEvwAAAAAAAAl+AAAD6AAAAB4AAABAAAehIAAAAAc=';

const REQUEST = {
  v: 1,
  kind: 'transfer',
  account: ACCOUNT,
  operation: {
    type: 'transfer',
    token: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    to: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7',
    amountRaw: '10000000',
    decimals: 7,
    code: 'XLM',
  },
  title: 'Send XLM',
  submitMode: 'relayer',
  returnTarget: { type: 'route', url: '/account/' },
};

/** Answer the RPC: `getLedgerEntries` at the tip `chain.tip`, with the nonce
 *  entry present once `chain.consumed`; anything else as unavailable. */
async function fakeRpc(page: import('@playwright/test').Page, chain: { tip: number; consumed: boolean }) {
  await page.route(`${RPC}/**`, async (route) => {
    const body = route.request().postDataJSON() as { id: number; method: string; params?: { keys?: string[] } };
    const reply = (result: unknown) =>
      route.fulfill({ contentType: 'application/json', body: JSON.stringify({ jsonrpc: '2.0', id: body.id, result }) });
    if (body.method === 'getLedgerEntries') {
      const key = body.params!.keys![0]!;
      const kind = xdr.LedgerKey.fromXdr(key, 'base64').type;
      if (kind === 'configSetting') {
        return reply({ entries: [{ key, xdr: STATE_ARCHIVAL, lastModifiedLedgerSeq: 2332 }], latestLedger: chain.tip });
      }
      const nonce = xdr.LedgerEntryData.contractData(
        new xdr.ContractDataEntry({
          ext: xdr.ExtensionPoint.v0(),
          contract: xdr.expectUnionVariant(xdr.LedgerKey.fromXdr(key, 'base64'), 'contractData').contractData.contract,
          key: xdr.expectUnionVariant(xdr.LedgerKey.fromXdr(key, 'base64'), 'contractData').contractData.key,
          durability: xdr.ContractDataDurability.temporary,
          val: xdr.ScVal.scvVoid(),
        }),
      ).toXdr('base64');
      return reply({
        entries: chain.consumed ? [{ key, xdr: nonce, lastModifiedLedgerSeq: EXPIRES - 3, liveUntilLedgerSeq: EXPIRES + 716 }] : [],
        latestLedger: chain.tip,
      });
    }
    if (body.method === 'getTransactions') {
      return reply({ transactions: [], latestLedger: chain.tip, latestLedgerCloseTimestamp: 0, oldestLedger: 1, oldestLedgerCloseTimestamp: 0, cursor: '' });
    }
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32603, message: 'unavailable in this test' } }),
    });
  });
}

/** Open `/sign/?req=req1` with an earlier signed authorization of the
 *  account still pending, made for the sign request `earlierReqId`. */
async function openAfterFailedAttempt(page: import('@playwright/test').Page, earlierReqId = 'req1') {
  await page.goto(`${ORIGIN}/account/`, { waitUntil: 'load' });
  await seedCredential(page, ACCOUNT, SEED_HEX, 'default');
  await page.evaluate(
    ([req, pending, account, earlier]) => {
      sessionStorage.setItem('nido:signreq:req1', req);
      sessionStorage.setItem(`nido:signreq:${earlier}`, req);
      sessionStorage.setItem(`nido:sign-pending-auth:${account}`, pending);
    },
    [
      JSON.stringify(REQUEST),
      JSON.stringify({ reqId: earlierReqId, account: ACCOUNT, nonce: '42', expirationLedger: EXPIRES, hash: null }),
      ACCOUNT,
      earlierReqId,
    ],
  );
  await page.goto(`${ORIGIN}/sign/?req=req1`, { waitUntil: 'load' });
}

test.describe('@fast sign: approving again after a failed attempt', () => {
  test('Approve stays off until the earlier approval has expired unused', async ({ page }) => {
    const chain = { tip: 1_010, consumed: false };
    await fakeRpc(page, chain);
    await openAfterFailedAttempt(page);

    await expect(page.locator('#error-box')).toContainText(`can still be used until ledger ${EXPIRES}`);
    await expect(page.locator('#approve')).toBeDisabled();
    chain.tip = EXPIRES; // still valid through its expiration ledger
    await page.waitForTimeout(3_000);
    await expect(page.locator('#approve')).toBeDisabled();

    chain.tip = EXPIRES + 1;
    await expect(page.locator('#error-box')).toContainText('expired unused, so you can approve again', { timeout: 10_000 });
    await expect(page.locator('#approve')).toBeEnabled();
    expect(await page.evaluate((a) => sessionStorage.getItem(`nido:sign-pending-auth:${a}`), ACCOUNT)).toBeNull();
  });

  test('an earlier approval that was used meanwhile reports the request as done', async ({ page }) => {
    const chain = { tip: 1_010, consumed: false };
    await fakeRpc(page, chain);
    await openAfterFailedAttempt(page);
    await expect(page.locator('#approve')).toBeDisabled();

    chain.consumed = true;
    await page.waitForURL('**/account/?txhash=*', { timeout: 10_000 });
    expect(await page.evaluate(() => sessionStorage.getItem('nido:signreq:req1'))).toBeNull();
  });

  test('a new request for the account waits for an earlier request\'s approval', async ({ page }) => {
    const chain = { tip: 1_010, consumed: false };
    await fakeRpc(page, chain);
    await openAfterFailedAttempt(page, 'req0');

    await expect(page.locator('#error-box')).toContainText(`can still be used until ledger ${EXPIRES}`);
    await expect(page.locator('#approve')).toBeDisabled();

    chain.tip = EXPIRES + 1;
    await expect(page.locator('#error-box')).toContainText('expired unused, so you can approve again', { timeout: 10_000 });
    await expect(page.locator('#approve')).toBeEnabled();
  });

  test('an earlier request that went through meanwhile is reported, and this request is not returned as done', async ({ page }) => {
    const chain = { tip: 1_010, consumed: false };
    await fakeRpc(page, chain);
    await openAfterFailedAttempt(page, 'req0');
    await expect(page.locator('#approve')).toBeDisabled();

    chain.consumed = true;
    await expect(page.locator('#error-box')).toContainText('An earlier request from this account went through', { timeout: 10_000 });
    await expect(page.locator('#approve')).toBeEnabled();
    expect(new URL(page.url()).pathname).toBe('/sign/');
    expect(await page.evaluate(() => sessionStorage.getItem('nido:signreq:req0'))).toBeNull();
    expect(await page.evaluate(() => sessionStorage.getItem('nido:signreq:req1'))).not.toBeNull();
  });
});
