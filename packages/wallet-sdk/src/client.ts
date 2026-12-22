/**
 * `NidoWallet`: SEP-43 for a Nido account, for a dApp's page.
 *
 * Nido accounts are contract (`C…`) accounts, so of SEP-43's methods:
 *
 * - `getAddress` opens Nido's account picker and returns the C address;
 * - `submitOperations` opens the account's signing window, which reviews
 *   the call, signs the account's authorization with its passkey and submits
 *   the transaction from the account's fee account; the answer is a
 *   `requestId`, kept by this SDK on the dApp's origin;
 * - `getOperationsStatus` never opens a window: it answers from that record
 *   and chain data (`status.ts`);
 * - `signAuthEntry` signs an authorization entry preimage (SEP-45 login uses
 *   it) and returns the `SCVal` for the entry's credentials;
 * - `signTransaction` and `signMessage` answer `-5` without a window: a
 *   contract account is never a transaction's source and has no message
 *   signature (`errors.ts`).
 *
 * Every method resolves with SEP-43's shape: the result, or `{ error }`.
 */

import { Networks, rpc } from '@stellar/stellar-sdk';
import { rpcSettleChain, type SettleChain } from '@nidohq/passkey-sdk/settle';
import {
  ErrorCode,
  contractAccountSourceError,
  signMessageUnsupportedError,
  walletError,
  type WalletError,
} from './errors.js';
import { checkOperationsRequest, isContractAddress, requestIdProblem } from './operations.js';
import {
  WALLET_SOURCE,
  accountOrigin,
  apexOrigin,
  ackMessage,
  connectUrl,
  parseHandoverMessage,
  parseWindowResult,
  signAuthEntryUrl,
  submitOperationsUrl,
  type Handover,
  type MessageLike,
} from './protocol.js';
import { HandoverConflict, OperationsStore, type KeyValueStore, type OperationsRecord } from './store.js';
import { operationsStatus } from './status.js';

/** A method's answer: its result, or SEP-43's `{ error }`. */
export type Answer<T> = (T & { error?: undefined }) | { error: WalletError };

/** The popup window, as much of it as the SDK uses. */
export interface PopupLike {
  readonly closed: boolean;
  close(): void;
  postMessage(message: unknown, targetOrigin: string): void;
}

/** The browser, as much of it as the SDK uses (injected in tests). */
export interface BrowserEnv {
  open(url: string): PopupLike | null;
  listen(handler: (event: MessageLike) => void): () => void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  storage: KeyValueStore;
  /** The dApp page's origin and URL. */
  origin: string;
  href: string;
  randomUUID(): string;
  now(): number;
}

/** {@link BrowserEnv} over the page's `window`. */
export function browserEnv(win: Window = window): BrowserEnv {
  return {
    open: (url) => win.open(url, 'nido-wallet', 'popup,width=460,height=720'),
    listen: (handler) => {
      const fn = (e: MessageEvent) => handler({ origin: e.origin, data: e.data, source: e.source });
      win.addEventListener('message', fn);
      return () => win.removeEventListener('message', fn);
    },
    setTimeout: (fn, ms) => win.setTimeout(fn, ms),
    clearTimeout: (handle) => win.clearTimeout(handle as number),
    setInterval: (fn, ms) => win.setInterval(fn, ms),
    clearInterval: (handle) => win.clearInterval(handle as number),
    storage: lazyStorage(() => win.localStorage),
    origin: win.location.origin,
    href: win.location.href,
    randomUUID: () => win.crypto.randomUUID(),
    now: () => Date.now(),
  };
}

/** `localStorage`, read at each use: where site data is blocked, reading it
 *  throws, and the method that needed it answers `storage-unavailable`. */
function lazyStorage(storage: () => Storage): KeyValueStore {
  return {
    getItem: (key) => storage().getItem(key),
    setItem: (key, value) => storage().setItem(key, value),
    removeItem: (key) => storage().removeItem(key),
    key: (index) => storage().key(index),
    get length() {
      return storage().length;
    },
  };
}

