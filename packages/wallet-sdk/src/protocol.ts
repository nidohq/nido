/**
 * The protocol between a dApp's page, running this SDK, and the Nido
 * signing window it opens at `<c-address>.<base>/sign/`.
 *
 * A request is a popup whose URL carries the request; the window answers by
 * posting `{ source: 'nido-wallet', search }` back to its opener, where
 * `search` is a query string ({@link parseWindowResult}).
 *
 * `submitOperations` adds a hand-over, so that a dApp always holds a record
 * of a request before any of it can reach the network: before the account's
 * signed authorization first leaves the window, and again before each
 * transaction it sends, the window posts a {@link Handover} and waits for the
 * SDK to store it and answer with an ack. With no ack within
 * {@link HANDOVER_TIMEOUT_MS} it sends nothing and answers with an error. A
 * window that closes or a page that reloads after that can no longer lose
 * the request: the SDK answers `getOperationsStatus` from what it stored.
 */

import { accountUrl } from '@nidohq/passkey-sdk/url';
import { ErrorCode, walletError, type WalletError } from './errors.js';
import { isContractAddress, requestIdProblem } from './operations.js';

/** `source` of every message the window posts. */
export const WALLET_SOURCE = 'nido-wallet';
/** `source` of every message this SDK posts to the window. */
export const DAPP_SOURCE = 'nido-dapp';
/** The hand-over protocol's version. */
export const PROTOCOL_VERSION = 1;
/** How long the window waits for the dApp to store a hand-over. */
export const HANDOVER_TIMEOUT_MS = 15_000;

function splitScheme(base: string): [string | null, string] {
  const m = base.match(/^([a-z]+):\/\/(.+)$/i);
  return m ? [m[1]!, m[2]!] : [null, base];
}

/** The Nido deployment's apex origin, e.g. `https://nido.fyi`. A `base`
 *  with its own scheme (`http://nido.localhost:4321` in development) keeps
 *  it; otherwise it is `https`. */
export function apexOrigin(base: string): string {
  const [scheme, host] = splitScheme(base);
  return `${scheme ?? 'https'}://${host}`;
}

/** The origin of `account`'s own pages: its lowercased C address one label
 *  below the apex, where its passkey's WebAuthn rpId is. */
export function accountOrigin(base: string, account: string): string {
  if (!isContractAddress(account)) throw new Error(`Not a contract address: ${account}`);
  const [scheme, host] = splitScheme(base);
  return `${scheme ?? 'https'}:${accountUrl(host, account, '')}`;
}

/** The account picker at the apex. */
export function connectUrl(p: { base: string; dappOrigin: string; returnUrl: string; previous?: string }): string {
  const u = new URL('/connect/', apexOrigin(p.base));
  u.searchParams.set('dapp', p.dappOrigin);
  u.searchParams.set('return', p.returnUrl);
  if (p.previous) u.searchParams.set('previous', p.previous);
  return u.toString();
}

/** The signing window for a `submitOperations` request. It runs only as a
 *  popup (the hand-over needs its opener), so it carries no return URL. */
export function submitOperationsUrl(p: {
  base: string;
  account: string;
  operation: string;
  networkPassphrase: string;
  dappOrigin: string;
  requestId: string;
  memo?: string;
  preconditions?: string;
}): string {
  const u = new URL('/sign/', accountOrigin(p.base, p.account));
  u.searchParams.set('kind', 'ops');
  u.searchParams.set('op', p.operation);
  u.searchParams.set('network', p.networkPassphrase);
  u.searchParams.set('dapp', p.dappOrigin);
  u.searchParams.set('request', p.requestId);
  if (p.memo !== undefined) u.searchParams.set('memo', p.memo);
  if (p.preconditions !== undefined) u.searchParams.set('preconditions', p.preconditions);
  return u.toString();
}

/** The signing window for `signAuthEntry`, asking for SEP-43's result: the
 *  `SCVal` that goes in the entry's credentials (`format=scval`). */
export function signAuthEntryUrl(p: {
  base: string;
  account: string;
  authEntry: string;
  networkPassphrase: string;
  dappOrigin: string;
  returnUrl: string;
}): string {
  const u = new URL('/sign/', accountOrigin(p.base, p.account));
  u.searchParams.set('kind', 'authEntry');
  u.searchParams.set('authEntry', p.authEntry);
  u.searchParams.set('network', p.networkPassphrase);
  u.searchParams.set('format', 'scval');
  u.searchParams.set('dapp', p.dappOrigin);
  u.searchParams.set('return', p.returnUrl);
  return u.toString();
}

