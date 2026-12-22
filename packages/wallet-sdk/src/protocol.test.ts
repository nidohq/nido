import { describe, expect, it } from 'vitest';
import { Networks, StrKey } from '@stellar/stellar-sdk';
import {
  HandoverUnconfirmed,
  accountOrigin,
  ackMessage,
  apexOrigin,
  confirmHandover,
  connectUrl,
  errorQuery,
  handoverMessage,
  isAckFor,
  isRpcUrl,
  parseHandoverMessage,
  parseWindowResult,
  requestQuery,
  signAuthEntryUrl,
  submitOperationsUrl,
  type Handover,
  type MessageLike,
  type OpenerLink,
} from './protocol.js';
import { ErrorCode, contractAccountSourceError, errorReason } from './errors.js';

const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 1));
const DAPP = 'https://dapp.example';
const handover = (over: Partial<Handover> = {}): Handover => ({
  requestId: 'r1',
  account: ACCOUNT,
  networkPassphrase: Networks.TESTNET,
  nonce: '-9223372036854775808',
  expirationLedger: 1_000,
  rpcUrl: 'https://soroban-testnet.stellar.org',
  ...over,
});

describe('URLs', () => {
  it('puts the account one label below the apex, https unless the base says otherwise', () => {
    expect(apexOrigin('nido.fyi')).toBe('https://nido.fyi');
    expect(apexOrigin('http://nido.localhost:4321')).toBe('http://nido.localhost:4321');
    expect(accountOrigin('test.nido.fyi', ACCOUNT)).toBe(`https://${ACCOUNT.toLowerCase()}.test.nido.fyi`);
    expect(accountOrigin('http://nido.localhost:4321', ACCOUNT)).toBe(`http://${ACCOUNT.toLowerCase()}.nido.localhost:4321`);
    expect(() => accountOrigin('nido.fyi', 'GABC')).toThrow();
  });

  it('builds the connect, operations and auth-entry windows', () => {
    expect(new URL(connectUrl({ base: 'nido.fyi', dappOrigin: DAPP, returnUrl: `${DAPP}/x`, previous: ACCOUNT })).searchParams.get('previous')).toBe(ACCOUNT);
    const ops = new URL(
      submitOperationsUrl({
        base: 'nido.fyi',
        account: ACCOUNT,
        operation: 'AAAA+/==',
        networkPassphrase: Networks.TESTNET,
        dappOrigin: DAPP,
        requestId: 'r1',
        preconditions: 'BBBB',
      }),
    );
    expect(ops.pathname).toBe('/sign/');
    expect(Object.fromEntries(ops.searchParams)).toEqual({
      kind: 'ops',
      op: 'AAAA+/==',
      network: Networks.TESTNET,
      dapp: DAPP,
      request: 'r1',
      preconditions: 'BBBB',
    });
    const auth = new URL(
      signAuthEntryUrl({ base: 'nido.fyi', account: ACCOUNT, authEntry: 'CCCC', networkPassphrase: Networks.TESTNET, dappOrigin: DAPP, returnUrl: DAPP }),
    );
    expect(auth.searchParams.get('kind')).toBe('authEntry');
    expect(auth.searchParams.get('format')).toBe('scval');
  });
});

describe('parseWindowResult', () => {
  it('reads an address, a signature and a requestId', () => {
    expect(parseWindowResult(`?nido_address=${ACCOUNT.toLowerCase()}`)).toEqual({ kind: 'address', address: ACCOUNT });
    expect(parseWindowResult('?nido_signed=AAAA&kind=authEntry')).toEqual({ kind: 'signed', result: 'AAAA' });
    expect(parseWindowResult(requestQuery('order 17'))).toEqual({ kind: 'request', requestId: 'order 17' });
  });

  it('reads a cancel as -4 and a switch-account request', () => {
    const r = parseWindowResult('?nido_sign=cancelled');
    expect(r?.kind === 'error' && r.error.code).toBe(ErrorCode.USER_REJECTED);
    expect(parseWindowResult('?nido_sign=switch-account')).toEqual({ kind: 'switch-account' });
  });

  it('round-trips an error with its code and reasons', () => {
    const e = contractAccountSourceError();
    const r = parseWindowResult(errorQuery(e));
    expect(r).toEqual({ kind: 'error', error: e });
  });

  it('turns an unknown or missing code into -1', () => {
    const r = parseWindowResult('?nido_sign=error&nido_error=boom&nido_code=7');
    expect(r?.kind === 'error' && r.error.code).toBe(ErrorCode.INTERNAL);
    expect(r?.kind === 'error' && errorReason(r.error)).toBe('wallet-error');
  });

  it('refuses an address that is not a contract and ignores an empty answer', () => {
    expect(parseWindowResult('?nido_address=GABC')?.kind).toBe('error');
    expect(parseWindowResult('?foo=bar')).toBeNull();
  });
});

