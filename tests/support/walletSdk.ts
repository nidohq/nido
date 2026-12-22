import { build } from 'esbuild';
import { join } from 'node:path';
import type { Page } from '@playwright/test';

// `__dirname`, not `import.meta.url`: see auth/bundle.ts. An ES module spec
// (the testnet tier's) cannot load this, and bundles the SDK itself.
const here = __dirname;
let cached: string | null = null;

/** `@nidohq/wallet-sdk`, from source, as one IIFE that sets
 *  `window.NidoWalletSdk` (memoized): what a dApp page would load. */
export async function walletSdkScript(): Promise<string> {
  if (cached) return cached;
  const result = await build({
    entryPoints: [join(here, '../../packages/wallet-sdk/src/index.ts')],
    bundle: true,
    format: 'iife',
    globalName: 'NidoWalletSdk',
    platform: 'browser',
    target: 'es2020',
    write: false,
    legalComments: 'none',
    // stellar-sdk's XDR reads the Buffer global.
    inject: [join(here, 'walletSdkBuffer.ts')],
  });
  cached = result.outputFiles[0]!.text;
  return cached;
}

/** Open a blank page at `dappOrigin` running the wallet SDK. */
export async function openDappPage(page: Page, dappOrigin: string): Promise<void> {
  const url = `${dappOrigin}/wallet-sdk-dapp/`;
  await page.route(url, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>dApp</title><body>dApp</body>' }),
  );
  await page.goto(url, { waitUntil: 'load' });
  await page.addScriptTag({ content: await walletSdkScript() });
}