export interface NidoWalletParams {
  /** The Nido deployment's base domain, e.g. `nido.fyi`; a scheme may be
   *  given for local development (`http://nido.localhost:4321`). */
  base: string;
  /** The network the dApp works on. Defaults to testnet. */
  networkPassphrase?: string;
  /** For tests: the browser, and the chain reads for a status. */
  env?: BrowserEnv;
  settleChain?: (rpcUrl: string, networkPassphrase: string) => SettleChain;
}

/** How long a window may take to answer, counted again from each hand-over
 *  it makes. */
export const WINDOW_TIMEOUT_MS = 5 * 60 * 1000;

const ADDRESS_KEY = 'nido:wallet-sdk:address';

type PopupOutcome =
  | { kind: 'result'; search: string }
  | { kind: 'closed' }
  | { kind: 'timeout' }
  | { kind: 'blocked' }
  | { kind: 'busy' };

const NETWORK_NAMES: Record<string, string> = {
  [Networks.PUBLIC]: 'PUBLIC',
  [Networks.TESTNET]: 'TESTNET',
  [Networks.FUTURENET]: 'FUTURENET',
  [Networks.STANDALONE]: 'STANDALONE',
};

export class NidoWallet {
  private readonly base: string;
  private readonly networkPassphrase: string;
  private readonly env: BrowserEnv;
  private readonly store: OperationsStore;
  private readonly settleChain: (rpcUrl: string, networkPassphrase: string) => SettleChain;
  /** Whether a window of this wallet is waiting for its answer. Every
   *  window has the same name, so a second one would take over the first and
   *  its answer would reach both callers: while one waits, another call
   *  that needs a window is refused. */
  private windowOpen = false;

  constructor(params: NidoWalletParams) {
    if (!params?.base) throw new Error('NidoWallet needs the Nido deployment `base` domain, e.g. "nido.fyi".');
    this.base = params.base;
    this.networkPassphrase = params.networkPassphrase ?? Networks.TESTNET;
    this.env = params.env ?? browserEnv();
    this.store = new OperationsStore(this.env.storage, () => this.env.now());
    this.settleChain =
      params.settleChain ??
      ((url, passphrase) => rpcSettleChain(new rpc.Server(url, { allowHttp: url.startsWith('http:') }), passphrase));
  }

  /** The network this dApp works on. */
  async getNetwork(): Promise<Answer<{ network: string; networkPassphrase: string }>> {
    return { network: NETWORK_NAMES[this.networkPassphrase] ?? 'CUSTOM', networkPassphrase: this.networkPassphrase };
  }

  /**
   * The connected account's C address, from Nido's account picker (which
   * highlights the account connected before). With `skipRequestAccess`, the
   * connected account only, with no window.
   */
  async getAddress(params?: { skipRequestAccess?: boolean }): Promise<Answer<{ address: string }>> {
    let cached: string | null;
    try {
      cached = this.connected();
    } catch (e) {
      return { error: storageUnavailable(e) };
    }
    if (params?.skipRequestAccess) return cached ? { address: cached } : { error: notConnected() };
    const outcome = await this.popup(
      connectUrl({ base: this.base, dappOrigin: this.env.origin, returnUrl: this.env.href, ...(cached ? { previous: cached } : {}) }),
      apexOrigin(this.base),
      { closeOnResult: true },
    );
    if (outcome.kind !== 'result') return { error: transportError(outcome.kind) };
    const r = parseWindowResult(outcome.search);
    if (r?.kind === 'address') {
      try {
        this.env.storage.setItem(ADDRESS_KEY, r.address);
      } catch (e) {
        return { error: storageUnavailable(e) };
      }
      return { address: r.address };
    }
    return { error: r?.kind === 'error' ? r.error : unexpectedAnswer() };
  }

  /** Forget the connected account. */
  async disconnect(): Promise<void> {
    this.forgetAddress();
  }

  /** `-5`: a Nido account is a contract, never a transaction's source or an
   *  envelope signer (see `contractAccountSourceError`). */
  async signTransaction(
    _xdr: string,
    _opts?: { networkPassphrase?: string; address?: string; submit?: boolean; submitUrl?: string },
  ): Promise<Answer<{ signedTxXdr: string; signerAddress: string }>> {
    return { error: contractAccountSourceError() };
  }

