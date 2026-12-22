// No passkey is used here (the picker needs none, and the signing window
// refuses before it would ask), so the base Playwright test will do.
import { test, expect, type BrowserContext, type Page, type Route } from '@playwright/test';
import {
  Account,
  Operation,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  Networks,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { exampleBuild, serveExample } from '../../support/exampleDapp';
import { walletSdkScript } from '../../support/walletSdk';

// The example dApp (examples/status-message-dapp) end to end: it connects a
// Nido account with the wallet SDK's getAddress, through Nido's real account
// picker, saves a status with submitOperations, and follows it with
// getOperationsStatus over a mocked Soroban RPC.
//
// The fast build has no fee account, so the real signing window refuses the
// request: the first test. The others stand in for the window's approval
// with a page that hands the request over to the dApp as the window does
// (with the SDK's own protocol helpers) and closes, and then move the mocked
// chain: the transaction lands, or the approval expires unused.

const PORT = Number(process.env.E2E_PORT || 4399);
const BASE = `http://nido.localhost:${PORT}`;
const EXAMPLE = `http://example.localhost:${PORT}`;
const RPC = 'https://soroban-testnet.stellar.org';
const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 7));
const ACCOUNT_HOST = `${ACCOUNT.toLowerCase()}.nido.localhost:${PORT}`;
const TX_HASH = 'cd'.repeat(32);
/** The stand-in approval's last valid ledger; the chain starts below it. */
const EXPIRATION = 1020;
const PENDING_KEY = 'status-message:pending-request';

/** What the mocked chain shows; tests move it. */
interface Chain {
  ledger: number;
  landed: boolean;
  /** The account's status, as `get_message` returns it. */
  message: string | null;
  /** Reads of the approval's nonce entry so far. */
  nonceReads: number;
}

test.describe('@fast example dApp on the wallet SDK', () => {
  test.describe.configure({ timeout: 120_000 });

  let dist: string;
  test.beforeAll(() => {
    dist = exampleBuild(BASE);
  });

  test.beforeEach(async ({ context }) => {
    // Nothing leaves the machine: Nido and the example are *.localhost, and
    // the RPC is answered below.
    await context.route('**/*', (route) => {
      const host = new URL(route.request().url()).hostname;
      return host === 'localhost' || host.endsWith('.localhost') ? route.continue() : route.abort();
    });
    await serveExample(context, EXAMPLE, dist);
  });

  test("the signing window's refusal shows as failed, for the operation the example built", async ({ page, context }) => {
    await mockChain(context, { ledger: 1000, landed: false, message: null, nonceReads: 0 });
    await connect(page);

    const opened = page.waitForEvent('popup');
    await save(page, 'gm from the example');
    const win = await opened;

    const outcome = page.locator('#save-outcome');
    await expect(outcome).toHaveAttribute('data-state', 'failed');
    await expect(outcome).toContainText(/fee account/i);
    await expect(win.locator('#error-box')).toContainText(/fee account/i);

    // The window got one update_message(message, author) call for the
    // connected account, at that account's own origin.
    const url = new URL(win.url());
    expect(url.host).toBe(ACCOUNT_HOST);
    expect(url.searchParams.get('kind')).toBe('ops');
    const call = invocation(url.searchParams.get('op')!);
    expect(call.fn).toBe('update_message');
    expect(call.args).toEqual(['gm from the example', ACCOUNT]);
    // An answer with no hand-over leaves nothing to follow.
    expect(await page.evaluate((k) => localStorage.getItem(k), PENDING_KEY)).toBeNull();
  });

  test('a handed-over request is pending, survives a reload, and succeeds once it lands', async ({ page, context }) => {
    const chain: Chain = { ledger: 1000, landed: false, message: null, nonceReads: 0 };
    await mockChain(context, chain);
    await standInWindow(context);
    await connect(page);

    await save(page, 'gm, landed');
    const outcome = page.locator('#save-outcome');
    await expect(outcome).toHaveAttribute('data-state', 'pending');

    // The requestId was stored before the request went out: a reload
    // follows the same request.
    await page.reload({ waitUntil: 'load' });
    await expect(outcome).toHaveAttribute('data-state', 'pending', { timeout: 15_000 });

    chain.landed = true;
    chain.message = 'gm, landed';
    await expect(outcome).toHaveAttribute('data-state', 'success', { timeout: 15_000 });
    await expect(outcome.getByRole('link', { name: 'View transaction' })).toHaveAttribute(
      'href',
      new RegExp(`/tx/${TX_HASH}$`),
    );
    // The card reads the account back.
    await expect(page.getByText('“gm, landed”')).toBeVisible();
    expect(await page.evaluate((k) => localStorage.getItem(k), PENDING_KEY)).toBeNull();
  });

  test('a handed-over request that never lands fails only once its approval has expired', async ({ page, context }) => {
    const chain: Chain = { ledger: 1000, landed: false, message: null, nonceReads: 0 };
    await mockChain(context, chain);
    await standInWindow(context);
    await connect(page);

    await save(page, 'gm, lost');
    const outcome = page.locator('#save-outcome');
    await expect(outcome).toHaveAttribute('data-state', 'pending');
    // At the expiration ledger the approval can still be used: a status
    // read taken there (the second after the move, so the first cannot have
    // started before it) leaves the request pending.
    chain.ledger = EXPIRATION;
    const reads = chain.nonceReads;
    await expect.poll(() => chain.nonceReads, { timeout: 15_000 }).toBeGreaterThan(reads + 1);
    await expect(outcome).toHaveAttribute('data-state', 'pending');

    chain.ledger = EXPIRATION + 10;
    await expect(outcome).toHaveAttribute('data-state', 'failed', { timeout: 15_000 });
    await expect(outcome).toContainText(/expired/i);
  });
});

