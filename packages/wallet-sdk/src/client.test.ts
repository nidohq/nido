import { describe, expect, it } from 'vitest';
import { Address, Asset, Keypair, Networks, Operation, StrKey, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import type { NonceRead, SettleChain } from '@nidohq/passkey-sdk/settle';
import { NidoWallet, WINDOW_TIMEOUT_MS, browserEnv, type BrowserEnv, type PopupLike } from './client.js';
import { DEVELOPER_GUIDE_URL, ErrorCode, errorReason, walletError } from './errors.js';
import { ackMessage, errorQuery, handoverMessage, requestQuery, type Handover, type MessageLike } from './protocol.js';
import { OperationsStore, type KeyValueStore } from './store.js';
import { MemoryStorage } from './testing/memoryStorage.js';

const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 1));
const TARGET = StrKey.encodeContract(Buffer.alloc(32, 2));
const DAPP = 'https://dapp.example';
const WALLET = `https://${ACCOUNT.toLowerCase()}.test.nido.fyi`;
const APEX = 'https://test.nido.fyi';

const OP = Operation.invokeHostFunction({
  func: xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(TARGET).toScAddress(),
      functionName: 'update',
      args: [nativeToScVal('hi', { type: 'string' })],
    }),
  ),
  auth: [],
}).toXdr('base64');

class FakePopup implements PopupLike {
  closed = false;
  readonly received: { message: unknown; origin: string }[] = [];
  close() {
    this.closed = true;
  }
  postMessage(message: unknown, origin: string) {
    this.received.push({ message, origin });
  }
}

/** Storage whose writes throw while `failWrites` is set, as a full quota does. */
class FlakyStorage extends MemoryStorage {
  failWrites = false;
  override setItem(key: string, value: string) {
    if (this.failWrites) throw new Error('QuotaExceededError');
    super.setItem(key, value);
  }
}

/** Storage where site data is blocked: every access throws. */
class BlockedStorage implements KeyValueStore {
  get length(): number {
    throw new Error('SecurityError');
  }
  getItem(): string | null {
    throw new Error('SecurityError');
  }
  setItem(): void {
    throw new Error('SecurityError');
  }
  removeItem(): void {
    throw new Error('SecurityError');
  }
  key(): string | null {
    throw new Error('SecurityError');
  }
}

function fakeEnv(opts: { block?: boolean; storage?: KeyValueStore } = {}) {
  const opened: string[] = [];
  const popups: FakePopup[] = [];
  let handler: ((e: MessageLike) => void) | null = null;
  const intervals: (() => void)[] = [];
  // Timeouts on a clock the test moves (`advance`).
  const timers = new Map<number, { fn: () => void; at: number }>();
  let clock = 0;
  let timerId = 0;
  let uuid = 0;
  const env: BrowserEnv = {
    open(url) {
      opened.push(url);
      if (opts.block) return null;
      const p = new FakePopup();
      popups.push(p);
      return p;
    },
    listen(h) {
      handler = h;
      return () => (handler = null);
    },
    setTimeout: (fn, ms) => (timers.set(++timerId, { fn, at: clock + ms }), timerId),
    clearTimeout: (id) => void timers.delete(id as number),
    setInterval: (fn) => intervals.push(fn),
    clearInterval: () => {},
    storage: opts.storage ?? new MemoryStorage(),
    origin: DAPP,
    href: `${DAPP}/app`,
    randomUUID: () => `uuid-${++uuid}`,
    now: () => 1_800_000_000_000,
  };
  const popup = () => popups[popups.length - 1]!;
  return {
    env,
    opened,
    popup,
    /** A message from the newest popup, from `origin`. */
    send: (data: unknown, origin = WALLET) => handler?.({ origin, source: popup(), data }),
    result: (search: string, origin = WALLET) => handler?.({ origin, source: popup(), data: { source: 'nido-wallet', search } }),
    closeWindow: () => {
      popup().closed = true;
      intervals.forEach((fn) => fn());
    },
    /** Run every pending timeout now. */
    timeOut: () => {
      const due = [...timers.values()];
      timers.clear();
      due.forEach((t) => t.fn());
    },
    /** Move the clock on by `ms`, running the timeouts that fall due. */
    advance: (ms: number) => {
      clock += ms;
      for (const [id, t] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (t.at <= clock && timers.delete(id)) t.fn();
      }
    },
    listening: () => handler !== null,
  };
}

