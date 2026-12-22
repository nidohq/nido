import { describe, expect, it, vi, type Mock } from "vitest";
import { moveLegacyNidoKeys } from "@nidohq/passkey-sdk";
import { Account, Address, Networks, Operation, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";
import {
  AuthSettleUndetermined,
  clearPendingAuth,
  loadPendingAuth,
  pendingAuthKey,
  nonceLedgerKey,
  PENDING_AUTH_MAX_AGE_MS,
  rpcSettleChain,
  settlement,
  signedAccountAuth,
  stashPendingAuth,
  undeterminedAuthReleases,
  waitForAuthToSettle,
  type NonceRead,
  type SettleChain,
  type SignedAuth,
} from "./authSettle";

const ACCOUNT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const OTHER = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";
const SOURCE = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";
const AUTH: SignedAuth = { account: ACCOUNT, nonce: 42n, expirationLedger: 1_020 };
const HASH = "ab".repeat(32);

function txAuthorizedBy(address: string, nonce: bigint, expiration: number) {
  const call = new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(OTHER).toScAddress(),
    functionName: "transfer",
    args: [],
  });
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(address).toScAddress(),
        nonce,
        signatureExpirationLedger: expiration,
        signature: xdr.ScVal.scvSymbol("signed"),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call),
      subInvocations: [],
    }),
  });
  return new TransactionBuilder(new Account(SOURCE, "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(
      Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(call), auth: [entry] }),
    )
    .setTimeout(0)
    .build();
}

describe("signedAccountAuth", () => {
  it("reads the account's nonce and expiration from the signed transaction", () => {
    expect(signedAccountAuth(txAuthorizedBy(ACCOUNT, 42n, 1_020), ACCOUNT)).toEqual(AUTH);
  });

  it("is null when the transaction carries no authorization of the account", () => {
    expect(signedAccountAuth(txAuthorizedBy(OTHER, 42n, 1_020), ACCOUNT)).toBeNull();
  });
});

describe("nonceLedgerKey", () => {
  it("is the account's temporary LedgerKeyNonce entry", () => {
    const key = xdr.expectUnionVariant(nonceLedgerKey(ACCOUNT, 42n), "contractData").contractData;
    expect(Address.fromScAddress(key.contract).toString()).toBe(ACCOUNT);
    expect(key.durability).toBe(xdr.ContractDataDurability.temporary);
    expect(xdr.expectUnionVariant(key.key, "scvLedgerKeyNonce").nonceKey.nonce).toBe(42n);
  });
});

describe("settlement", () => {
  const absent = (ledger: number): NonceRead => ({ ledger, present: false });

  it("is consumed as soon as a read finds the nonce", () => {
    expect(settlement(AUTH, 720, [absent(1_010), { ledger: 1_012, present: true, consumedAt: 1_011 }])).toEqual({
      kind: "consumed",
      ledger: 1_011,
    });
  });

  it("stays pending while the authorization is still valid", () => {
    expect(settlement(AUTH, 720, [absent(1_005), absent(1_019), absent(1_020)])).toEqual({ kind: "pending" });
  });

  it("is unused once a read past the expiration finds no nonce", () => {
    expect(settlement(AUTH, 720, [absent(1_005), absent(1_021)])).toEqual({ kind: "unused" });
    // No read while it was valid: it was built at most 120 ledgers before it
    // expires, and a nonce written then would still be live.
    expect(settlement(AUTH, 720, [absent(1_021)])).toEqual({ kind: "unused" });
  });

  it("cannot tell from a read later than a consumed nonce is sure to live", () => {
    // A nonce consumed at 901 lives through 916 when temporary entries live 16 ledgers.
    expect(settlement(AUTH, 16, [absent(1_021)])).toEqual({ kind: "undetermined" });
    // A read at 1_015 rules out 901..1_015, so one at 1_021 covers the rest.
    expect(settlement(AUTH, 16, [absent(1_015), absent(1_021)])).toEqual({ kind: "unused" });
    expect(settlement(AUTH, 16, [absent(1_015), absent(1_040)])).toEqual({ kind: "undetermined" });
  });
});

