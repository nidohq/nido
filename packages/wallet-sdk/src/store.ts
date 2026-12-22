/**
 * The dApp's record of each `submitOperations` request, kept in its own
 * origin's `localStorage`, so a `requestId` belongs to the dApp that made it
 * (another origin has its own storage and never sees it) and survives a
 * reload.
 *
 * A record is written from the window's hand-over, before anything of the
 * request can reach the network, and holds what `getOperationsStatus` needs:
 * the account, the network, the signed authorization's nonce and expiration,
 * and the hash of every transaction the window sent.
 *
 * Retention: a record whose status is not final is never evicted while its
 * operations could still take effect. Every authorization Nido signs expires
 * within minutes, so after {@link RECORD_MAX_AGE_MS} nothing can take effect
 * and any record is dropped. Final records are also capped at
 * {@link MAX_FINAL_RECORDS}, oldest first.
 */

import type { Handover } from './protocol.js';

/** How long any record is kept. */
export const RECORD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** How many final records are kept. */
export const MAX_FINAL_RECORDS = 50;
/** How long a request without a hand-over counts as in flight: the window's
 *  own timeout plus a margin. */
export const IN_FLIGHT_MAX_AGE_MS = 6 * 60 * 1000;

const RECORD_PREFIX = 'nido:wallet-sdk:operations:';
const IN_FLIGHT_PREFIX = 'nido:wallet-sdk:operations-in-flight:';

export type FinalStatus = { status: 'success'; txHash?: string } | { status: 'failed'; txHash?: string };

export interface OperationsRecord {
  v: 1;
  requestId: string;
  account: string;
  networkPassphrase: string;
  rpcUrl: string;
  nonce: string;
  expirationLedger: number;
  /** Every transaction the window handed over before sending it. */
  txHashes: string[];
  /** When the first hand-over was stored (ms since epoch). */
  createdAt: number;
  /** The latest ledger, at or before `expirationLedger`, at which a read
   *  found the nonce unused: the authorization was not used before it. */
  checkedThrough?: number;
  final?: FinalStatus;
}

/** The storage this store needs (`localStorage` in a browser). */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  key(index: number): string | null;
  readonly length: number;
}

/** A hand-over that contradicts the record already stored for its request. */
export class HandoverConflict extends Error {
  constructor(requestId: string) {
    super(`The wallet's hand-over for request ${requestId} does not match the one already stored.`);
    this.name = 'HandoverConflict';
  }
}

export class OperationsStore {
  constructor(
    private readonly store: KeyValueStore,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** The record for `requestId`, or `null`. */
  get(requestId: string): OperationsRecord | null {
    const raw = this.store.getItem(RECORD_PREFIX + requestId);
    if (!raw) return null;
    try {
      const r = JSON.parse(raw) as OperationsRecord;
      return r && r.v === 1 && r.requestId === requestId ? r : null;
    } catch {
      return null;
    }
  }

  /** Whether `requestId` is taken: it has a record, or a request with it is
   *  waiting for its answer. */
  isTaken(requestId: string): boolean {
    return this.get(requestId) !== null || this.inFlightSince(requestId) !== null;
  }

  /** Start a request with `requestId`, unless it is taken (`false`). */
  begin(requestId: string): boolean {
    this.prune();
    if (this.isTaken(requestId)) return false;
    this.store.setItem(IN_FLIGHT_PREFIX + requestId, String(this.now()));
    return true;
  }

  /** The request with `requestId` has its answer (or ended in an error). */
  end(requestId: string): void {
    this.store.removeItem(IN_FLIGHT_PREFIX + requestId);
  }

  /**
   * Store a hand-over: the request's record on the first, one more
   * transaction hash on a later one. Throws {@link HandoverConflict} when it
   * names another account, network or authorization than the stored record,
   * which is then left as it was.
   */
  saveHandover(h: Handover): OperationsRecord {
    const stored = this.get(h.requestId);
    if (stored && (stored.account !== h.account || stored.networkPassphrase !== h.networkPassphrase || stored.nonce !== h.nonce)) {
      throw new HandoverConflict(h.requestId);
    }
    const txHashes = stored?.txHashes ?? [];
    const record: OperationsRecord = {
      v: 1,
      requestId: h.requestId,
      account: h.account,
      networkPassphrase: h.networkPassphrase,
      rpcUrl: h.rpcUrl,
      nonce: h.nonce,
      expirationLedger: Math.max(stored?.expirationLedger ?? 0, h.expirationLedger),
      txHashes: h.txHash && !txHashes.includes(h.txHash) ? [...txHashes, h.txHash] : txHashes,
      createdAt: stored?.createdAt ?? this.now(),
      ...(stored?.checkedThrough !== undefined ? { checkedThrough: stored.checkedThrough } : {}),
      ...(stored?.final ? { final: stored.final } : {}),
    };
    this.store.setItem(RECORD_PREFIX + h.requestId, JSON.stringify(record));
    return record;
  }

  /** Note that a read at `ledger` (at or before the expiration) found
   *  `requestId`'s nonce unused. */
  noteChecked(requestId: string, ledger: number): void {
    const stored = this.get(requestId);
    if (!stored || ledger > stored.expirationLedger || (stored.checkedThrough ?? 0) >= ledger) return;
    this.store.setItem(RECORD_PREFIX + requestId, JSON.stringify({ ...stored, checkedThrough: ledger }));
  }

  /** Record `requestId`'s final status. */
  finish(requestId: string, final: FinalStatus): void {
    const stored = this.get(requestId);
    if (!stored) return;
    this.store.setItem(RECORD_PREFIX + requestId, JSON.stringify({ ...stored, final }));
  }

  /** Drop records past {@link RECORD_MAX_AGE_MS}, stale in-flight marks, and
   *  final records beyond {@link MAX_FINAL_RECORDS}. */
  prune(): void {
    const now = this.now();
    const finals: OperationsRecord[] = [];
    for (const key of this.keys()) {
      if (key.startsWith(IN_FLIGHT_PREFIX)) {
        const since = Number(this.store.getItem(key));
        if (!Number.isFinite(since) || now - since > IN_FLIGHT_MAX_AGE_MS) this.store.removeItem(key);
        continue;
      }
      const record = this.get(key.slice(RECORD_PREFIX.length));
      if (!record || now - record.createdAt > RECORD_MAX_AGE_MS) {
        this.store.removeItem(key);
      } else if (record.final) {
        finals.push(record);
      }
    }
    finals.sort((a, b) => b.createdAt - a.createdAt);
    for (const old of finals.slice(MAX_FINAL_RECORDS)) this.store.removeItem(RECORD_PREFIX + old.requestId);
  }

  private inFlightSince(requestId: string): number | null {
    const raw = this.store.getItem(IN_FLIGHT_PREFIX + requestId);
    if (raw === null) return null;
    const since = Number(raw);
    return Number.isFinite(since) && this.now() - since <= IN_FLIGHT_MAX_AGE_MS ? since : null;
  }

  private keys(): string[] {
    const keys: string[] = [];
    for (let i = 0; i < this.store.length; i++) {
      const key = this.store.key(i);
      if (key && (key.startsWith(RECORD_PREFIX) || key.startsWith(IN_FLIGHT_PREFIX))) keys.push(key);
    }
    return keys;
  }
}