/** Let pending promise callbacks run. */
const flush = () => new Promise((r) => setTimeout(r, 0));

function wallet(env: BrowserEnv, chain?: Partial<SettleChain>, seen: string[] = []) {
  const w = new NidoWallet({
    base: 'test.nido.fyi',
    networkPassphrase: Networks.TESTNET,
    env,
    settleChain: (url) => {
      seen.push(url);
      return {
        transactionStatus: async () => 'NOT_FOUND',
        minTemporaryTtl: async () => 17_280,
        readNonce: async (): Promise<NonceRead> => ({ ledger: 990, present: false }),
        carryingLedger: async () => null,
        findTransaction: async () => null,
        ...chain,
      };
    },
  });
  env.storage.setItem('nido:wallet-sdk:address', ACCOUNT);
  return w;
}

const handover = (over: Partial<Handover> = {}): Handover => ({
  requestId: 'uuid-1',
  account: ACCOUNT,
  networkPassphrase: Networks.TESTNET,
  nonce: '42',
  expirationLedger: 1_000,
  rpcUrl: 'https://soroban-testnet.stellar.org',
  ...over,
});

describe('NidoWallet: methods a contract account answers without a window', () => {
  it('signTransaction is -5 with the developer guide', async () => {
    const t = fakeEnv();
    const r = await wallet(t.env).signTransaction('AAAA');
    expect(r.error?.code).toBe(ErrorCode.UNSUPPORTED);
    expect(errorReason(r.error!)).toBe('contract-account-source');
    expect(r.error?.message).toContain(DEVELOPER_GUIDE_URL);
    expect(r.error?.ext).toContain(DEVELOPER_GUIDE_URL);
    expect(t.opened).toEqual([]);
  });

  it('signMessage is -5, not supported for contract accounts, pointing to SEP-45', async () => {
    const t = fakeEnv();
    const r = await wallet(t.env).signMessage('hello');
    expect(r.error?.code).toBe(ErrorCode.UNSUPPORTED);
    expect(errorReason(r.error!)).toBe('sign-message-unsupported');
    expect(r.error?.message).toMatch(/not supported for contract accounts/i);
    expect(r.error?.message).toContain('signAuthEntry');
    expect(t.opened).toEqual([]);
  });

  it('getNetwork names the network', async () => {
    expect(await wallet(fakeEnv().env).getNetwork()).toEqual({ network: 'TESTNET', networkPassphrase: Networks.TESTNET });
  });
});

describe('NidoWallet with site storage blocked', () => {
  it('constructs over a window whose localStorage throws', async () => {
    const win = {
      location: { origin: DAPP, href: `${DAPP}/app` },
      get localStorage(): Storage {
        throw new Error('SecurityError');
      },
    } as unknown as Window;
    const w = new NidoWallet({ base: 'test.nido.fyi', env: browserEnv(win) });
    const r = await w.getAddress({ skipRequestAccess: true });
    expect(r.error?.code).toBe(ErrorCode.INTERNAL);
    expect(errorReason(r.error!)).toBe('storage-unavailable');
  });

  it('answers every SEP-43 method that needs storage with -1 storage-unavailable, opening no window', async () => {
    const t = fakeEnv({ storage: new BlockedStorage() });
    const w = new NidoWallet({ base: 'test.nido.fyi', networkPassphrase: Networks.TESTNET, env: t.env });
    const answers = [
      await w.getAddress(),
      await w.getAddress({ skipRequestAccess: true }),
      await w.signAuthEntry('PREIMAGE'),
      await w.submitOperations([OP]),
      await w.getOperationsStatus('r'),
    ];
    for (const a of answers) {
      expect(a.error?.code).toBe(ErrorCode.INTERNAL);
      expect(errorReason(a.error!)).toBe('storage-unavailable');
    }
    expect(t.opened).toHaveLength(0);
    await expect(w.disconnect()).resolves.toBeUndefined();
    // Methods that need no storage answer as ever.
    expect(errorReason((await w.signTransaction('AAAA')).error!)).toBe('contract-account-source');
    expect((await w.getNetwork()).network).toBe('TESTNET');
  });
});

