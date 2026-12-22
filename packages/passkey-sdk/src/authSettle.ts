/**
 * Whether a signed account authorization can still be used, from chain data.
 *
 * An authorization entry with address credentials is not bound to one
 * transaction: once a transaction carrying it fails on the ledger, or was
 * sent and its fate is unknown, anyone holding the signed entry can submit it
 * in a transaction of their own until its `signatureExpirationLedger`. The
 * wallet's retry guard and a dApp's operation status both need the same
 * answer: has it been used, and if not, is it dead?
 *
 * A signed authorization is dead once the ledger has passed its
 * `signatureExpirationLedger` and its nonce was never consumed. A consumed
 * nonce is a temporary ledger entry of the account (`LedgerKeyNonce`) that
 * the host writes, in a successful transaction only, with a lifetime of at
 * least `max(expiration, consumedAt + minTemporaryTtl - 1)` ledgers. So
 * reading the nonce key with `getLedgerEntries` answers the question, as
 * long as the read is taken while an entry written at any ledger the
 * authorization could still have been used at would be live
 * ({@link settlement}).
 *
 * A consumed nonce means the action went through in some transaction: the
 * original (when its hash is known and it landed in the ledger that wrote
 * the nonce, {@link SettleChain.carryingLedger}), or another one carrying the
 * same signed authorization, which is then looked up in that ledger
 * ({@link SettleChain.findTransaction}). A successful transaction that
 * merely carries the authorization proves nothing.
 */
import { Address, FeeBumpTransaction, TransactionBuilder, rpc, xdr, type Operation, type Transaction } from "@stellar/stellar-sdk";
import { MAX_EXPIRATION_OFFSET, credentialAddress } from "./auth.js";

/** The account's signed authorization in a transaction. */
export interface SignedAuth {
  account: string;
  nonce: bigint;
  expirationLedger: number;
}

/** The account's signed authorization in `tx`, or `null` when it carries
 *  none (not one contract call, or no address credentials for `account`). */
export function signedAccountAuth(tx: Transaction, account: string): SignedAuth | null {
  const op = tx.operations[0] as Operation.InvokeHostFunction | undefined;
  if (tx.operations.length !== 1 || op?.type !== "invokeHostFunction") return null;
  for (const entry of op.auth ?? []) {
    const address = credentialAddress(entry);
    if (!address || Address.fromScAddress(address).toString() !== account) continue;
    const c = entry.credentials;
    const creds = c.type === "sorobanCredentialsAddress" ? c.address : xdr.expectUnionVariant(c, "sorobanCredentialsAddressV2").addressV2;
    return { account, nonce: BigInt(creds.nonce), expirationLedger: creds.signatureExpirationLedger };
  }
  return null;
}

/** The ledger key of `account`'s consumed-nonce entry for `nonce`. */
export function nonceLedgerKey(account: string, nonce: bigint): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(account).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: xdr.Int64.fromString(nonce.toString()) })),
      durability: xdr.ContractDataDurability.temporary,
    }),
  );
}

/** One read of the nonce key, as of ledger `ledger` (the read's own
 *  `latestLedger`). `consumedAt` is the entry's last-modified ledger. */
export interface NonceRead {
  ledger: number;
  present: boolean;
  consumedAt?: number;
}

export type Settlement =
  /** Still usable, or not yet proven unused: read again. */
  | { kind: "pending" }
  /** Expired, and its nonce was never consumed. */
  | { kind: "unused" }
  /** Its nonce was consumed: the action went through. */
  | { kind: "consumed"; ledger?: number }
  /** The reads came too late to tell. */
  | { kind: "undetermined" };

/**
 * What `reads` of the nonce key prove about `auth`.
 *
 * - Any read that found the entry: consumed.
 * - Otherwise the authorization could have been used at any ledger `c` from
 *   `earliest` (just after the latest absent read taken while it was still
 *   valid, and never before `expirationLedger - MAX_EXPIRATION_OFFSET + 1`,
 *   since no signature is built for longer) through `expirationLedger`. An
 *   entry written at `c` stays live through `c + minTemporaryTtl - 1` and
 *   through `expirationLedger`, so an absent read at ledger `r` past the
 *   expiration proves it unused when `r <= earliest + minTemporaryTtl - 1`.
 *   An absent read past the expiration but later than that cannot tell.
 */
