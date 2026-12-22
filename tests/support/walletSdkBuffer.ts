// Injected into the wallet SDK bundle (walletSdk.ts): the Buffer global
// stellar-sdk's XDR expects in a browser.
import { Buffer } from 'buffer';

if (typeof (globalThis as { Buffer?: unknown }).Buffer === 'undefined') {
  (globalThis as { Buffer?: unknown }).Buffer = Buffer;
}

export {};