describe('NidoWallet.getAddress', () => {
  it('opens the account picker at the apex and keeps the picked account', async () => {
    const t = fakeEnv();
    const w = wallet(t.env);
    t.env.storage.removeItem('nido:wallet-sdk:address');
    expect((await w.getAddress({ skipRequestAccess: true })).error?.code).toBe(ErrorCode.INVALID_REQUEST);
    const p = w.getAddress();
    expect(new URL(t.opened[0]!).origin).toBe(APEX);
    t.result(`?nido_address=${ACCOUNT.toLowerCase()}`, WALLET); // ignored: not the apex
    expect(t.listening()).toBe(true);
    t.result(`?nido_address=${ACCOUNT.toLowerCase()}`, APEX);
    expect(await p).toEqual({ address: ACCOUNT });
    expect(t.popup().closed).toBe(true);
    expect(await w.getAddress({ skipRequestAccess: true })).toEqual({ address: ACCOUNT });
  });

  it('does not return a source account', async () => {
    const t = fakeEnv();
    const p = wallet(t.env).getAddress();
    t.result(`?nido_address=${ACCOUNT}`, APEX);
    expect(Object.keys(await p)).toEqual(['address']);
  });

  it("answers -1, not a rejection, when the picked account can't be stored", async () => {
    const storage = new FlakyStorage();
    const t = fakeEnv({ storage });
    const w = wallet(t.env);
    storage.failWrites = true;
    const p = w.getAddress();
    t.result(`?nido_address=${ACCOUNT}`, APEX);
    const r = await p;
    expect(r.error?.code).toBe(ErrorCode.INTERNAL);
    expect(errorReason(r.error!)).toBe('storage-unavailable');
  });

  it('reports a blocked, closed or silent window', async () => {
    expect(errorReason((await wallet(fakeEnv({ block: true }).env).getAddress()).error!)).toBe('popup-blocked');
    const closed = fakeEnv();
    const p1 = wallet(closed.env).getAddress();
    closed.closeWindow();
    expect((await p1).error?.code).toBe(ErrorCode.USER_REJECTED);
    const silent = fakeEnv();
    const p2 = wallet(silent.env).getAddress();
    silent.timeOut();
    expect(errorReason((await p2).error!)).toBe('timeout');
  });
});

describe('NidoWallet.signAuthEntry', () => {
  it("asks the account's window for the credentials SCVal and returns it", async () => {
    const t = fakeEnv();
    const p = wallet(t.env).signAuthEntry('PREIMAGE');
    const url = new URL(t.opened[0]!);
    expect(url.origin).toBe(WALLET);
    expect(url.searchParams.get('format')).toBe('scval');
    t.result('?nido_signed=SCVAL', 'https://evil.example');
    t.result('?nido_signed=SCVAL&kind=authEntry');
    expect(await p).toEqual({ signedAuthEntry: 'SCVAL', signerAddress: ACCOUNT });
  });

  it('passes the window error through, and a switch-account request forgets the account', async () => {
    const t = fakeEnv();
    const w = wallet(t.env);
    const p1 = w.signAuthEntry('PREIMAGE');
    t.result('?nido_sign=cancelled');
    expect((await p1).error?.code).toBe(ErrorCode.USER_REJECTED);
    const p2 = w.signAuthEntry('PREIMAGE');
    t.result('?nido_sign=switch-account');
    expect(errorReason((await p2).error!)).toBe('account-switch-requested');
    expect((await w.getAddress({ skipRequestAccess: true })).error).toBeDefined();
  });
});