  /** `-5`: contract accounts have no message signature; sign in with SEP-45
   *  through `signAuthEntry`. */
  async signMessage(
    _message: string,
    _opts?: { networkPassphrase?: string; address?: string },
  ): Promise<Answer<{ signedMessage: string; signerAddress: string }>> {
    return { error: signMessageUnsupportedError() };
  }

  /**
   * Sign an authorization entry preimage (`HashIdPreimage`, base64) as the
   * account. `signedAuthEntry` is the base64 XDR of the `SCVal` that goes in
   * the entry's address credentials as its `signature`.
   */
  async signAuthEntry(
    authEntry: string,
    opts?: { networkPassphrase?: string; address?: string },
  ): Promise<Answer<{ signedAuthEntry: string; signerAddress: string }>> {
    const account = this.accountFor(opts);
    if ('error' in account) return account;
    const outcome = await this.popup(
      signAuthEntryUrl({
        base: this.base,
        account: account.address,
        authEntry,
        networkPassphrase: this.networkPassphrase,
        dappOrigin: this.env.origin,
        returnUrl: this.env.href,
      }),
      accountOrigin(this.base, account.address),
      { closeOnResult: true },
    );
    if (outcome.kind !== 'result') return { error: transportError(outcome.kind) };
    const r = parseWindowResult(outcome.search);
    if (r?.kind === 'signed') return { signedAuthEntry: r.result, signerAddress: account.address };
    if (r?.kind === 'switch-account') {
      this.forgetAddress();
      return { error: switchRequested() };
    }
    return { error: r?.kind === 'error' ? r.error : unexpectedAnswer() };
  }

  /**
   * Have Nido build, sign and submit one transaction with `operations` (one
   * `InvokeHostFunction` calling a contract) as the account. Resolves with
   * the `requestId` once the transaction is sent; its outcome comes from
   * {@link getOperationsStatus}. An error means nothing was or ever will be
   * submitted for the request.
   */
  async submitOperations(
    operations: string[],
    opts?: { networkPassphrase?: string; address?: string; memo?: string; preconditions?: string; requestId?: string },
  ): Promise<Answer<{ requestId: string }>> {
    const account = this.accountFor(opts);
    if ('error' in account) return account;
    const checked = checkOperationsRequest(
      { operations, ...opts },
      { account: account.address, networkPassphrase: this.networkPassphrase, nowSeconds: Math.floor(this.env.now() / 1000) },
    );
    if (!checked.ok) return { error: checked.error };
    const requestId = opts?.requestId ?? this.env.randomUUID();
    let begun: boolean;
    try {
      begun = this.store.begin(requestId);
    } catch (e) {
      return { error: storageUnavailable(e) };
    }
    if (!begun) {
      return {
        error: walletError(
          ErrorCode.INVALID_REQUEST,
          'duplicate-request-id',
          'This requestId has been used already, or a request with it is still waiting for its answer.',
        ),
      };
    }
    let handedOver = false;
    // A hand-over this app could not store: unacknowledged, so the window
    // sends nothing, and the answer names the storage, not the window.
    // (Typed by the cast: `accept` sets it, out of the compiler's sight.)
    let storageFailure = null as { cause: unknown } | null;
    const accept = (h: Handover): boolean => {
      if (h.requestId !== requestId || h.account !== account.address || h.networkPassphrase !== this.networkPassphrase) return false;
      try {
        this.store.saveHandover(h);
      } catch (e) {
        // A conflict is a hand-over of another authorization under this id.
        if (!(e instanceof HandoverConflict)) storageFailure = { cause: e };
        return false;
      }
      handedOver = true;
      return true;
    };
    try {
      const outcome = await this.popup(
        submitOperationsUrl({
          base: this.base,
          account: account.address,
          operation: operations[0]!,
          networkPassphrase: this.networkPassphrase,
          dappOrigin: this.env.origin,
          requestId,
          ...(opts?.memo !== undefined ? { memo: opts.memo } : {}),
          ...(opts?.preconditions !== undefined ? { preconditions: opts.preconditions } : {}),
        }),
        accountOrigin(this.base, account.address),
        // The window stays open to follow the transaction; the user closes it.
        { closeOnResult: false, onHandover: accept },
      );
      // Once the wallet handed the request over, something of it may reach
      // the network: the dApp gets the requestId whatever else happened,
      // and the status says what came of it.
      if (handedOver) return { requestId };
      if (storageFailure) return { error: storageUnavailable(storageFailure.cause) };
      if (outcome.kind !== 'result') return { error: transportError(outcome.kind) };
      const r = parseWindowResult(outcome.search);
      // The window answers with the requestId, and no hand-over, when an
      // earlier window holds an approval of this same request. Without the
      // hand-over (taken above, and the only way this id gets a record)
      // nothing of the request was sent: the window hands a request over
      // before any of it leaves, and that approval expires unused.
      if (r?.kind === 'request' && r.requestId === requestId) return { error: approvalPending() };
      if (r?.kind === 'switch-account') {
        this.forgetAddress();
        return { error: switchRequested() };
      }
      return { error: r?.kind === 'error' ? r.error : unexpectedAnswer() };
    } finally {
      try {
        this.store.end(requestId);
      } catch {
        // The in-flight mark then lapses on its own (`IN_FLIGHT_MAX_AGE_MS`).
      }
    }
  }