/** A chain whose nonce reads come from `reads`, in order (an `Error`
 *  rejects that read); the last one repeats. */
function chain(reads: (NonceRead | Error)[], over: Partial<Omit<SettleChain, "readNonce">> = {}): SettleChain & { readNonce: Mock<SettleChain["readNonce"]> } {
  let i = 0;
  return {
    readNonce: vi.fn<SettleChain["readNonce"]>(async () => {
      const r = reads[Math.min(i++, reads.length - 1)]!;
      if (r instanceof Error) throw r;
      return r;
    }),
    minTemporaryTtl: async () => 720,
    transactionStatus: async () => "FAILED",
    transactionCarries: async () => false,
    findTransaction: async () => null,
    ...over,
  };
}
const noSleep = async () => {};

describe("waitForAuthToSettle", () => {
  it("does not settle until the ledger is past the expiration with the nonce unused", async () => {
    const c = chain([
      { ledger: 1_010, present: false },
      { ledger: 1_015, present: false },
      { ledger: 1_020, present: false },
      { ledger: 1_021, present: false },
    ]);
    const seen: number[] = [];
    const out = await waitForAuthToSettle(AUTH, {
      hash: HASH,
      chain: c,
      sleep: noSleep,
      onWait: ({ ledger }) => seen.push(ledger),
    });
    expect(out).toEqual({ outcome: "unused" });
    expect(seen).toEqual([1_010, 1_015, 1_020, 1_021]);
  });

  it("reports success when the original transaction turns out successful and carries the authorization", async () => {
    const transactionCarries = vi.fn(async () => true);
    const c = chain([{ ledger: 1_010, present: false }], {
      transactionStatus: vi.fn().mockResolvedValueOnce("NOT_FOUND").mockResolvedValue("SUCCESS"),
      transactionCarries,
    });
    expect(await waitForAuthToSettle(AUTH, { hash: HASH, chain: c, sleep: noSleep })).toEqual({
      outcome: "succeeded",
      hash: HASH,
    });
    expect(transactionCarries).toHaveBeenCalledWith(HASH, AUTH);
  });

  it("does not report success from a reported hash that succeeded without the authorization", async () => {
    // A relayer's status may name some other successful transaction: with
    // the nonce never consumed, the authorization dies unused.
    const c = chain([{ ledger: 1_010, present: false }, { ledger: 1_021, present: false }], {
      transactionStatus: async () => "SUCCESS",
      transactionCarries: async () => false,
    });
    expect(await waitForAuthToSettle(AUTH, { hash: HASH, chain: c, sleep: noSleep })).toEqual({ outcome: "unused" });
  });

  it("reports the transaction that consumed the nonce, not a reported hash that does not carry it", async () => {
    const findTransaction = vi.fn(async () => "cd".repeat(32));
    const c = chain([{ ledger: 1_013, present: true, consumedAt: 1_012 }], {
      transactionStatus: async () => "SUCCESS",
      transactionCarries: async () => false,
      findTransaction,
    });
    expect(await waitForAuthToSettle(AUTH, { hash: HASH, chain: c, sleep: noSleep })).toEqual({
      outcome: "succeeded",
      hash: "cd".repeat(32),
    });
    expect(findTransaction).toHaveBeenCalledWith(AUTH, 1_012);
  });

  it("still reads the nonce on every attempt when the original transaction cannot be read", async () => {
    const transactionStatus = vi.fn(async () => {
      throw new Error("cannot parse result meta");
    });
    const c = chain([{ ledger: 1_010, present: false }, { ledger: 1_021, present: false }], { transactionStatus });
    expect(await waitForAuthToSettle(AUTH, { hash: HASH, chain: c, sleep: noSleep })).toEqual({ outcome: "unused" });
    expect(c.readNonce).toHaveBeenCalledTimes(2);
    expect(transactionStatus).toHaveBeenCalledTimes(2);
  });

  it("reports success, with the transaction that consumed the nonce, when another one used the authorization", async () => {
    const findTransaction = vi.fn(async () => "cd".repeat(32));
    const c = chain([{ ledger: 1_010, present: false }, { ledger: 1_013, present: true, consumedAt: 1_012 }], {
      findTransaction,
    });
    expect(await waitForAuthToSettle(AUTH, { hash: HASH, chain: c, sleep: noSleep })).toEqual({
      outcome: "succeeded",
      hash: "cd".repeat(32),
    });
    expect(findTransaction).toHaveBeenCalledWith(AUTH, 1_012);
  });

  it("still reports success when the consuming transaction is not found", async () => {
    const c = chain([{ ledger: 1_013, present: true, consumedAt: 1_012 }], {
      findTransaction: async () => {
        throw new Error("rpc down");
      },
    });
    expect(await waitForAuthToSettle(AUTH, { chain: c, sleep: noSleep })).toEqual({ outcome: "succeeded", hash: null });
  });

  it("reads again after a failed read", async () => {
    const c = chain([new Error("rpc down"), { ledger: 1_021, present: false }]);
    expect(await waitForAuthToSettle(AUTH, { chain: c, sleep: noSleep })).toEqual({ outcome: "unused" });
    expect(c.readNonce).toHaveBeenCalledTimes(2);
  });

  it("stops checking the original transaction once it is known to have failed", async () => {
    const transactionStatus = vi.fn(async () => "FAILED");
    const c = chain([{ ledger: 1_010, present: false }, { ledger: 1_021, present: false }], { transactionStatus });
    await waitForAuthToSettle(AUTH, { hash: HASH, chain: c, sleep: noSleep });
    expect(transactionStatus).toHaveBeenCalledTimes(1);
  });

  it("throws when the reads came too late to tell", async () => {
    const c = chain([{ ledger: 2_000, present: false }], { minTemporaryTtl: async () => 16 });
    const err = await waitForAuthToSettle(AUTH, { chain: c, sleep: noSleep }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthSettleUndetermined);
    // Ledger 2000 is past the expiration (1020): the authorization is dead.
    expect((err as AuthSettleUndetermined).expired).toBe(true);
  });

  it("throws when the chain cannot be read", async () => {
    const c = chain([new Error("rpc down")]);
    const err = await waitForAuthToSettle(AUTH, { chain: c, sleep: noSleep, maxAttempts: 3 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthSettleUndetermined);
    // No read succeeded, so nothing shows the authorization has expired.
    expect((err as AuthSettleUndetermined).expired).toBe(false);
    expect(c.readNonce).toHaveBeenCalledTimes(3);
  });
});

describe("pending authorization across a reload", () => {
  function memoryStore(): Storage {
    const m = new Map<string, string>();
    return {
      getItem: (k) => m.get(k) ?? null,
      setItem: (k, v) => void m.set(k, v),
      removeItem: (k) => void m.delete(k),
      clear: () => m.clear(),
      key: (i) => [...m.keys()][i] ?? null,
      get length() {
        return m.size;
      },
    };
  }

  const T0 = 1_700_000_000_000;
  const HOUR = 60 * 60 * 1000;

  it("keeps the authorization, its request and hash per account until cleared", () => {
    const store = memoryStore();
    stashPendingAuth("req1", AUTH, null, store, T0);
    expect(loadPendingAuth(ACCOUNT, store)).toEqual({ request: "req1", auth: AUTH, hash: null, createdAt: T0 });
    stashPendingAuth("req1", AUTH, HASH, store, T0 + HOUR);
    expect(loadPendingAuth(ACCOUNT, store)).toEqual({ request: "req1", auth: AUTH, hash: HASH, createdAt: T0 });
    expect(loadPendingAuth(OTHER, store)).toBeNull();
    clearPendingAuth({ ...AUTH, account: OTHER }, store);
    expect(loadPendingAuth(ACCOUNT, store)).not.toBeNull();
    clearPendingAuth(AUTH, store);
    expect(loadPendingAuth(ACCOUNT, store)).toBeNull();
  });

  it("keeps one pending authorization per account: another one neither replaces nor removes it", () => {
    const store = memoryStore();
    const later: SignedAuth = { ...AUTH, nonce: 43n };
    expect(stashPendingAuth("req1", AUTH, null, store, T0)).toBe(true);
    expect(stashPendingAuth("req2", later, null, store, T0 + HOUR)).toBe(false);
    clearPendingAuth(later, store);
    expect(loadPendingAuth(ACCOUNT, store)).toEqual({ request: "req1", auth: AUTH, hash: null, createdAt: T0 });
    expect(stashPendingAuth("req1", AUTH, HASH, store, T0 + HOUR)).toBe(true);

    clearPendingAuth(AUTH, store);
    expect(stashPendingAuth("req2", later, null, store, T0 + HOUR)).toBe(true);
    expect(loadPendingAuth(ACCOUNT, store)).toEqual({ request: "req2", auth: later, hash: null, createdAt: T0 + HOUR });
  });

  // passkey-sdk moves every un-namespaced `nido:` key on each page load
  // (moveLegacyNidoKeys): a record under such a key is gone after a reload.
  it("is still found after the page-load move of un-namespaced nido keys", () => {
    const data = new Map<string, string>();
    const store = {
      get length() { return data.size; },
      key: (i: number) => [...data.keys()][i] ?? null,
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
      clear: () => data.clear(),
    } as Storage;
    expect(stashPendingAuth("req1", AUTH, null, store, T0)).toBe(true);
    moveLegacyNidoKeys(store);
    expect(loadPendingAuth(ACCOUNT, store)).toEqual({ request: "req1", auth: AUTH, hash: null, createdAt: T0 });
  });

  it("treats a record without a creation time as old", () => {
    const store = memoryStore();
    store.setItem(
      pendingAuthKey(ACCOUNT),
      JSON.stringify({ request: "req1", account: ACCOUNT, nonce: "42", expirationLedger: 1_020, hash: null }),
    );
    expect(loadPendingAuth(ACCOUNT, store)?.createdAt).toBe(0);
  });

  describe("an authorization whose use could not be read", () => {
    it("keeps blocking while it may still be used, whatever the request or its age", () => {
      for (const sameRequest of [true, false]) {
        expect(undeterminedAuthReleases({ expired: false, sameRequest, createdAt: T0 }, T0 + 48 * HOUR)).toBe(false);
      }
    });

    it("lets another request through as soon as it has expired", () => {
      expect(undeterminedAuthReleases({ expired: true, sameRequest: false, createdAt: T0 }, T0)).toBe(true);
    });

    it("blocks the request it was made for until the record is over 24 hours old", () => {
      expect(PENDING_AUTH_MAX_AGE_MS).toBe(24 * HOUR);
      const same = { expired: true, sameRequest: true, createdAt: T0 };
      expect(undeterminedAuthReleases(same, T0 + HOUR)).toBe(false);
      expect(undeterminedAuthReleases(same, T0 + 24 * HOUR)).toBe(false);
      expect(undeterminedAuthReleases(same, T0 + 24 * HOUR + 1)).toBe(true);
    });
  });
});

describe("rpcSettleChain transactionCarries", () => {
  const serverWith = (res: { status: string; envelopeXdr?: xdr.TransactionEnvelope }) =>
    ({ getTransaction: vi.fn(async () => res) }) as unknown as rpc.Server;

  it("is true for a successful transaction that carries the authorization, also inside a fee bump", async () => {
    const tx = txAuthorizedBy(ACCOUNT, 42n, 1_020);
    expect(await rpcSettleChain(serverWith({ status: "SUCCESS", envelopeXdr: tx.toEnvelope() })).transactionCarries(HASH, AUTH)).toBe(true);
    const bump = TransactionBuilder.buildFeeBumpTransaction(SOURCE, "200", tx, Networks.TESTNET);
    expect(await rpcSettleChain(serverWith({ status: "SUCCESS", envelopeXdr: bump.toEnvelope() })).transactionCarries(HASH, AUTH)).toBe(true);
  });

  it("is false for a successful transaction with another nonce or account, and for a failed one", async () => {
    const otherNonce = txAuthorizedBy(ACCOUNT, 41n, 1_020).toEnvelope();
    const otherAccount = txAuthorizedBy(OTHER, 42n, 1_020).toEnvelope();
    const failed = txAuthorizedBy(ACCOUNT, 42n, 1_020).toEnvelope();
    expect(await rpcSettleChain(serverWith({ status: "SUCCESS", envelopeXdr: otherNonce })).transactionCarries(HASH, AUTH)).toBe(false);
    expect(await rpcSettleChain(serverWith({ status: "SUCCESS", envelopeXdr: otherAccount })).transactionCarries(HASH, AUTH)).toBe(false);
    expect(await rpcSettleChain(serverWith({ status: "FAILED", envelopeXdr: failed })).transactionCarries(HASH, AUTH)).toBe(false);
    expect(await rpcSettleChain(serverWith({ status: "NOT_FOUND" })).transactionCarries(HASH, AUTH)).toBe(false);
  });
});

describe("rpcSettleChain findTransaction", () => {
  type Listed = { ledger: number; status: string; txHash: string; envelopeXdr: xdr.TransactionEnvelope };
  const listed = (ledger: number, status: string, txHash: string, tx: { toEnvelope(): xdr.TransactionEnvelope }): Listed => ({
    ledger,
    status,
    txHash,
    envelopeXdr: tx.toEnvelope(),
  });
  /** A server whose `getTransactions` answers with `pages` in turn, then
   *  with empty pages. */
  function serverListing(...pages: Listed[][]) {
    const getTransactions = vi.fn(async (_req: unknown) => ({
      transactions: pages.shift() ?? [],
      cursor: "next",
    }));
    return { server: { getTransactions } as unknown as rpc.Server, getTransactions };
  }
  const matching = () => txAuthorizedBy(ACCOUNT, 42n, 1_020);

  it("finds the successful transaction in the ledger that carries the authorization", async () => {
    const { server, getTransactions } = serverListing([
      listed(1_015, "SUCCESS", "other-nonce", txAuthorizedBy(ACCOUNT, 41n, 1_020)),
      listed(1_015, "SUCCESS", "other-account", txAuthorizedBy(OTHER, 42n, 1_020)),
      listed(1_015, "SUCCESS", "match", matching()),
    ]);
    expect(await rpcSettleChain(server).findTransaction(AUTH, 1_015)).toBe("match");
    expect(getTransactions.mock.calls[0]![0]).toMatchObject({ startLedger: 1_015 });
  });

  it("finds it inside a fee-bump transaction", async () => {
    const bump = TransactionBuilder.buildFeeBumpTransaction(SOURCE, "200", matching(), Networks.TESTNET);
    const { server } = serverListing([listed(1_015, "SUCCESS", "bump", bump)]);
    expect(await rpcSettleChain(server).findTransaction(AUTH, 1_015)).toBe("bump");
  });

  it("skips a failed transaction that carries the authorization", async () => {
    const { server } = serverListing([
      listed(1_015, "FAILED", "failed", matching()),
      listed(1_015, "SUCCESS", "landed", matching()),
    ]);
    expect(await rpcSettleChain(server).findTransaction(AUTH, 1_015)).toBe("landed");
  });

  it("reads the next page of the same ledger", async () => {
    const { server, getTransactions } = serverListing(
      [listed(1_015, "SUCCESS", "other-nonce", txAuthorizedBy(ACCOUNT, 41n, 1_020))],
      [listed(1_015, "SUCCESS", "match", matching())],
    );
    expect(await rpcSettleChain(server).findTransaction(AUTH, 1_015)).toBe("match");
    expect(getTransactions.mock.calls[1]![0]).toMatchObject({ pagination: { cursor: "next" } });
  });

  it("is null once the listing passes the ledger, or ends, without a match", async () => {
    const past = serverListing([
      listed(1_015, "SUCCESS", "other-nonce", txAuthorizedBy(ACCOUNT, 41n, 1_020)),
      listed(1_016, "SUCCESS", "later-ledger", matching()),
    ]);
    expect(await rpcSettleChain(past.server).findTransaction(AUTH, 1_015)).toBeNull();
    const ended = serverListing([listed(1_015, "SUCCESS", "other-account", txAuthorizedBy(OTHER, 42n, 1_020))]);
    expect(await rpcSettleChain(ended.server).findTransaction(AUTH, 1_015)).toBeNull();
  });
});