describe('NidoWallet: one window at a time', () => {
  it('answers a second window call made while one is open with -3 at once', async () => {
    const t = fakeEnv();
    const w = wallet(t.env);
    const both = Promise.all([w.signAuthEntry('ENTRY1'), w.signAuthEntry('ENTRY2')]);
    expect(t.opened).toHaveLength(1);
    expect(new URL(t.opened[0]!).search).toContain('ENTRY1');
    t.result('?nido_signed=SIG1&kind=authEntry');
    const [first, second] = await both;
    expect(first).toEqual({ signedAuthEntry: 'SIG1', signerAddress: ACCOUNT });
    expect(second.error?.code).toBe(ErrorCode.INVALID_REQUEST);
    expect(errorReason(second.error!)).toBe('request-in-progress');
    // Once the first window answered, the next call opens one again.
    const again = w.signAuthEntry('ENTRY2');
    expect(t.opened).toHaveLength(2);
    t.result('?nido_signed=SIG2&kind=authEntry');
    expect(await again).toEqual({ signedAuthEntry: 'SIG2', signerAddress: ACCOUNT });
  });

  it("refuses submitOperations without taking its requestId, and leaves windowless methods alone", async () => {
    const t = fakeEnv();
    const w = wallet(t.env);
    const picker = w.getAddress();
    const refused = await w.submitOperations([OP], { requestId: 'r' });
    expect(errorReason(refused.error!)).toBe('request-in-progress');
    expect(errorReason((await w.signTransaction('AAAA')).error!)).toBe('contract-account-source');
    expect((await w.getNetwork()).network).toBe('TESTNET');
    expect(t.opened).toHaveLength(1);
    t.closeWindow();
    expect((await picker).error?.code).toBe(ErrorCode.USER_REJECTED);
    // A closed window frees the slot, and the id was never taken.
    const p = w.submitOperations([OP], { requestId: 'r' });
    expect(t.opened).toHaveLength(2);
    t.send(handoverMessage(handover({ requestId: 'r' })));
    t.result(requestQuery('r'));
    expect(await p).toEqual({ requestId: 'r' });
  });

  it('a blocked window frees the slot at once', async () => {
    const t = fakeEnv({ block: true });
    const w = wallet(t.env);
    expect(errorReason((await w.signAuthEntry('E')).error!)).toBe('popup-blocked');
    expect(errorReason((await w.signAuthEntry('E')).error!)).toBe('popup-blocked');
    expect(t.opened).toHaveLength(2);
  });
});