  /** The status of the request `requestId` from this dApp, from its record
   *  and chain data, with no window. */
  async getOperationsStatus(
    requestId: string,
  ): Promise<Answer<{ status: 'pending' | 'success' | 'failed'; txHash?: string }>> {
    const invalid = requestIdProblem(requestId);
    if (invalid) return { error: invalid };
    let record: OperationsRecord | null;
    try {
      record = this.store.get(requestId);
    } catch (e) {
      return { error: storageUnavailable(e) };
    }
    if (!record) {
      return { error: walletError(ErrorCode.UNKNOWN_REQUEST, 'unknown-request', 'Nido has no request with this requestId from this app.') };
    }
    // The RPC the wallet named in its hand-over (checked by `isRpcUrl`).
    let chain: SettleChain;
    try {
      chain = this.settleChain(record.rpcUrl, record.networkPassphrase);
    } catch (e) {
      return { error: rpcUnavailable(e) };
    }
    const answer = await operationsStatus(record, chain);
    if (!answer.ok) return { error: answer.error };
    const status = answer.status;
    try {
      if (answer.checkedThrough !== undefined) this.store.noteChecked(requestId, answer.checkedThrough);
      if (status.status !== 'pending') this.store.finish(requestId, status);
    } catch {
      // The status stands; a later call reads the chain again.
    }
    return status.status !== 'pending' && status.txHash ? { status: status.status, txHash: status.txHash } : { status: status.status };
  }

  // --- internals ---

  /** Forget the connected account. Where storage cannot be written it stays
   *  connected, and the dApp's next getAddress replaces it. */
  private forgetAddress(): void {
    try {
      this.env.storage.removeItem(ADDRESS_KEY);
    } catch {
      // As above: nothing else to do.
    }
  }

  private connected(): string | null {
    const v = this.env.storage.getItem(ADDRESS_KEY);
    return isContractAddress(v) ? v : null;
  }

  /** The account of a request: `opts.address`, else the connected one. */
  private accountFor(opts?: { networkPassphrase?: string; address?: string }): { address: string } | { error: WalletError } {
    if (opts?.networkPassphrase !== undefined && opts.networkPassphrase !== this.networkPassphrase) {
      return { error: walletError(ErrorCode.INVALID_REQUEST, 'network-mismatch', 'This request is for a different Stellar network than the wallet.') };
    }
    if (opts?.address !== undefined) {
      if (isContractAddress(opts.address)) return { address: opts.address };
      return { error: walletError(ErrorCode.INVALID_REQUEST, 'address-mismatch', 'The address is not a Nido account (a contract address).') };
    }
    let connected: string | null;
    try {
      connected = this.connected();
    } catch (e) {
      return { error: storageUnavailable(e) };
    }
    return connected ? { address: connected } : { error: notConnected() };
  }

