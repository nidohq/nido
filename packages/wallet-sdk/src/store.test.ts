import { describe, expect, it } from 'vitest';
import { Networks, StrKey } from '@stellar/stellar-sdk';
import {
  HandoverConflict,
  IN_FLIGHT_MAX_AGE_MS,
  MAX_FINAL_RECORDS,
  OperationsStore,
  RECORD_MAX_AGE_MS,
} from './store.js';
import type { Handover } from './protocol.js';
import { MemoryStorage } from './testing/memoryStorage.js';

const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 1));
const handover = (over: Partial<Handover> = {}): Handover => ({
  requestId: 'r1',
  account: ACCOUNT,
  networkPassphrase: Networks.TESTNET,
  nonce: '42',
  expirationLedger: 1_000,
  rpcUrl: 'https://rpc.example',
  ...over,
});

function setup() {
  let now = 1_000_000;
  const storage = new MemoryStorage();
  const store = new OperationsStore(storage, () => now);
  return { storage, store, advance: (ms: number) => (now += ms) };
}

describe('OperationsStore', () => {
  it('stores the first hand-over and adds each later transaction hash once', () => {
    const { store } = setup();
    store.saveHandover(handover());
    store.saveHandover(handover({ txHash: 'a'.repeat(64) }));
    store.saveHandover(handover({ txHash: 'a'.repeat(64) }));
    store.saveHandover(handover({ txHash: 'b'.repeat(64) }));
    expect(store.get('r1')).toMatchObject({ account: ACCOUNT, nonce: '42', txHashes: ['a'.repeat(64), 'b'.repeat(64)] });
  });

  it('refuses a hand-over for another authorization, account or network, keeping the record', () => {
    const { store } = setup();
    store.saveHandover(handover());
    expect(() => store.saveHandover(handover({ nonce: '43' }))).toThrow(HandoverConflict);
    expect(() => store.saveHandover(handover({ account: StrKey.encodeContract(Buffer.alloc(32, 9)) }))).toThrow(HandoverConflict);
    expect(() => store.saveHandover(handover({ networkPassphrase: Networks.PUBLIC }))).toThrow(HandoverConflict);
    expect(store.get('r1')?.nonce).toBe('42');
  });

  it('never moves the expiration earlier', () => {
    const { store } = setup();
    store.saveHandover(handover({ expirationLedger: 1_000 }));
    store.saveHandover(handover({ expirationLedger: 900 }));
    expect(store.get('r1')?.expirationLedger).toBe(1_000);
  });

  it('takes a requestId once: in flight, then for as long as its record is kept', () => {
    const { store } = setup();
    expect(store.begin('r1')).toBe(true);
    expect(store.begin('r1')).toBe(false);
    store.saveHandover(handover());
    store.end('r1');
    expect(store.begin('r1')).toBe(false);
  });

  it('frees a requestId whose request ended before any hand-over', () => {
    const { store } = setup();
    expect(store.begin('r2')).toBe(true);
    store.end('r2');
    expect(store.begin('r2')).toBe(true);
  });

  it('frees a stale in-flight mark (a page that closed mid-request)', () => {
    const { store, advance } = setup();
    expect(store.begin('r3')).toBe(true);
    advance(IN_FLIGHT_MAX_AGE_MS + 1);
    expect(store.begin('r3')).toBe(true);
  });

  it('keeps the latest read before the expiration, never one after it', () => {
    const { store } = setup();
    store.saveHandover(handover());
    store.noteChecked('r1', 950);
    store.noteChecked('r1', 940);
    store.noteChecked('r1', 1_001);
    expect(store.get('r1')?.checkedThrough).toBe(950);
    store.saveHandover(handover({ txHash: 'a'.repeat(64) }));
    expect(store.get('r1')?.checkedThrough).toBe(950);
  });

  it('records a final status', () => {
    const { store } = setup();
    store.saveHandover(handover());
    store.finish('r1', { status: 'success', txHash: 'a'.repeat(64) });
    expect(store.get('r1')?.final).toEqual({ status: 'success', txHash: 'a'.repeat(64) });
  });

  it('drops records after the retention period', () => {
    const { store, advance } = setup();
    store.saveHandover(handover());
    advance(RECORD_MAX_AGE_MS + 1);
    store.prune();
    expect(store.get('r1')).toBeNull();
  });

  it('caps final records, oldest first, and never evicts one that is not final', () => {
    const { store, advance } = setup();
    store.saveHandover(handover({ requestId: 'open' }));
    for (let i = 0; i < MAX_FINAL_RECORDS + 3; i++) {
      advance(1);
      store.saveHandover(handover({ requestId: `f${i}` }));
      store.finish(`f${i}`, { status: 'failed' });
    }
    store.prune();
    expect(store.get('open')).not.toBeNull();
    expect(store.get('f0')).toBeNull();
    expect(store.get('f2')).toBeNull();
    expect(store.get('f3')).not.toBeNull();
    expect(store.get(`f${MAX_FINAL_RECORDS + 2}`)).not.toBeNull();
  });

  it('ignores storage it did not write', () => {
    const { storage, store } = setup();
    storage.setItem('nido:wallet-sdk:operations:bad', '{not json');
    storage.setItem('other-app', 'x');
    expect(store.get('bad')).toBeNull();
    store.prune();
    expect(storage.getItem('other-app')).toBe('x');
  });
});