describe('NidoWallet.submitOperations', () => {
  it("answers -1, opening no window, when the request can't be recorded", async () => {
    const storage = new FlakyStorage();
    const t = fakeEnv({ storage });
    const w = wallet(t.env);
    storage.failWrites = true;
    const r = await w.submitOperations([OP], { requestId: 'r' });
    expect(r.error?.code).toBe(ErrorCode.INTERNAL);
    expect(errorReason(r.error!)).toBe('storage-unavailable');
    expect(t.opened).toHaveLength(0);
  });

  it('refuses a request it can check itself, without a window', async () => {
    const t = fakeEnv();
    const w = wallet(t.env);
    const payment = Operation.payment({
      destination: Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4)).publicKey(),
      asset: Asset.native(),
      amount: '1',
    }).toXdr('base64');
    expect(errorReason((await w.submitOperations([payment])).error!)).toBe('classic-operation');
    expect(errorReason((await w.submitOperations([])).error!)).toBe('no-operations');
    expect(errorReason((await w.submitOperations([OP], { requestId: '' })).error!)).toBe('invalid-request-id');
    expect(t.opened).toEqual([]);
  });

  it('stores and acknowledges the hand-over, then resolves with the requestId', async () => {
    const t = fakeEnv();
    const w = wallet(t.env);
    const p = w.submitOperations([OP], { requestId: 'order-17' });
    const url = new URL(t.opened[0]!);
    expect(url.origin).toBe(WALLET);
    expect(url.searchParams.get('kind')).toBe('ops');
    expect(url.searchParams.get('request')).toBe('order-17');
    const h = handover({ requestId: 'order-17' });
    t.send(handoverMessage(h));
    expect(t.popup().received).toEqual([{ message: ackMessage(h), origin: WALLET }]);
    const sent = handover({ requestId: 'order-17', txHash: 'f'.repeat(64) });
    t.send(handoverMessage(sent));
    expect(t.popup().received[1]).toEqual({ message: ackMessage(sent), origin: WALLET });
    t.result(requestQuery('order-17'));
    expect(await p).toEqual({ requestId: 'order-17' });
    // The SDK leaves the window open: it follows the transaction.
    expect(t.popup().closed).toBe(false);
  });

  it('never acknowledges a hand-over from another origin or for another request', async () => {
    const t = fakeEnv();
    const p = wallet(t.env).submitOperations([OP]);
    t.send(handoverMessage(handover()), 'https://evil.example');
    t.send(handoverMessage(handover({ requestId: 'other' })));
    t.send(handoverMessage(handover({ account: TARGET })));
    expect(t.popup().received).toEqual([]);
    t.closeWindow();
    expect((await p).error?.code).toBe(ErrorCode.USER_REJECTED);
  });

  it('refuses to acknowledge a hand-over for a different authorization under the same id', async () => {
    const t = fakeEnv();
    const p = wallet(t.env).submitOperations([OP]);
    t.send(handoverMessage(handover()));
    t.send(handoverMessage(handover({ nonce: '43', txHash: 'f'.repeat(64) })));
    expect(t.popup().received).toHaveLength(1);
    t.closeWindow();
    expect(await p).toEqual({ requestId: 'uuid-1' });
  });

  it('answers the requestId, never an error, once a hand-over was stored', async () => {
    for (const end of ['close', 'timeout', 'error'] as const) {
      const t = fakeEnv();
      const p = wallet(t.env).submitOperations([OP]);
      t.send(handoverMessage(handover()));
      if (end === 'close') t.closeWindow();
      if (end === 'timeout') t.timeOut();
      if (end === 'error') t.result(errorQuery(walletError(ErrorCode.INTERNAL, 'wallet-error', 'boom')));
      expect(await p).toEqual({ requestId: 'uuid-1' });
    }
  });

  it('closes a window that does not answer in time before any hand-over (-1 timeout)', async () => {
    const t = fakeEnv();
    const w = wallet(t.env);
    const p = w.submitOperations([OP], { requestId: 'r' });
    t.advance(WINDOW_TIMEOUT_MS);
    const r = await p;
    expect(r.error?.code).toBe(ErrorCode.INTERNAL);
    expect(errorReason(r.error!)).toBe('timeout');
    expect(t.popup().closed).toBe(true);
  });

  it('never closes a window after its hand-over, and stops waiting a timeout after the latest one', async () => {
    const t = fakeEnv();
    const w = wallet(t.env);
    let answer: unknown = null;
    const p = w.submitOperations([OP]).then((r) => (answer = r));
    // The user approves just before the window's first timeout would end.
    t.advance(WINDOW_TIMEOUT_MS - 10_000);
    t.send(handoverMessage(handover()));
    t.advance(20_000);
    await flush();
    expect(answer).toBeNull();
    expect(t.popup().closed).toBe(false);
    // The hand-over before the send counts the timeout again.
    t.send(handoverMessage(handover({ txHash: 'f'.repeat(64) })));
    t.advance(WINDOW_TIMEOUT_MS - 1);
    await flush();
    expect(answer).toBeNull();
    t.advance(1);
    expect(await p).toEqual({ requestId: 'uuid-1' });
    expect(t.popup().closed).toBe(false);
    expect(t.popup().received).toHaveLength(2);
  });

  it("answers -1 storage-unavailable, not the window's refusal, when the hand-over can't be stored", async () => {
    const storage = new FlakyStorage();
    const t = fakeEnv({ storage });
    const w = wallet(t.env);
    const p = w.submitOperations([OP], { requestId: 'r' });
    storage.failWrites = true;
    t.send(handoverMessage(handover({ requestId: 'r' })));
    // Not acknowledged, so the window sends nothing and gives up.
    expect(t.popup().received).toHaveLength(0);
    t.result(errorQuery(walletError(ErrorCode.INTERNAL, 'dapp-unreachable', 'no acknowledgement')));
    const r = await p;
    expect(r.error?.code).toBe(ErrorCode.INTERNAL);
    expect(errorReason(r.error!)).toBe('storage-unavailable');
    storage.failWrites = false;
    expect((await w.getOperationsStatus('r')).error?.code).toBe(ErrorCode.UNKNOWN_REQUEST);
  });

  it('passes the refusal through after a hand-over that conflicts with the stored one', async () => {
    const t = fakeEnv();
    const w = wallet(t.env);
    const p = w.submitOperations([OP], { requestId: 'r' });
    // Another authorization is already stored under this id.
    new OperationsStore(t.env.storage, () => 0).saveHandover(handover({ requestId: 'r', nonce: '7' }));
    t.send(handoverMessage(handover({ requestId: 'r' })));
    expect(t.popup().received).toHaveLength(0);
    t.result(errorQuery(walletError(ErrorCode.INTERNAL, 'dapp-unreachable', 'no acknowledgement')));
    expect(errorReason((await p).error!)).toBe('dapp-unreachable');
  });

  it("passes the window's refusal through when nothing was handed over, and frees the id", async () => {
    const t = fakeEnv();
    const w = wallet(t.env);
    const p = w.submitOperations([OP], { requestId: 'r' });
    t.result(errorQuery(walletError(ErrorCode.UNSUPPORTED, 'fee-limit', 'too much')));
    const r = await p;
    expect(r.error?.code).toBe(ErrorCode.UNSUPPORTED);
    expect(errorReason(r.error!)).toBe('fee-limit');
    const again = w.submitOperations([OP], { requestId: 'r' });
    expect(t.opened).toHaveLength(2);
    t.closeWindow();
    expect((await again).error?.code).toBe(ErrorCode.USER_REJECTED);
  });

  it('refuses a requestId that is in flight or already used (-3)', async () => {
    const t = fakeEnv();
    const w = wallet(t.env);
    const first = w.submitOperations([OP], { requestId: 'r' });
    expect(errorReason((await w.submitOperations([OP], { requestId: 'r' })).error!)).toBe('duplicate-request-id');
    t.send(handoverMessage(handover({ requestId: 'r' })));
    t.result(requestQuery('r'));
    await first;
    expect(errorReason((await w.submitOperations([OP], { requestId: 'r' })).error!)).toBe('duplicate-request-id');
    expect(t.opened).toHaveLength(1);
  });

  it('answers a switch-account request with -4 and forgets the account', async () => {
    const t = fakeEnv();
    const w = wallet(t.env);
    const p = w.submitOperations([OP]);
    t.result('?nido_sign=switch-account');
    expect(errorReason((await p).error!)).toBe('account-switch-requested');
    expect((await w.getAddress({ skipRequestAccess: true })).error).toBeDefined();
  });

  it("refuses the window's requestId without the request's hand-over (-3), and frees the id", async () => {
    const t = fakeEnv();
    const w = wallet(t.env);
    const p = w.submitOperations([OP]);
    t.result(requestQuery('uuid-1'));
    const r = await p;
    expect(r.error?.code).toBe(ErrorCode.INVALID_REQUEST);
    expect(errorReason(r.error!)).toBe('approval-pending');
    expect((await w.getOperationsStatus('uuid-1')).error?.code).toBe(ErrorCode.UNKNOWN_REQUEST);
    // Nothing is recorded for the id, so it can be used again.
    const again = w.submitOperations([OP], { requestId: 'uuid-1' });
    t.send(handoverMessage(handover()));
    t.result(requestQuery('uuid-1'));
    expect(await again).toEqual({ requestId: 'uuid-1' });
  });

  it('a window closed before the hand-over reached the app: the retry is refused until that approval is gone', async () => {
    const t = fakeEnv();
    const w = wallet(t.env);
    // The user approves, and the window closes before its hand-over reaches
    // this app (the dApp page was reloading): no record, an error, the id freed.
    const first = w.submitOperations([OP], { requestId: 'r' });
    t.closeWindow();
    expect((await first).error?.code).toBe(ErrorCode.USER_REJECTED);
    // The dApp asks again with the same id; the new window finds the earlier
    // approval of this request and answers the id without a hand-over.
    const retry = w.submitOperations([OP], { requestId: 'r' });
    t.result(requestQuery('r'));
    expect(errorReason((await retry).error!)).toBe('approval-pending');
    expect((await w.getOperationsStatus('r')).error?.code).toBe(ErrorCode.UNKNOWN_REQUEST);
    // Once that approval expired unused, the window takes the request.
    const later = w.submitOperations([OP], { requestId: 'r' });
    t.send(handoverMessage(handover({ requestId: 'r' })));
    t.result(requestQuery('r'));
    expect(await later).toEqual({ requestId: 'r' });
    expect(await w.getOperationsStatus('r')).toEqual({ status: 'pending' });
  });
});

