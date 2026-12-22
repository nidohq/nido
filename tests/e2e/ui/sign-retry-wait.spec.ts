import { test, expect, SEED_HEX } from '../../support/fixtures';
import { seedCredential } from '../../support/auth/seed';
import { Account, Address, Networks, Operation, StrKey, TransactionBuilder, xdr } from '@stellar/stellar-sdk';

// After a submit that failed on the ledger (or whose outcome is unknown),
// /sign/ keeps Approve off until the earlier signed authorization has expired
// with its nonce unused (lib/signing/authSettle.ts). A reload of the request
// waits too, and so does another request for the same account, in this
// window or another one. The RPC is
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
    const unavailable = () =>
      route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32603, message: 'unavailable in this test' } }),
      });
    if (body.method === 'getLedgerEntries') {
      const key = body.params!.keys![0]!;
      const kind = xdr.LedgerKey.fromXdr(key, 'base64').type;
      if (kind === 'configSetting') {
        return reply({ entries: [{ key, xdr: STATE_ARCHIVAL, lastModifiedLedgerSeq: 2332 }], latestLedger: chain.tip });
      }
      // Only the nonce entry is answered: the page reads other entries too
      // (a dApp transaction's source account).
      if (kind !== 'contractData') return unavailable();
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
    return unavailable();
  });
}

const PENDING_KEY = `nido:testnet:sign-pending-auth:${ACCOUNT}`;
const pendingRecord = (page: import('@playwright/test').Page) =>
  page.evaluate((key) => localStorage.getItem(key), PENDING_KEY);

const HOUR_MS = 60 * 60 * 1000;

/** Open `/sign/?req=req1` with an earlier signed authorization of the
 *  account still pending, made for the sign request `earlierReqId` and
 *  stored `ageMs` ago. */