  /**
   * Open `url` and wait for the window at `expectedOrigin` to answer. Only
   * messages from that window and origin count. A hand-over is passed to
   * `onHandover` and acknowledged when it returns true. `busy`, with no
   * window, while another one waits for its answer.
   *
   * A window that does not answer in {@link WINDOW_TIMEOUT_MS} is closed,
   * unless it has made a hand-over: it may then be sending, so it is left to
   * finish on its own, and the timeout, counted from its latest hand-over,
   * only stops the wait.
   */
  private popup(
    url: string,
    expectedOrigin: string,
    opts: { closeOnResult: boolean; onHandover?: (h: Handover) => boolean },
  ): Promise<PopupOutcome> {
    const env = this.env;
    if (this.windowOpen) return Promise.resolve({ kind: 'busy' });
    return new Promise((resolve) => {
      const popup = env.open(url);
      if (!popup) {
        resolve({ kind: 'blocked' });
        return;
      }
      this.windowOpen = true;
      let done = false;
      let handedOver = false;
      const timeOut = () => {
        if (!handedOver) popup.close();
        finish({ kind: 'timeout' });
      };
      let timer = env.setTimeout(timeOut, WINDOW_TIMEOUT_MS);
      const finish = (outcome: PopupOutcome) => {
        if (done) return;
        done = true;
        this.windowOpen = false;
        stop();
        env.clearInterval(watch);
        env.clearTimeout(timer);
        resolve(outcome);
      };
      const stop = env.listen((event) => {
        if (event.origin !== expectedOrigin || event.source !== popup) return;
        const handover = parseHandoverMessage(event.data);
        if (handover) {
          if (opts.onHandover?.(handover)) {
            handedOver = true;
            env.clearTimeout(timer);
            timer = env.setTimeout(timeOut, WINDOW_TIMEOUT_MS);
            popup.postMessage(ackMessage(handover), expectedOrigin);
          }
          return;
        }
        const data = event.data as { source?: unknown; search?: unknown } | null;
        if (!data || data.source !== WALLET_SOURCE || typeof data.search !== 'string') return;
        if (opts.closeOnResult) popup.close();
        finish({ kind: 'result', search: data.search });
      });
      const watch = env.setInterval(() => {
        if (popup.closed) finish({ kind: 'closed' });
      }, 500);
    });
  }
}

function notConnected(): WalletError {
  return walletError(ErrorCode.INVALID_REQUEST, 'not-connected', 'No Nido account is connected. Call getAddress first.');
}

function switchRequested(): WalletError {
  return walletError(
    ErrorCode.USER_REJECTED,
    'account-switch-requested',
    'The user wants to use a different Nido account. Call getAddress to let them pick one, then try again.',
  );
}

function storageUnavailable(e: unknown): WalletError {
  return walletError(
    ErrorCode.INTERNAL,
    'storage-unavailable',
    "Nido could not write to this site's local storage, which may be full or turned off.",
    [e instanceof Error ? e.message : String(e)],
  );
}

function approvalPending(): WalletError {
  return walletError(
    ErrorCode.INVALID_REQUEST,
    'approval-pending',
    'An earlier Nido window already approved a request with this requestId, and it never reached this app, so ' +
      'nothing of it was sent. That approval expires unused within a few minutes: try again then, or with a new requestId.',
  );
}

function rpcUnavailable(e: unknown): WalletError {
  return walletError(ErrorCode.EXTERNAL_SERVICE, 'rpc-unavailable', 'The Stellar RPC server could not be read. Try again in a moment.', [
    e instanceof Error ? e.message : String(e),
  ]);
}

function unexpectedAnswer(): WalletError {
  return walletError(ErrorCode.INTERNAL, 'wallet-error', 'The Nido window gave an answer this app could not read.');
}

function transportError(kind: 'closed' | 'timeout' | 'blocked' | 'busy'): WalletError {
  switch (kind) {
    case 'busy':
      return walletError(
        ErrorCode.INVALID_REQUEST,
        'request-in-progress',
        'A Nido window is already open for this app. Wait for its answer, then try again.',
      );
    case 'blocked':
      return walletError(ErrorCode.INTERNAL, 'popup-blocked', 'The Nido window was blocked. Allow pop-ups for this site and try again.');
    case 'closed':
      return walletError(ErrorCode.USER_REJECTED, 'window-closed', 'The Nido window was closed before it finished.');
    case 'timeout':
      return walletError(ErrorCode.INTERNAL, 'timeout', 'The Nido window did not answer in time.');
  }
}
