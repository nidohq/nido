import { test, expect } from '../../support/fixtures';
import { openDappPage } from '../../support/walletSdk';
import { Address, Asset, Keypair, Operation, StrKey, nativeToScVal, xdr } from '@stellar/stellar-sdk';

// A dApp page running @nidohq/wallet-sdk against the signing window. The
// fast build has no fee account, so a well-formed request ends at the
// window's fee-account refusal: what these cover is the transport (the
// window's answer reaching the SDK as a SEP-43 error), the methods a
// contract account answers without a window, and the window enforcing the
// request checks itself when the SDK is bypassed.

const PORT = Number(process.env.E2E_PORT || 4399);
const BASE = `http://nido.localhost:${PORT}`;
const DAPP = `http://dapp.localhost:${PORT}`;
// A valid contract address (the SDK checks the strkey's checksum).
const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 9));
const TARGET = StrKey.encodeContract(Buffer.alloc(32, 2));
const TESTNET = 'Test SDF Network ; September 2015';

const call = new xdr.InvokeContractArgs({
  contractAddress: Address.fromString(TARGET).toScAddress(),
  functionName: 'update',
  args: [nativeToScVal('hi', { type: 'string' })],
});
const invokeOp = (auth: xdr.SorobanAuthorizationEntry[] = []) =>
  Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(call), auth }).toXdr('base64');
const paymentOp = Operation.payment({
  destination: Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4)).publicKey(),
  asset: Asset.native(),
  amount: '1',
}).toXdr('base64');
const sourceCredentialsOp = invokeOp([
  new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call),
      subInvocations: [],
    }),
  }),
]);

type Sep43Error = { code: number; message: string; ext?: string[] };

/** Start `method` on a NidoWallet in the dApp page; resolves its answer. */
async function callWallet(page: import('@playwright/test').Page, method: string, args: unknown[]) {
  return page.evaluate(
    ({ base, network, account, method, args }) => {
      const sdk = (window as any).NidoWalletSdk;
      localStorage.setItem('nido:wallet-sdk:address', account);
      const w = new sdk.NidoWallet({ base, networkPassphrase: network });
      return w[method](...args);
    },
    { base: BASE, network: TESTNET, account: ACCOUNT, method, args },
  );
}

/** Open the signing window for `operation` straight from the dApp page,
 *  without the SDK's own checks, and resolve the query it answers with. */
async function openRawWindow(page: import('@playwright/test').Page, operation: string, requestId: string) {
  return page.evaluate(
    ({ base, network, account, operation, requestId }) => {
      const sdk = (window as any).NidoWalletSdk;
      const answer = new Promise<string>((resolve) =>
        addEventListener('message', (e) => {
          if (e.data?.source === 'nido-wallet' && typeof e.data.search === 'string') resolve(e.data.search);
        }),
      );
      const url = sdk.submitOperationsUrl({ base, account, operation, networkPassphrase: network, dappOrigin: location.origin, requestId });
      window.open(url, 'nido-raw', 'popup');
      return answer;
    },
    { base: BASE, network: TESTNET, account: ACCOUNT, operation, requestId },
  );
}

const reason = (e: Sep43Error | undefined) => e?.ext?.find((x) => x.startsWith('nido:'));

test.describe('@fast dApp wallet SDK and the signing window', () => {
  test('signTransaction and signMessage answer -5 for a contract account, with no window', async ({ page, context }) => {
    await openDappPage(page, DAPP);
    let popups = 0;
    context.on('page', () => popups++);
    const tx = (await callWallet(page, 'signTransaction', ['AAAA'])) as { error?: Sep43Error };
    expect(tx.error?.code).toBe(-5);
    expect(reason(tx.error)).toBe('nido:contract-account-source');
    expect(tx.error?.ext).toContain('https://nido.fyi/developers');
    const msg = (await callWallet(page, 'signMessage', ['hi'])) as { error?: Sep43Error };
    expect(msg.error?.code).toBe(-5);
    expect(msg.error?.message).toMatch(/not supported for contract accounts/i);
    expect(popups).toBe(0);
  });

  test('getOperationsStatus answers -6 for a requestId this dApp does not hold', async ({ page }) => {
    await openDappPage(page, DAPP);
    const r = (await callWallet(page, 'getOperationsStatus', ['never-sent'])) as { error?: Sep43Error };
    expect(r.error?.code).toBe(-6);
  });

  test("the window's refusal reaches submitOperations as its SEP-43 error", async ({ page }) => {
    await openDappPage(page, DAPP);
    const popup = page.waitForEvent('popup');
    const answer = callWallet(page, 'submitOperations', [[invokeOp()], { requestId: 'order-1' }]);
    const win = await popup;
    const r = (await answer) as { error?: Sep43Error };
    expect(r.error?.code).toBe(-5);
    expect(reason(r.error)).toBe('nido:fee-account-required');
    // The window says why, and nothing can be approved.
    expect(new URL(win.url()).searchParams.get('kind')).toBe('ops');
    await expect(win.locator('#error-box')).toContainText(/fee account/i);
    await expect(win.locator('#approve')).toBeDisabled();
    // A request that ended in an error does not use up its id.
    const again = callWallet(page, 'submitOperations', [[invokeOp()], { requestId: 'order-1' }]);
    expect(reason(((await again) as { error?: Sep43Error }).error)).toBe('nido:fee-account-required');
  });

  test('the window refuses a classic operation itself (-5)', async ({ page }) => {
    await openDappPage(page, DAPP);
    const search = await openRawWindow(page, paymentOp, 'raw-1');
    const q = new URLSearchParams(search);
    expect(q.get('nido_sign')).toBe('error');
    expect(q.get('nido_code')).toBe('-5');
    expect(q.getAll('nido_ext')).toContain('nido:classic-operation');
  });

  test('the window refuses source-account credentials itself (-3)', async ({ page }) => {
    await openDappPage(page, DAPP);
    const q = new URLSearchParams(await openRawWindow(page, sourceCredentialsOp, 'raw-2'));
    expect(q.get('nido_code')).toBe('-3');
    expect(q.getAll('nido_ext')).toContain('nido:source-account-credentials');
  });

  test('a request window opened without its dApp says so and cannot be approved', async ({ page }) => {
    const accountHost = `${ACCOUNT.toLowerCase()}.nido.localhost:${PORT}`;
    const q = new URLSearchParams({ kind: 'ops', op: invokeOp(), request: 'r', network: TESTNET, dapp: DAPP });
    await page.goto(`http://${accountHost}/sign/?${q}`, { waitUntil: 'load' });
    await expect(page.locator('#approve')).toBeDisabled();
    await expect(page.locator('#error-box')).toContainText(/app that asked for it/i);
  });

  test('signAuthEntry asks the window for the credentials SCVal, and a cancel there is -4', async ({ page }) => {
    await openDappPage(page, DAPP);
    const popup = page.waitForEvent('popup');
    const answer = callWallet(page, 'signAuthEntry', ['AAAA']);
    const win = await popup;
    await win.waitForLoadState('load');
    expect(new URL(win.url()).searchParams.get('format')).toBe('scval');
    await win.locator('#cancel').click();
    const r = (await answer) as { error?: Sep43Error };
    expect(r.error?.code).toBe(-4);
  });
});
