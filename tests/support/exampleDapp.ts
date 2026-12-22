import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import type { BrowserContext } from '@playwright/test';

// `__dirname`, not `import.meta.url`: see walletSdk.ts.
const here = __dirname;
const builds = new Map<string, string>();

const TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
};

/** examples/status-message-dapp, built for testnet against the Nido
 *  deployment at `nidoBase` (once per worker, a few seconds): its directory. */
export function exampleBuild(nidoBase: string): string {
  const cached = builds.get(nidoBase);
  if (cached) return cached;
  const out = mkdtempSync(join(tmpdir(), 'nido-example-dapp-'));
  execFileSync(process.execPath, [join(here, 'build-example.mjs'), out, nidoBase], { stdio: 'pipe' });
  builds.set(nidoBase, out);
  return out;
}

/** Serve the build in `dir` at `origin` to every page of `context`, as a
 *  single-page app: a path with no file extension gets index.html. */
export async function serveExample(context: BrowserContext, origin: string, dir: string): Promise<void> {
  await context.route(
    (url) => url.origin === origin,
    async (route) => {
      const path = decodeURIComponent(new URL(route.request().url()).pathname);
      const file = join(dir, extname(path) ? path : 'index.html');
      if (!file.startsWith(dir)) return route.fulfill({ status: 404 });
      try {
        return await route.fulfill({
          body: readFileSync(file),
          contentType: TYPES[extname(file)] ?? 'application/octet-stream',
        });
      } catch {
        return route.fulfill({ status: 404 });
      }
    },
  );
}
