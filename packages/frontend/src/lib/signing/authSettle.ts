/**
 * After a submit that failed on the ledger, or whose outcome is unknown, the
 * account's signed authorization may still be used: the failed transaction
 * published it, and the relayer or the RPC server may hold a copy. Approving
 * the same action again before that authorization is dead could run it
 * twice. This module waits until it is dead ({@link waitForAuthToSettle}),
 * by the rules in `@nidohq/passkey-sdk`'s `authSettle` (a consumed nonce
 * means it was used; an expired one whose nonce was never consumed, read in
 * time, means it is dead), and keeps the pending authorization every sign
 * request for the account waits on.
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
 * Read the chain until `auth` is dead or proven used. `hash`, the failed or
 * unknown submit's own transaction, is checked too: an unknown outcome that
 * turns out successful settles with it. `onWait` is told the ledger each
 * read saw. Throws {@link AuthSettleUndetermined} when the reads cannot tell
 * (they came too late, or kept failing).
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
  const reads: NonceRead[] = [];
  let minTtl: number | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) await sleep(intervalMs);
    try {
      if (hash) {
        const status = await chain.transactionStatus(hash);
        if (status === "SUCCESS") return { outcome: "succeeded", hash };
        if (status === "FAILED") hash = null;
      }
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

/** Remember, for `auth`'s account, a signed authorization that was sent and
 *  whose outcome is not yet known to be final, so that any sign request for
 *  the account waits for it, in any window: the store is the account
 *  origin's `localStorage`. Storing the same authorization again (to add its
 *  transaction's hash) keeps its `createdAt`. An account has one pending
 *  authorization at a time: while another one is stored, nothing is written
 *  and the result is `false`. */
export function stashPendingAuth(
  request: string,
  auth: SignedAuth,
  hash: string | null,
  store: Storage = localStorage,
  now: number = Date.now(),
): boolean {
  const stored = loadPendingAuth(auth.account, store);
  if (stored && stored.auth.nonce !== auth.nonce) return false;
  const createdAt = stored ? stored.createdAt : now;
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
  return true;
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
 *  authorization stored for the account is left in place. */
export function clearPendingAuth(auth: SignedAuth, store: Storage = localStorage): void {
  if (loadPendingAuth(auth.account, store)?.auth.nonce === auth.nonce) store.removeItem(pendingAuthKey(auth.account));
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
