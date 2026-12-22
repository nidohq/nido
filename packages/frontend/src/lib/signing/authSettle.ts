/**
 * Once the account's signed authorization has been sent anywhere (the
 * enforce simulation is the first request that carries it), a failure leaves
 * it usable: a failed transaction published it, and the relayer or the RPC
 * server may hold a copy. Approving the same action again before that
 * authorization is dead could run it twice. This module waits until it is
 * dead ({@link waitForAuthToSettle}), by the rules in `@nidohq/passkey-sdk`'s
 * `authSettle` (a consumed nonce means it was used; an expired one whose
 * nonce was never consumed, read in time, means it is dead), and keeps the
 * account's record of it from before it is first sent until then
 * ({@link claimPendingAuth}).
 *
 * A consumed nonce means the action went through in some transaction: the
 * original (when its hash is known and it landed in the ledger that wrote
 * the nonce), or another one carrying the same signed authorization, which
 * is then looked up in that ledger. A successful transaction that merely
 * carries the authorization proves nothing.
 */
import { rpc } from "@stellar/stellar-sdk";
import {
  nidoKey,
  rpcSettleChain as sdkRpcSettleChain,
  settlement,
  type NonceRead,
  type SettleChain,
  type SignedAuth,
} from "@nidohq/passkey-sdk";
import { NETWORK_PASSPHRASE, RPC_URL } from "../network.js";

export {
  nonceLedgerKey,
  settlement,
  signedAccountAuth,
  type NonceRead,
  type SettleChain,
  type Settlement,
  type SignedAuth,
} from "@nidohq/passkey-sdk";

export type SettleOutcome =
  /** Dead: approving again cannot run the action twice. */
  | { outcome: "unused" }
  /** The action went through, in the transaction `hash` when it was found. */
  | { outcome: "succeeded"; hash: string | null };

/** The authorization's fate could not be established. `expired` is true
 *  when a read showed the ledger past its expiration, so it can no longer be
 *  used, and only whether it was used is unknown. */
export class AuthSettleUndetermined extends Error {
  readonly expired: boolean;
  constructor(message: string, expired: boolean) {
    super(message);
    this.name = "AuthSettleUndetermined";
    this.expired = expired;
  }
}

/**
 * Read the chain until `auth` is dead or proven used. Only the account's
 * nonce entry proves use: the host writes it when the authorization is
 * consumed, and a transaction can carry an authorization without using it.
 * `hash`, the failed or unknown submit's own transaction (possibly reported
 * by the relayer), is a hint only: it is the hash reported for a consumed
 * nonce when it succeeded, carries `auth` and landed in the ledger the nonce
 * was consumed in. The nonce read is made on every attempt, whatever happens
 * to that check. `onWait` is told the ledger each read saw. Throws
 * {@link AuthSettleUndetermined} when the reads cannot tell (they came too
 * late, or kept failing).
 */
export async function waitForAuthToSettle(
  auth: SignedAuth,
  opts: {
    hash?: string | null;
    chain?: SettleChain;
    onWait?: (info: { ledger: number; expirationLedger: number }) => void;
    sleep?: (ms: number) => Promise<void>;
    intervalMs?: number;
    /** Reads, failed or not, before giving up. */
    maxAttempts?: number;
  } = {},
): Promise<SettleOutcome> {
  const chain = opts.chain ?? rpcSettleChain();
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const intervalMs = opts.intervalMs ?? 2_000;
  const maxAttempts = opts.maxAttempts ?? 600;
  // The original transaction, checked until it is found in either final state.
  let hash = opts.hash && /^[0-9a-f]{64}$/i.test(opts.hash) ? opts.hash.toLowerCase() : null;
  // That transaction, once it succeeded carrying `auth`, and its ledger.
  let candidate: { hash: string; ledger: number } | null = null;
  const reads: NonceRead[] = [];
  let minTtl: number | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) await sleep(intervalMs);
    if (hash) {
      try {
        const status = await chain.transactionStatus(hash);
        if (status === "SUCCESS") {
          const ledger = await chain.carryingLedger(hash, auth);
          if (ledger !== null) candidate = { hash, ledger };
          hash = null;
        } else if (status === "FAILED") {
          hash = null;
        }
      } catch {
        // The status is only a hint; the nonce read below still decides.
      }
    }
    try {
      minTtl ??= await chain.minTemporaryTtl();
      const read = await chain.readNonce(auth);
      reads.push(read);
      opts.onWait?.({ ledger: read.ledger, expirationLedger: auth.expirationLedger });
    } catch {
      continue; // a failed read proves nothing; read again
    }
    const s = settlement(auth, minTtl, reads);
    if (s.kind === "unused") return { outcome: "unused" };
    if (s.kind === "consumed") {
      if (candidate && candidate.ledger === s.ledger) return { outcome: "succeeded", hash: candidate.hash };
      const found = s.ledger === undefined ? null : await chain.findTransaction(auth, s.ledger).catch(() => null);
      return { outcome: "succeeded", hash: found ?? null };
    }
    if (s.kind === "undetermined") {
      throw new AuthSettleUndetermined("The approval expired before Nido could check whether it was used.", true);
    }
  }
  throw new AuthSettleUndetermined("Nido could not read the network to check whether the approval was used.", false);
}

/** {@link SettleChain} over this build's Soroban RPC. */
export function rpcSettleChain(server = new rpc.Server(RPC_URL)): SettleChain {
  return sdkRpcSettleChain(server, NETWORK_PASSPHRASE);
}

