// Build examples/status-message-dapp into `outDir`, against the Nido
// deployment at `nidoBase` on testnet, with the example's own Vite and
// config: `node tests/support/build-example.mjs <outDir> <nidoBase>`.
//
// The generated contract client (packages/status_message) is compiled from
// its source as part of the bundle, so no build of it has to exist first and
// parallel builds share no output.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [outDir, nidoBase] = process.argv.slice(2);
if (!outDir || !nidoBase) throw new Error('usage: build-example.mjs <outDir> <nidoBase>');

const EXAMPLE = new URL('../../examples/status-message-dapp/', import.meta.url).pathname;
const { build } = await import(pathToFileURL(createRequire(join(EXAMPLE, 'package.json')).resolve('vite')).href);

Object.assign(process.env, {
  PUBLIC_STELLAR_NETWORK: 'TESTNET',
  PUBLIC_STELLAR_NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
  PUBLIC_STELLAR_RPC_URL: 'https://soroban-testnet.stellar.org',
  PUBLIC_STELLAR_HORIZON_URL: 'https://horizon-testnet.stellar.org',
  PUBLIC_NIDO_BASE: nidoBase,
});

await build({
  root: EXAMPLE,
  configFile: join(EXAMPLE, 'vite.config.ts'),
  logLevel: 'error',
  build: { outDir, emptyOutDir: true },
  resolve: {
    alias: [{ find: /^status_message$/, replacement: join(EXAMPLE, 'packages/status_message/src/index.ts') }],
  },
});