export function settlement(auth: SignedAuth, minTemporaryTtl: number, reads: readonly NonceRead[]): Settlement {
  const found = reads.find((r) => r.present);
  if (found) return { kind: "consumed", ledger: found.consumedAt };
  let earliest = auth.expirationLedger - MAX_EXPIRATION_OFFSET + 1;
  for (const r of reads) if (r.ledger <= auth.expirationLedger) earliest = Math.max(earliest, r.ledger + 1);
  const after = reads.filter((r) => r.ledger > auth.expirationLedger);
  if (after.length === 0) return { kind: "pending" };
  const lastProving = earliest + minTemporaryTtl - 1;
  return after.some((r) => r.ledger <= lastProving) ? { kind: "unused" } : { kind: "undetermined" };
}

/** The chain reads deciding a signed authorization's fate needs. */
export interface SettleChain {
  readNonce(auth: SignedAuth): Promise<NonceRead>;
  /** The network's minimum lifetime of a temporary entry, in ledgers. */
  minTemporaryTtl(): Promise<number>;
  /** The status `getTransaction` reports for `hash`. */
  transactionStatus(hash: string): Promise<string>;
  /** The ledger of `hash` when it is a successful transaction whose
   *  envelope carries `auth`, else `null`. Carrying an authorization does not
   *  prove it was used (a transaction may carry unused entries): this only
   *  names the transaction once the nonce read shows the nonce consumed. */
  carryingLedger(hash: string, auth: SignedAuth): Promise<number | null>;
  /** The hash of the successful transaction in ledger `ledger` that carries
   *  `auth`, or `null` when none is found. */
  findTransaction(auth: SignedAuth, ledger: number): Promise<string | null>;
}

/** Does `envelope` carry `auth` (the account's credentials, with its nonce)? */
function carries(envelope: xdr.TransactionEnvelope, auth: SignedAuth, networkPassphrase: string): boolean {
  const parsed = TransactionBuilder.fromXdr(envelope, networkPassphrase);
  const tx = parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : parsed;
  return signedAccountAuth(tx, auth.account)?.nonce === auth.nonce;
}

/** {@link SettleChain} over Soroban RPC `server`, for the network named by
 *  `networkPassphrase`. */
export function rpcSettleChain(server: rpc.Server, networkPassphrase: string): SettleChain {
  return {
    async readNonce(auth) {
      const res = await server.getLedgerEntries(nonceLedgerKey(auth.account, auth.nonce));
      const entry = res.entries[0];
      return { ledger: res.latestLedger, present: Boolean(entry), consumedAt: entry?.lastModifiedLedgerSeq };
    },
    async minTemporaryTtl() {
      const key = xdr.LedgerKey.configSetting(
        new xdr.LedgerKeyConfigSetting({ configSettingId: xdr.ConfigSettingId.configSettingStateArchival }),
      );
      const entry = (await server.getLedgerEntries(key)).entries[0];
      if (!entry) throw new Error("The network's state archival settings are not readable.");
      const setting = xdr.expectUnionVariant(entry.val, "configSetting").configSetting;
      return xdr.expectUnionVariant(setting, "configSettingStateArchival").stateArchivalSettings.minTemporaryTtl;
    },
    async transactionStatus(hash) {
      return (await server.getTransaction(hash)).status;
    },
    async carryingLedger(hash, auth) {
      const res = await server.getTransaction(hash);
      return res.status === rpc.Api.GetTransactionStatus.SUCCESS && carries(res.envelopeXdr, auth, networkPassphrase)
        ? res.ledger
        : null;
    },
    async findTransaction(auth, ledger) {
      let page = await server.getTransactions({ startLedger: ledger, pagination: { limit: 200 } });
      for (;;) {
        for (const t of page.transactions) {
          if (t.ledger > ledger) return null;
          if (t.status === "SUCCESS" && carries(t.envelopeXdr, auth, networkPassphrase)) return t.txHash;
        }
        if (page.transactions.length === 0) return null;
        page = await server.getTransactions({ pagination: { cursor: page.cursor, limit: 200 } });
      }
    },
  };
}