/** Seed Nido's account registry with `ACCOUNT` (as finishing setup leaves
 *  it), then connect it to the example through Nido's account picker. */
async function connect(page: Page): Promise<void> {
  await page.goto(`${BASE}/`, { waitUntil: 'load' });
  await page.evaluate((address) => {
    const records = [
      { network: 'testnet', address, state: 'owned-here', changed: { device: 'seed', counter: 1 }, removed: false },
    ];
    localStorage.setItem('nido:testnet:registry', JSON.stringify({ version: 1, records, clock: 1 }));
    localStorage.setItem('nido:testnet:registry:migrated:v1', 'seeded');
  }, ACCOUNT);

  await page.goto(`${EXAMPLE}/`, { waitUntil: 'load' });
  const opened = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Connect Nido' }).click();
  const picker = await opened;
  await picker.locator('#accounts-list .account-row').first().click();
  await expect(page.locator('#status-draft')).toBeEnabled({ timeout: 15_000 });
}

async function save(page: Page, message: string): Promise<void> {
  await page.locator('#status-draft').fill(message);
  await page.getByRole('button', { name: 'Save' }).click();
}

/** Answer the signing window's URL with a page that hands the request over
 *  to the dApp, as an approved request is, then closes: the transaction is
 *  `TX_HASH`, the approval valid through `EXPIRATION`. */
async function standInWindow(context: BrowserContext): Promise<void> {
  const sdk = await walletSdkScript();
  const params = { account: ACCOUNT, txHash: TX_HASH, expirationLedger: EXPIRATION, rpcUrl: RPC };
  await context.route(
    (url) => url.host === ACCOUNT_HOST && (url.pathname === '/sign/' || url.pathname === '/wallet-sdk.js'),
    (route) => {
      if (new URL(route.request().url()).pathname === '/wallet-sdk.js') {
        return route.fulfill({ contentType: 'application/javascript', body: sdk });
      }
      return route.fulfill({
        contentType: 'text/html',
        body:
          '<!doctype html><title>Nido</title><script src="/wallet-sdk.js"></script>' +
          `<script>(${handOver.toString()})(${JSON.stringify(params)})</script>`,
      });
    },
  );
}

/** Runs in the stand-in window. */
function handOver(p: { account: string; txHash: string; expirationLedger: number; rpcUrl: string }): void {
  const sdk = (window as any).NidoWalletSdk;
  const q = new URLSearchParams(location.search);
  const dapp = q.get('dapp')!;
  const link = sdk.browserOpenerLink();
  const handover = {
    requestId: q.get('request'),
    account: p.account,
    networkPassphrase: q.get('network'),
    nonce: '7',
    expirationLedger: p.expirationLedger,
    txHash: p.txHash,
    rpcUrl: p.rpcUrl,
  };
  const acked = sdk.confirmHandover(handover, link, dapp);
  link.post(sdk.handoverMessage(handover), dapp);
  void acked.then(() => window.close());
}

/** The contract call in base64 operation XDR `op`. */
function invocation(op: string): { fn: string; args: unknown[] } {
  const body = xdr.Operation.fromXdr(op, 'base64').body;
  if (body.type !== 'invokeHostFunction') throw new Error(`not a contract call: ${body.type}`);
  const call = xdr.expectUnionVariant(body.invokeHostFunctionOp.hostFunction, 'hostFunctionTypeInvokeContract').invokeContract;
  return { fn: call.functionName.toString(), args: call.args.map((a) => scValToNative(a)) };
}

const CONFIG_KEY = xdr.LedgerKey.configSetting(
  new xdr.LedgerKeyConfigSetting({ configSettingId: xdr.ConfigSettingId.configSettingStateArchival }),
).toXDR('base64');

/** The state archival settings entry: the status reads take the network's
 *  minimum temporary-entry lifetime from it (testnet's: 17280 ledgers). */