/** What the window answered. */
export type WindowResult =
  | { kind: 'address'; address: string }
  | { kind: 'signed'; result: string }
  | { kind: 'request'; requestId: string }
  | { kind: 'switch-account' }
  | { kind: 'error'; error: WalletError };

/** The query string the window answers with for `error`. */
export function errorQuery(error: WalletError): string {
  const q = new URLSearchParams({ nido_sign: 'error', nido_error: error.message, nido_code: String(error.code) });
  for (const e of error.ext ?? []) q.append('nido_ext', e);
  return `?${q.toString()}`;
}

/** The query string the window answers a `submitOperations` request with. */
export function requestQuery(requestId: string): string {
  return `?${new URLSearchParams({ nido_request: requestId }).toString()}`;
}

const SEP43_CODES = new Set<number>(Object.values(ErrorCode));

/** Read the window's answer off its query string, or `null` when it carries
 *  none. A cancel is SEP-43's `-4`; an error without a code (a window older
 *  than this protocol) is `-1`. */
export function parseWindowResult(search: string): WindowResult | null {
  const p = new URLSearchParams(search);
  const address = p.get('nido_address');
  if (address) {
    const upper = address.toUpperCase();
    return isContractAddress(upper)
      ? { kind: 'address', address: upper }
      : { kind: 'error', error: walletError(ErrorCode.INTERNAL, 'wallet-error', 'The wallet returned an address that is not a contract address.') };
  }
  const request = p.get('nido_request');
  if (request !== null) return { kind: 'request', requestId: request };
  const signed = p.get('nido_signed');
  if (signed) return { kind: 'signed', result: signed };
  const state = p.get('nido_sign') ?? p.get('nido_connect');
  if (state === 'cancelled') {
    return { kind: 'error', error: walletError(ErrorCode.USER_REJECTED, 'user-rejected', 'The request was declined in Nido.') };
  }
  if (state === 'switch-account') return { kind: 'switch-account' };
  if (state === 'error') {
    const code = Number(p.get('nido_code'));
    const ext = p.getAll('nido_ext');
    return {
      kind: 'error',
      error: {
        message: p.get('nido_error') ?? 'The wallet reported an error.',
        code: SEP43_CODES.has(code) ? code : ErrorCode.INTERNAL,
        ...(ext.length > 0 ? { ext } : { ext: ['nido:wallet-error'] }),
      },
    };
  }
  return null;
}

/** What the window hands the dApp before the account's signed
 *  authorization can reach the network. */
export interface Handover {
  requestId: string;
  /** The account of the request (C address). */
  account: string;
  networkPassphrase: string;
  /** The signed authorization's nonce, as a decimal string. */
  nonce: string;
  /** The last ledger the signed authorization is valid in. */
  expirationLedger: number;
  /** The transaction about to be sent, when one is: its hash. The first
   *  hand-over, before the signed authorization first leaves the window
   *  (for the final simulation), has none. */
  txHash?: string;
  /** The Soroban RPC the wallet uses, for status reads when the dApp
   *  configured none. */
  rpcUrl: string;
}

export interface HandoverMessage {
  source: typeof WALLET_SOURCE;
  v: typeof PROTOCOL_VERSION;
  type: 'handover';
  handover: Handover;
}

export interface AckMessage {
  source: typeof DAPP_SOURCE;
  v: typeof PROTOCOL_VERSION;
  type: 'ack';
  requestId: string;
  nonce: string;
  txHash: string | null;
}

const INT64 = /^-?\d{1,19}$/;
const TX_HASH = /^[0-9a-f]{64}$/;

/** Whether `url` is an RPC URL the SDK may read from: https, or http on a
 *  loopback host for development. */