async function openAfterFailedAttempt(page: import('@playwright/test').Page, earlierReqId = 'req1', ageMs = 0) {
  await page.goto(`${ORIGIN}/account/`, { waitUntil: 'load' });
  await seedCredential(page, ACCOUNT, SEED_HEX, 'default');
  await page.evaluate(
    ([req, pending, account, earlier]) => {
      sessionStorage.setItem('nido:signreq:req1', req);
      sessionStorage.setItem(`nido:signreq:${earlier}`, req);
      localStorage.setItem(`nido:testnet:sign-pending-auth:${account}`, pending);
    },
    [
      JSON.stringify(REQUEST),
      JSON.stringify({ request: earlierReqId, account: ACCOUNT, nonce: '42', expirationLedger: EXPIRES, hash: null, createdAt: Date.now() - ageMs }),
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
    await expect(page.locator('#cancel')).toBeVisible();
    await expect(page.locator('#cancel')).toBeEnabled();
    chain.tip = EXPIRES; // still valid through its expiration ledger
    await page.waitForTimeout(3_000);
    await expect(page.locator('#approve')).toBeDisabled();

    chain.tip = EXPIRES + 1;
    await expect(page.locator('#error-box')).toContainText('expired unused, so you can approve again', { timeout: 10_000 });
    await expect(page.locator('#approve')).toBeEnabled();
    expect(await pendingRecord(page)).toBeNull();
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

  /** Open `/sign/?req=req1` with nothing pending for the account. */
  async function openIdle(page: import('@playwright/test').Page) {
    await page.goto(`${ORIGIN}/account/`, { waitUntil: 'load' });
    await seedCredential(page, ACCOUNT, SEED_HEX, 'default');
    await page.evaluate((req) => sessionStorage.setItem('nido:signreq:req1', req), JSON.stringify(REQUEST));
    await page.goto(`${ORIGIN}/sign/?req=req1`, { waitUntil: 'load' });
    await expect(page.locator('#approve')).toBeEnabled();
  }
  const OTHER_WINDOWS_RECORD = JSON.stringify({
    request: 'req0',
    account: ACCOUNT,
    nonce: '42',
    expirationLedger: EXPIRES,
    hash: null,
    createdAt: Date.now(),
  });

  test('a window that was already open waits once another window has an approval pending', async ({ page }) => {
    await fakeRpc(page, { tip: 1_010, consumed: false });
    await openIdle(page);

    const other = await page.context().newPage();
    await fakeRpc(other, { tip: 1_010, consumed: false });
    await other.goto(`${ORIGIN}/account/`, { waitUntil: 'load' });
    await other.evaluate(([key, record]) => localStorage.setItem(key, record), [PENDING_KEY, OTHER_WINDOWS_RECORD]);

    await expect(page.locator('#error-box')).toContainText(`can still be used until ledger ${EXPIRES}`);
    await expect(page.locator('#approve')).toBeDisabled();
    await expect(page.locator('#cancel')).toBeVisible();
  });

  test('clicking Approve while the account has an approval pending waits instead of signing', async ({ page }) => {
    await fakeRpc(page, { tip: 1_010, consumed: false });
    await openIdle(page);
    // Written from this window, which gets no storage event for it: the
    // page learns of it only when Approve is clicked.
    await page.evaluate(([key, record]) => localStorage.setItem(key, record), [PENDING_KEY, OTHER_WINDOWS_RECORD]);
    await expect(page.locator('#approve')).toBeEnabled();

    await page.locator('#approve').click();
    await expect(page.locator('#error-box')).toContainText(`can still be used until ledger ${EXPIRES}`);
    await expect(page.locator('#approve')).toBeDisabled();
    expect(JSON.parse((await pendingRecord(page))!)).toMatchObject({ request: 'req0', nonce: '42' });
  });

  // Past the expiration and past the last ledger an absent nonce entry still
  // proves anything (expiration - 120 + the 720-ledger minimum TTL).
  const TOO_LATE = EXPIRES + 2_000;

  test('a new request is let through once an earlier approval has expired, even when its use could not be read', async ({ page }) => {
    await fakeRpc(page, { tip: TOO_LATE, consumed: false });
    await openAfterFailedAttempt(page, 'req0');

    await expect(page.locator('#error-box')).toContainText("An earlier attempt's outcome could not be confirmed", { timeout: 10_000 });
    await expect(page.locator('#approve')).toBeEnabled();
    await expect(page.locator('#cancel')).toBeVisible();
    expect(await pendingRecord(page)).toBeNull();
    expect(await page.evaluate(() => sessionStorage.getItem('nido:signreq:req0'))).toBeNull();
  });

  test('the same request stays blocked, with Cancel, when its expired approval\'s use could not be read', async ({ page }) => {
    await fakeRpc(page, { tip: TOO_LATE, consumed: false });
    await openAfterFailedAttempt(page);

    await expect(page.locator('#error-box')).toContainText("Check your account's history before trying again", { timeout: 10_000 });
    await expect(page.locator('#approve')).toBeDisabled();
    await expect(page.locator('#cancel')).toBeVisible();
    await expect(page.locator('#cancel')).toBeEnabled();
    expect(await pendingRecord(page)).not.toBeNull();

    await page.locator('#cancel').click();
    await page.waitForURL((url) => url.pathname === '/account/', { timeout: 10_000 });
  });

  test('the same request is let through once its unreadable expired approval is over 24 hours old', async ({ page }) => {
    await fakeRpc(page, { tip: TOO_LATE, consumed: false });
    await openAfterFailedAttempt(page, 'req1', 25 * HOUR_MS);

    await expect(page.locator('#error-box')).toContainText("An earlier attempt's outcome could not be confirmed", { timeout: 10_000 });
    await expect(page.locator('#approve')).toBeEnabled();
    expect(await pendingRecord(page)).toBeNull();
  });

  test('a request without an id, opened again in a new window, still waits and is the same request', async ({ page }) => {
    const chain = { tip: 1_010, consumed: false };
    await fakeRpc(page, chain);
    const tx = new TransactionBuilder(new Account('GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7', '1'), {
      fee: '100',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.invokeContractFunction({
          contract: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
          function: 'transfer',
          args: [Address.fromString(ACCOUNT).toScVal()],
        }),
      )
      .setTimeout(0)
      .build();
    const search =
      '?' +
      new URLSearchParams({
        kind: 'tx',
        xdr: tx.toXDR(),
        dapp: 'https://dapp.example',
        return: 'https://dapp.example/back',
      }).toString();
    await page.goto(`${ORIGIN}/account/`, { waitUntil: 'load' });
    await seedCredential(page, ACCOUNT, SEED_HEX, 'default');
    await page.evaluate(
      ([key, pending]) => localStorage.setItem(key, pending),
      [
        PENDING_KEY,
        JSON.stringify({ request: search, account: ACCOUNT, nonce: '42', expirationLedger: EXPIRES, hash: null, createdAt: Date.now() }),
      ],
    );
    // The first window is closed, as a dApp's sign popup is; the request is
    // opened again in a new one, which has none of its session storage.
    const first = page;
    page = await first.context().newPage();
    await first.close();
    await fakeRpc(page, chain);
    await page.goto(`${ORIGIN}/sign/${search}`, { waitUntil: 'load' });
    expect(await page.evaluate(() => sessionStorage.length)).toBe(0);
    await expect(page.locator('#approve')).toBeDisabled();
    expect(await page.evaluate(() => window.location.search)).toBe(search);
    await expect(page.locator('#error-box')).toContainText(`can still be used until ledger ${EXPIRES}`);

    chain.consumed = true;
    // The mocked RPC lists no transactions, so the hash the dApp needs is not
    // found: the request is reported as gone through, not offered again.
    await expect(page.locator('#status')).toContainText('Your approval was used in a transaction that went through', { timeout: 10_000 });
    await expect(page.locator('#approve')).toBeDisabled();
    await expect(page.locator('#error-box')).not.toContainText('An earlier request from this account');
    expect(await pendingRecord(page)).toBeNull();
  });
});