const configEntry = () => ({
  key: CONFIG_KEY,
  xdr: xdr.LedgerEntryData.configSetting(
    xdr.ConfigSettingEntry.configSettingStateArchival(
      new xdr.StateArchivalSettings({
        maxEntryTtl: 3_110_400,
        minTemporaryTtl: 17_280,
        minPersistentTtl: 2_073_600,
        persistentRentRateDenominator: xdr.Int64.fromString('1215'),
        tempRentRateDenominator: xdr.Int64.fromString('2430'),
        maxEntriesToArchive: 1000,
        liveSorobanStateSizeWindowSampleSize: 30,
        liveSorobanStateSizeWindowSamplePeriod: 64,
        evictionScanSize: 100_000,
        startingEvictionScanLevel: 6,
      }),
    ),
  ).toXDR('base64'),
  lastModifiedLedgerSeq: 1,
});

/** A successful transaction's `getTransaction` answer for `hash`. Only its
 *  status is read; the envelope is any well-formed one. */
function landed(hash: string, ledger: number): Record<string, unknown> {
  const call = Operation.invokeContractFunction({
    contract: StrKey.encodeContract(Buffer.alloc(32, 3)),
    function: 'update_message',
    args: [],
  });
  const envelope = new TransactionBuilder(new Account(StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1)), '1'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(call)
    .setTimeout(0)
    .build()
    .toEnvelope()
    .toXDR('base64');
  const result = new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString('100'),
    result: xdr.TransactionResultResult.txSuccess([
      xdr.OperationResult.opInner(
        xdr.OperationResultTr.invokeHostFunction(xdr.InvokeHostFunctionResult.invokeHostFunctionSuccess(Buffer.alloc(32))),
      ),
    ]),
    ext: xdr.TransactionResultExt.v0(),
  });
  const meta = xdr.TransactionMeta.v3(
    new xdr.TransactionMetaV3({
      ext: xdr.ExtensionPoint.v0(),
      txChangesBefore: [],
      operations: [],
      txChangesAfter: [],
      sorobanMeta: null,
    }),
  );
  return {
    status: 'SUCCESS',
    txHash: hash,
    latestLedger: ledger,
    latestLedgerCloseTime: '0',
    oldestLedger: 1,
    oldestLedgerCloseTime: '0',
    ledger,
    createdAt: '0',
    applicationOrder: 1,
    feeBump: false,
    envelopeXdr: envelope,
    resultXdr: result.toXDR('base64'),
    resultMetaXdr: meta.toXDR('base64'),
  };
}

/** Answer Soroban RPC from `chain`: the ledger, the archival settings, no
 *  nonce entry (the approval is unused), `TX_HASH` once landed, and the
 *  status contract's `get_message`. Anything else is an RPC error. */
async function mockChain(context: BrowserContext, chain: Chain): Promise<void> {
  await context.route(
    (url) => url.origin === RPC,
    (route: Route) => {
      const body = route.request().postDataJSON() as { id: number; method: string; params: Record<string, unknown> };
      const reply = (result: unknown) => route.fulfill({ json: { jsonrpc: '2.0', id: body.id, result } });
      const fail = (message: string) =>
        route.fulfill({ json: { jsonrpc: '2.0', id: body.id, error: { code: -32600, message } } });
      switch (body.method) {
        case 'getLatestLedger':
          return reply({ id: 'mock', protocolVersion: 23, sequence: chain.ledger });
        case 'getLedgerEntries': {
          const keys = body.params.keys as string[];
          if (keys.includes(CONFIG_KEY)) return reply({ entries: [configEntry()], latestLedger: chain.ledger });
          chain.nonceReads++;
          return reply({ entries: [], latestLedger: chain.ledger });
        }
        case 'getTransaction':
          if (chain.landed && body.params.hash === TX_HASH) return reply(landed(TX_HASH, chain.ledger));
          return reply({
            status: 'NOT_FOUND',
            latestLedger: chain.ledger,
            latestLedgerCloseTime: '0',
            oldestLedger: 1,
            oldestLedgerCloseTime: '0',
          });
        case 'simulateTransaction': {
          const tx = TransactionBuilder.fromXDR(body.params.transaction as string, Networks.TESTNET);
          const op = tx.operations[0];
          if (op?.type !== 'invokeHostFunction') return fail('not a contract call');
          const call = xdr.expectUnionVariant(op.func, 'hostFunctionTypeInvokeContract').invokeContract;
          if (call.functionName.toString() !== 'get_message') return fail(`unmocked ${call.functionName.toString()}`);
          const value = chain.message === null ? xdr.ScVal.scvVoid() : xdr.ScVal.scvString(chain.message);
          return reply({
            latestLedger: chain.ledger,
            minResourceFee: '100',
            transactionData: new SorobanDataBuilder().build().toXDR('base64'),
            results: [{ auth: [], xdr: value.toXDR('base64') }],
            cost: { cpuInsns: '0', memBytes: '0' },
          });
        }
        default:
          return fail(`unmocked ${body.method}`);
      }
    },
  );
}