describe('NidoWallet.getOperationsStatus', () => {
  async function submitted(chain?: Partial<SettleChain>, seen?: string[]) {
    const t = fakeEnv();
    const w = wallet(t.env, chain, seen);
    const p = w.submitOperations([OP]);
    t.send(handoverMessage(handover({ txHash: 'f'.repeat(64) })));
    t.result(requestQuery('uuid-1'));
    await p;
    return w;
  }

  it('answers -3 for a malformed id and -6 for one this dApp does not hold', async () => {
    const w = wallet(fakeEnv().env);
    expect((await w.getOperationsStatus('')).error?.code).toBe(ErrorCode.INVALID_REQUEST);
    const r = await w.getOperationsStatus('nope');
    expect(r.error?.code).toBe(ErrorCode.UNKNOWN_REQUEST);
    expect(errorReason(r.error!)).toBe('unknown-request');
  });

  it('goes pending → success and keeps success without reading again', async () => {
    let status = 'NOT_FOUND';
    let reads = 0;
    const w = await submitted({
      transactionStatus: async () => status,
      readNonce: async () => (reads++, { ledger: 990, present: false }),
    });
    expect(await w.getOperationsStatus('uuid-1')).toEqual({ status: 'pending' });
    status = 'SUCCESS';
    expect(await w.getOperationsStatus('uuid-1')).toEqual({ status: 'success', txHash: 'f'.repeat(64) });
    status = 'FAILED';
    expect(await w.getOperationsStatus('uuid-1')).toEqual({ status: 'success', txHash: 'f'.repeat(64) });
    expect(reads).toBe(1);
  });

  it('goes pending → failed only after the authorization expired unused, using the earlier read', async () => {
    let read: NonceRead = { ledger: 995, present: false };
    const w = await submitted({ transactionStatus: async () => 'FAILED', readNonce: async () => read });
    expect(await w.getOperationsStatus('uuid-1')).toEqual({ status: 'pending' });
    // Too late to tell on its own, but the poll at 995 narrows the window.
    read = { ledger: 1_000 + 17_280 - 10, present: false };
    expect(await w.getOperationsStatus('uuid-1')).toEqual({ status: 'failed', txHash: 'f'.repeat(64) });
  });

  it("returns the status it read even when it can't be stored", async () => {
    const storage = new FlakyStorage();
    const t = fakeEnv({ storage });
    let status = 'NOT_FOUND';
    const w = wallet(t.env, { transactionStatus: async () => status });
    const p = w.submitOperations([OP]);
    t.send(handoverMessage(handover({ txHash: 'f'.repeat(64) })));
    t.result(requestQuery('uuid-1'));
    await p;
    storage.failWrites = true;
    expect(await w.getOperationsStatus('uuid-1')).toEqual({ status: 'pending' });
    status = 'SUCCESS';
    expect(await w.getOperationsStatus('uuid-1')).toEqual({ status: 'success', txHash: 'f'.repeat(64) });
  });

  it('answers while a window is open', async () => {
    const t = fakeEnv();
    const w = wallet(t.env, { transactionStatus: async () => 'SUCCESS' });
    const p = w.submitOperations([OP]);
    t.send(handoverMessage(handover({ txHash: 'f'.repeat(64) })));
    t.result(requestQuery('uuid-1'));
    await p;
    const picker = w.getAddress();
    expect(await w.getOperationsStatus('uuid-1')).toEqual({ status: 'success', txHash: 'f'.repeat(64) });
    t.closeWindow();
    await picker;
  });

  it('reads the RPC the wallet named in its hand-over', async () => {
    const seen: string[] = [];
    const w = await submitted({}, seen);
    await w.getOperationsStatus('uuid-1');
    expect(seen).toEqual(['https://soroban-testnet.stellar.org']);
  });

  it('answers -2, not a rejection, when the RPC cannot be set up', async () => {
    const t = fakeEnv();
    const w = new NidoWallet({
      base: 'test.nido.fyi',
      networkPassphrase: Networks.TESTNET,
      env: t.env,
      settleChain: () => {
        throw new Error('bad url');
      },
    });
    t.env.storage.setItem('nido:wallet-sdk:address', ACCOUNT);
    const p = w.submitOperations([OP]);
    t.send(handoverMessage(handover()));
    t.result(requestQuery('uuid-1'));
    await p;
    const r = await w.getOperationsStatus('uuid-1');
    expect(r.error?.code).toBe(ErrorCode.EXTERNAL_SERVICE);
    expect(errorReason(r.error!)).toBe('rpc-unavailable');
  });
});