/** The storage key of `account`'s pending authorization. Network-scoped
 *  (`nidoKey`): passkey-sdk moves any other `nido:` key away on the next page
 *  load (`moveLegacyNidoKeys`), which would drop the record on a reload. */
export const pendingAuthKey = (account: string) => nidoKey(`sign-pending-auth:${account}`);

/** How long a pending authorization whose use could not be read keeps
 *  blocking the request it was made for. */
export const PENDING_AUTH_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** A pending authorization as stored: `request` identifies the sign request
 *  it was made for (its id, or the page's query string for a request without
 *  one), `createdAt` is when it was first stored (ms since epoch). */
export interface PendingAuth {
  request: string;
  auth: SignedAuth;
  hash: string | null;
  createdAt: number;
}

/** Runs `fn` holding the lock named `name`, exclusively across this
 *  origin's windows. */
export type LockRunner = <T>(name: string, fn: () => T | Promise<T>) => Promise<T>;

/** {@link LockRunner} over the Web Locks API (`navigator.locks`), which
 *  serializes holders of one name across every window and worker of the
 *  origin. Without it (a browser that predates it), `fn` runs unlocked. */
export function webLocks(locks: LockManager | undefined = globalThis.navigator?.locks): LockRunner {
  if (!locks) return async (_name, fn) => fn();
  return (name, fn) => locks.request(name, { mode: "exclusive" }, async () => fn());
}

/** Where the pending-authorization helpers read, write and lock. */
export interface PendingAuthStore {
  store?: Storage;
  lock?: LockRunner;
  now?: number;
}

/** The lock that serializes changes to `account`'s pending authorization. */
const pendingAuthLock = (account: string) => `nido:sign-pending-auth:${account}`;

function writePendingAuth(store: Storage, request: string, auth: SignedAuth, hash: string | null, createdAt: number) {
  store.setItem(
    pendingAuthKey(auth.account),
    JSON.stringify({
      request,
      account: auth.account,
      nonce: auth.nonce.toString(),
      expirationLedger: auth.expirationLedger,
      hash,
      createdAt,
    }),
  );
}

/**
 * Claim `auth`'s account for `auth`: record it as the account's pending
 * authorization before it is first sent anywhere, so that any sign request
 * for the account waits for it, in any window (the record is the account
 * origin's `localStorage`). An account has one pending authorization at a
 * time: while another one is recorded, nothing is written and the result is
 * `false`, and `auth` must not be sent. The read and the write run under the
 * account's lock ({@link webLocks}), so two windows cannot both claim.
 * Claiming the same authorization again keeps its record.
 */
export async function claimPendingAuth(
  request: string,
  auth: SignedAuth,
  { store = localStorage, lock = webLocks(), now = Date.now() }: PendingAuthStore = {},
): Promise<boolean> {
  return lock(pendingAuthLock(auth.account), () => {
    const stored = loadPendingAuth(auth.account, store);
    if (stored) return stored.auth.nonce === auth.nonce;
    writePendingAuth(store, request, auth, null, now);
    return true;
  });
}

/** Add the hash of the transaction that carried `auth` to its record. Does
 *  nothing when the account's record is not `auth`'s. */
export async function notePendingAuthHash(
  auth: SignedAuth,
  hash: string | null,
  { store = localStorage, lock = webLocks() }: PendingAuthStore = {},
): Promise<void> {
  await lock(pendingAuthLock(auth.account), () => {
    const stored = loadPendingAuth(auth.account, store);
    if (stored?.auth.nonce === auth.nonce) writePendingAuth(store, stored.request, auth, hash, stored.createdAt);
  });
}

export function loadPendingAuth(account: string, store: Storage = localStorage): PendingAuth | null {
  const raw = store.getItem(pendingAuthKey(account));
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as {
      request: string;
      account: string;
      nonce: string;
      expirationLedger: number;
      hash: string | null;
      createdAt: number;
    };
    return {
      request: String(v.request),
      auth: { account: v.account, nonce: BigInt(v.nonce), expirationLedger: Number(v.expirationLedger) },
      hash: v.hash ?? null,
      createdAt: Number.isFinite(v.createdAt) ? v.createdAt : 0,
    };
  } catch {
    return null;
  }
}

/** Forget `auth` as its account's pending authorization. Another
 *  authorization recorded for the account is left in place: the check and
 *  the removal run under the account's lock. */
export async function releasePendingAuth(
  auth: SignedAuth,
  { store = localStorage, lock = webLocks() }: PendingAuthStore = {},
): Promise<void> {
  await lock(pendingAuthLock(auth.account), () => {
    if (loadPendingAuth(auth.account, store)?.auth.nonce === auth.nonce) store.removeItem(pendingAuthKey(auth.account));
  });
}

/**
 * Whether a pending authorization whose use could not be read
 * ({@link AuthSettleUndetermined}) stops blocking, so that its record is
 * dropped. Never while it may still be used (`expired` false). Once it has
 * expired: at once for another request than the one it was made for, and
 * for that same request only when the record is older than
 * {@link PENDING_AUTH_MAX_AGE_MS}.
 */
export function undeterminedAuthReleases(
  p: { expired: boolean; sameRequest: boolean; createdAt: number },
  now: number = Date.now(),
): boolean {
  if (!p.expired) return false;
  return !p.sameRequest || now - p.createdAt > PENDING_AUTH_MAX_AGE_MS;
}