describe('hand-over messages', () => {
  it('parses a well-formed hand-over, with or without a hash', () => {
    expect(parseHandoverMessage(handoverMessage(handover()))).toEqual(handover());
    const withHash = handover({ txHash: 'f'.repeat(64) });
    expect(parseHandoverMessage(handoverMessage(withHash))).toEqual(withHash);
  });

  it.each([
    ['another source', { ...handoverMessage(handover()), source: 'x' }],
    ['another version', { ...handoverMessage(handover()), v: 2 }],
    ['a bad requestId', handoverMessage(handover({ requestId: '' }))],
    ['a G account', handoverMessage(handover({ account: 'G'.padEnd(56, 'A') }))],
    ['a nonce out of range', handoverMessage(handover({ nonce: '9223372036854775808' }))],
    ['a non-numeric nonce', handoverMessage(handover({ nonce: '1e3' }))],
    ['a zero expiration', handoverMessage(handover({ expirationLedger: 0 }))],
    ['an upper-case hash', handoverMessage(handover({ txHash: 'F'.repeat(64) }))],
    ['a plain-http RPC', handoverMessage(handover({ rpcUrl: 'http://rpc.example' }))],
  ])('refuses one with %s', (_, message) => {
    expect(parseHandoverMessage(message)).toBeNull();
  });

  it('allows loopback http RPCs for development only', () => {
    expect(isRpcUrl('http://localhost:8000/rpc')).toBe(true);
    expect(isRpcUrl('http://127.0.0.1:8000')).toBe(true);
    expect(isRpcUrl('http://rpc.example')).toBe(false);
    expect(isRpcUrl('javascript:alert(1)')).toBe(false);
  });

  it('matches an ack to exactly one hand-over', () => {
    const h = handover({ txHash: 'f'.repeat(64) });
    expect(isAckFor(ackMessage(h), h)).toBe(true);
    expect(isAckFor(ackMessage(handover()), h)).toBe(false);
    expect(isAckFor(ackMessage(h), handover())).toBe(false);
    expect(isAckFor({ ...ackMessage(h), nonce: '1' }, h)).toBe(false);
  });
});

describe('confirmHandover', () => {
  function link() {
    const opener = {};
    const posted: { message: unknown; origin: string }[] = [];
    let handler: ((e: MessageLike) => void) | null = null;
    let timeout: (() => void) | null = null;
    const l: OpenerLink = {
      opener,
      post: (message, origin) => posted.push({ message, origin }),
      listen: (h) => {
        handler = h;
        return () => (handler = null);
      },
      setTimeout: (fn) => (timeout = fn),
      clearTimeout: () => (timeout = null),
    };
    return {
      l,
      opener,
      posted,
      deliver: (e: MessageLike) => handler?.(e),
      fireTimeout: () => timeout?.(),
      listening: () => handler !== null,
    };
  }

  it('posts the hand-over to the dApp origin and resolves on its ack', async () => {
    const t = link();
    const h = handover();
    const p = confirmHandover(h, t.l, DAPP);
    expect(t.posted).toEqual([{ message: handoverMessage(h), origin: DAPP }]);
    t.deliver({ origin: DAPP, source: t.opener, data: ackMessage(h) });
    await expect(p).resolves.toBeUndefined();
    expect(t.listening()).toBe(false);
  });

  it('ignores acks from another origin or window, or for another hand-over', async () => {
    const t = link();
    const h = handover();
    const p = confirmHandover(h, t.l, DAPP);
    t.deliver({ origin: 'https://evil.example', source: t.opener, data: ackMessage(h) });
    t.deliver({ origin: DAPP, source: {}, data: ackMessage(h) });
    t.deliver({ origin: DAPP, source: t.opener, data: ackMessage(handover({ txHash: 'f'.repeat(64) })) });
    t.fireTimeout();
    await expect(p).rejects.toBeInstanceOf(HandoverUnconfirmed);
    expect(t.listening()).toBe(false);
  });
});
