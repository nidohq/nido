import { describe, expect, it } from 'vitest';
import { Networks, StrKey } from '@stellar/stellar-sdk';
import type { NonceRead, SettleChain, SignedAuth } from '@nidohq/passkey-sdk/settle';
import { operationsStatus } from './status.js';
import type { OperationsRecord } from './store.js';
import { ErrorCode, errorReason } from './errors.js';

const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 1));
const H1 = 'a'.repeat(64);
const H2 = 'b'.repeat(64);
const FOUND = 'c'.repeat(64);
const EXPIRES = 1_000;
/** Testnet's and mainnet's minimum temporary-entry lifetime. */
const MIN_TTL = 17_280;

function record(over: Partial<OperationsRecord> = {}): OperationsRecord {
  return {
    v: 1,
    requestId: 'r1',
    account: ACCOUNT,
    networkPassphrase: Networks.TESTNET,
    rpcUrl: 'https://rpc.example',
    nonce: '42',
    expirationLedger: EXPIRES,
    txHashes: [],
    createdAt: 0,
    ...over,
  };
}

/** A chain whose reads are scripted; `calls` records what was asked. */
function chain(opts: {
  tx?: Record<string, string>;
  read?: NonceRead;
  found?: string | null;
  fail?: 'tx' | 'nonce';
}): SettleChain & { calls: string[]; readAuth?: SignedAuth } {
  const calls: string[] = [];
  const c: SettleChain & { calls: string[]; readAuth?: SignedAuth } = {
    calls,
    async transactionStatus(hash) {
      calls.push(`tx:${hash.slice(0, 1)}`);
      if (opts.fail === 'tx') throw new Error('rpc down');
      return opts.tx?.[hash] ?? 'NOT_FOUND';
    },
    async minTemporaryTtl() {
      return MIN_TTL;
    },
    async readNonce(auth) {
      calls.push('nonce');
      c.readAuth = auth;
      if (opts.fail === 'nonce') throw new Error('rpc down');
      return opts.read ?? { ledger: EXPIRES - 10, present: false };
    },
    async carryingLedger() {
      return null;
    },
    async findTransaction(_auth, ledger) {
      calls.push(`find:${ledger}`);
      return opts.found === undefined ? FOUND : opts.found;
    },
  };
  return c;
}

describe('operationsStatus', () => {
  it('is pending while the authorization is valid and its nonce unused', async () => {
    const c = chain({ read: { ledger: EXPIRES - 10, present: false } });
    expect(await operationsStatus(record(), c)).toEqual({ ok: true, status: { status: 'pending' }, checkedThrough: EXPIRES - 10 });
    expect(c.readAuth).toEqual({ account: ACCOUNT, nonce: 42n, expirationLedger: EXPIRES });
  });

  it('is success with the hash when a sent transaction succeeded, without reading the nonce', async () => {
    const c = chain({ tx: { [H1]: 'FAILED', [H2]: 'SUCCESS' } });
    expect(await operationsStatus(record({ txHashes: [H1, H2] }), c)).toEqual({ ok: true, status: { status: 'success', txHash: H2 } });
    expect(c.calls).not.toContain('nonce');
  });

  it('stays pending after a sent transaction failed, while the authorization could still be used elsewhere', async () => {
    const c = chain({ tx: { [H1]: 'FAILED' }, read: { ledger: EXPIRES, present: false } });
    const r = await operationsStatus(record({ txHashes: [H1] }), c);
    expect(r.ok && r.status).toEqual({ status: 'pending' });
  });

  it('stays pending while a sent transaction is not yet found', async () => {
    const c = chain({ tx: { [H1]: 'NOT_FOUND' } });
    const r = await operationsStatus(record({ txHashes: [H1] }), c);
    expect(r.ok && r.status).toEqual({ status: 'pending' });
  });

  it('is success when the nonce was consumed, in a transaction the wallet did not send', async () => {
    const c = chain({ tx: { [H1]: 'FAILED' }, read: { ledger: EXPIRES + 5, present: true, consumedAt: 990 } });
    expect(await operationsStatus(record({ txHashes: [H1] }), c)).toEqual({ ok: true, status: { status: 'success', txHash: FOUND } });
    expect(c.calls).toContain('find:990');
  });

  it('is success without a hash when the consuming transaction is not found', async () => {
    const c = chain({ read: { ledger: EXPIRES - 1, present: true, consumedAt: 990 }, found: null });
    expect(await operationsStatus(record(), c)).toEqual({ ok: true, status: { status: 'success' } });
  });

  it('is failed, with the failed hash, once the authorization expired and a read in time shows it unused', async () => {
    const c = chain({ tx: { [H1]: 'FAILED' }, read: { ledger: EXPIRES + 1, present: false } });
    expect(await operationsStatus(record({ txHashes: [H1] }), c)).toEqual({ ok: true, status: { status: 'failed', txHash: H1 } });
  });

  it('is failed without a hash when nothing was sent and the authorization expired unused', async () => {
    const c = chain({ read: { ledger: EXPIRES + 1, present: false } });
    expect(await operationsStatus(record(), c)).toEqual({ ok: true, status: { status: 'failed' } });
  });

  it('is never failed at the expiration ledger itself', async () => {
    const c = chain({ read: { ledger: EXPIRES, present: false } });
    const r = await operationsStatus(record(), c);
    expect(r.ok && r.status).toEqual({ status: 'pending' });
  });

  it('answers -6 when the read came too late to tell', async () => {
    const c = chain({ read: { ledger: EXPIRES + MIN_TTL, present: false } });
    const r = await operationsStatus(record(), c);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe(ErrorCode.UNKNOWN_REQUEST);
      expect(errorReason(r.error)).toBe('outcome-unknown');
    }
  });

  it('can still tell failed late when an earlier poll found the nonce unused before the expiration', async () => {
    // Too late on its own (see above), but the record says the nonce was
    // unused at EXPIRES - 5, so an entry written later would still be live.
    const late = { ledger: EXPIRES + MIN_TTL - 10, present: false };
    expect((await operationsStatus(record(), chain({ read: late }))).ok).toBe(false);
    const r = await operationsStatus(record({ checkedThrough: EXPIRES - 5 }), chain({ read: late }));
    expect(r.ok && r.status).toEqual({ status: 'failed' });
  });

  it('answers -2, never failed, when the RPC cannot be read', async () => {
    for (const fail of ['tx', 'nonce'] as const) {
      const r = await operationsStatus(record({ txHashes: [H1] }), chain({ fail }));
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe(ErrorCode.EXTERNAL_SERVICE);
        expect(errorReason(r.error)).toBe('rpc-unavailable');
      }
    }
  });

  it('keeps a final status without reading the chain', async () => {
    const c = chain({});
    expect(await operationsStatus(record({ final: { status: 'failed' } }), c)).toEqual({ ok: true, status: { status: 'failed' } });
    expect(c.calls).toEqual([]);
  });
});