export function isRpcUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  try {
    const u = new URL(url);
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname.endsWith('.localhost') || u.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

/** The hand-over in a message the window posted, or `null` when it is not a
 *  well-formed one. */
export function parseHandoverMessage(data: unknown): Handover | null {
  const m = data as Partial<HandoverMessage> | null;
  if (!m || typeof m !== 'object' || m.source !== WALLET_SOURCE || m.v !== PROTOCOL_VERSION || m.type !== 'handover') return null;
  const h = m.handover as Partial<Handover> | undefined;
  if (!h || typeof h !== 'object') return null;
  if (requestIdProblem(h.requestId)) return null;
  if (!isContractAddress(h.account) || typeof h.networkPassphrase !== 'string' || h.networkPassphrase === '') return null;
  if (typeof h.nonce !== 'string' || !INT64.test(h.nonce)) return null;
  const nonce = BigInt(h.nonce);
  if (nonce < -(2n ** 63n) || nonce >= 2n ** 63n) return null;
  if (!Number.isInteger(h.expirationLedger) || (h.expirationLedger as number) <= 0) return null;
  if (h.txHash !== undefined && (typeof h.txHash !== 'string' || !TX_HASH.test(h.txHash))) return null;
  if (!isRpcUrl(h.rpcUrl)) return null;
  return {
    requestId: h.requestId as string,
    account: h.account,
    networkPassphrase: h.networkPassphrase,
    nonce: h.nonce,
    expirationLedger: h.expirationLedger as number,
    ...(h.txHash !== undefined ? { txHash: h.txHash } : {}),
    rpcUrl: h.rpcUrl,
  };
}

export function handoverMessage(handover: Handover): HandoverMessage {
  return { source: WALLET_SOURCE, v: PROTOCOL_VERSION, type: 'handover', handover };
}

export function ackMessage(handover: Handover): AckMessage {
  return {
    source: DAPP_SOURCE,
    v: PROTOCOL_VERSION,
    type: 'ack',
    requestId: handover.requestId,
    nonce: handover.nonce,
    txHash: handover.txHash ?? null,
  };
}

/** Whether `data` is the dApp's ack of exactly `handover`. */
export function isAckFor(data: unknown, handover: Handover): boolean {
  const m = data as Partial<AckMessage> | null;
  return (
    !!m &&
    typeof m === 'object' &&
    m.source === DAPP_SOURCE &&
    m.v === PROTOCOL_VERSION &&
    m.type === 'ack' &&
    m.requestId === handover.requestId &&
    m.nonce === handover.nonce &&
    m.txHash === (handover.txHash ?? null)
  );
}

/** A message event, as much of one as the protocol reads. */
export interface MessageLike {
  origin: string;
  data: unknown;
  source: unknown;
}

/** The window's line to the dApp page that opened it. */
export interface OpenerLink {
  /** The dApp's window, which every message it accepts must come from. */
  opener: unknown;
  post(message: unknown, targetOrigin: string): void;
  /** Listen for messages; returns the unsubscribe. */
  listen(handler: (event: MessageLike) => void): () => void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** The window's {@link OpenerLink} in a browser, or `null` when the page has
 *  no opener (it was not opened as a popup, or the dApp page is gone). */
export function browserOpenerLink(win: Window = window): OpenerLink | null {
  const opener = win.opener as Window | null;
  if (!opener || opener.closed) return null;
  return {
    opener,
    post: (message, targetOrigin) => opener.postMessage(message, targetOrigin),
    listen: (handler) => {
      const fn = (e: MessageEvent) => handler({ origin: e.origin, data: e.data, source: e.source });
      win.addEventListener('message', fn);
      return () => win.removeEventListener('message', fn);
    },
    setTimeout: (fn, ms) => win.setTimeout(fn, ms),
    clearTimeout: (handle) => win.clearTimeout(handle as number),
  };
}

/** The dApp did not confirm a hand-over in time, so nothing was sent. */
export class HandoverUnconfirmed extends Error {
  constructor() {
    super("The app didn't confirm that it saved this request, so Nido sent nothing.");
    this.name = 'HandoverUnconfirmed';
  }
}

/**
 * Hand `handover` to the dApp at `dappOrigin` and wait for its ack: a
 * message from the opener, from that origin, acknowledging exactly this
 * hand-over. Rejects with {@link HandoverUnconfirmed} after `timeoutMs`.
 */
export function confirmHandover(
  handover: Handover,
  link: OpenerLink,
  dappOrigin: string,
  timeoutMs: number = HANDOVER_TIMEOUT_MS,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let timer: unknown;
    const stop = link.listen((event) => {
      if (event.origin !== dappOrigin || event.source !== link.opener || !isAckFor(event.data, handover)) return;
      stop();
      link.clearTimeout(timer);
      resolve();
    });
    timer = link.setTimeout(() => {
      stop();
      reject(new HandoverUnconfirmed());
    }, timeoutMs);
    link.post(handoverMessage(handover), dappOrigin);
  });
}

/** Post the window's answer `search` to the dApp at `dappOrigin`. */
export function postResult(search: string, link: OpenerLink, dappOrigin: string): void {
  link.post({ source: WALLET_SOURCE, search }, dappOrigin);
}
