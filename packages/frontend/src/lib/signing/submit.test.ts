import { describe, it, expect, vi, afterEach } from "vitest";
import { SubmitFailed, SubmitOutcomeUnknown, classicSubmitAndPoll, relayerSubmitAndConfirm, signedAuthMayBeReused, submitOutcomeBlocksRetry } from "./submit";
import { RelayerError, relayerOutcomeBlocksRetry } from "../relayerClient";
import {
  TransactionBuilder,
  Networks,
  Account,
  Operation,
  Address,
  Keypair,
  SorobanDataBuilder,
  nativeToScVal,
  xdr,
  type Transaction,
  type rpc,
} from "@stellar/stellar-sdk";

afterEach(() => vi.restoreAllMocks());

// Minimal single-op invoke tx so extractFuncAndAuth() succeeds.
function fakeSignedTx(opts: { fee?: string; resourceFee?: string; maxLedger?: number } = {}) {
  const src = new Account(
    "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    "1",
  );
  const op = Operation.invokeHostFunction({
    func: xdr.HostFunction.hostFunctionTypeInvokeContract(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(
          "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
        ).toScAddress(),
        functionName: "noop",
        args: [nativeToScVal(1, { type: "u32" })],
      }),
    ),
    auth: [],
  });
  const builder = new TransactionBuilder(src, {
    fee: opts.fee ?? "100",
    networkPassphrase: Networks.TESTNET,
  });
  if (opts.resourceFee) builder.setSorobanData(new SorobanDataBuilder().setResourceFee(opts.resourceFee).build());
  if (opts.maxLedger !== undefined) builder.setLedgerbounds(0, opts.maxLedger);
  return builder.addOperation(op).setTimeout(0).build();
}

describe("relayerSubmitAndConfirm", () => {
  it("submits {func,auth} and resolves the confirmed hash", async () => {
    const calls: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: unknown, init: { body: string }) => {
        calls.push(JSON.parse(init.body));
        const body =
          calls.length === 1
            ? {
                data: {
                  transactionId: "tx1",
                  hash: null,
                  status: "submitted",
                },
              }
            : {
                data: {
                  transactionId: "tx1",
                  hash: "abc123",
                  status: "confirmed",
                },
              };
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    const out = await relayerSubmitAndConfirm(fakeSignedTx(), {
      baseUrl: "https://relay.test",
    });
    expect(out).toEqual({ hash: "abc123" });
    const firstCall = calls[0] as { params: { func: string; auth: string[] } };
    expect(firstCall.params).toHaveProperty("func");
    expect(firstCall.params).toHaveProperty("auth");
  });
});

// Once the signed authorization has been POSTed, the relayer may already hold a
// usable authorization — so any failure past that point leaves the payment's
// outcome unknown. A fresh-payment retry (which signs a new authorization) must
// be blocked regardless of what the relayer did or did not say, because a
// malicious or faulty relayer can produce exactly these failures after
// accepting the authorization. The contract: such failures surface as a
// RelayerError whose code makes relayerOutcomeBlocksRetry() return true.
describe("relayerSubmitAndConfirm — post-send failures leave the outcome uncertain", () => {
  async function run(fetchImpl: (body: string) => Response | Promise<Response>) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: unknown, init: { body: string }) => fetchImpl(init.body)),
    );
    return relayerSubmitAndConfirm(fakeSignedTx(), { baseUrl: "https://relay.test" }).catch(
      (e) => e as unknown,
    );
  }

  function assertBlocksRetry(err: unknown) {
    expect(err).toBeInstanceOf(RelayerError);
    // A plain-payment retry (no trusted on-chain reconciliation) stays blocked.
    expect(relayerOutcomeBlocksRetry((err as RelayerError).code)).toBe(true);
  }

  it("a relayer-reported failure after acceptance blocks retry whatever code it carries", async () => {
    // A relayer that received the authorization can still answer success:false
    // with an innocuous-looking code; that must not be taken as proof of a safe
    // non-event.
    const err = await run(
      () =>
        new Response(
          JSON.stringify({ success: false, data: { code: "RATE_LIMITED" }, error: "slow down" }),
          { status: 200 },
        ),
    );
    assertBlocksRetry(err);
  });

  it("a 200 with no transaction id blocks retry (acceptance without a handle)", async () => {
    const err = await run(
      () =>
        new Response(JSON.stringify({ data: { transactionId: null, hash: null, status: "pending" } }), {
          status: 200,
        }),
    );
    assertBlocksRetry(err);
  });

  it("a connection loss after sending blocks retry", async () => {
    const err = await run(() => {
      throw new TypeError("Failed to fetch");
    });
    assertBlocksRetry(err);
  });

  it("a non-JSON response after sending blocks retry", async () => {
    const err = await run(() => new Response("<html>502 Bad Gateway</html>", { status: 502 }));
    assertBlocksRetry(err);
  });

  it("a trusted-reconcile caller may still proceed past the same failure", async () => {
    // Name claims re-check the registry themselves, so they are allowed to tell
    // a real failure from a false one and retry.
    const err = await run(
      () =>
        new Response(
          JSON.stringify({ success: false, data: { code: "RATE_LIMITED" }, error: "slow down" }),
          { status: 200 },
        ),
    );
    expect(err).toBeInstanceOf(RelayerError);
    expect(relayerOutcomeBlocksRetry((err as RelayerError).code, true)).toBe(false);
  });
});

// The relayer answers POOL_CAPACITY when every channel account is busy: it sent
// nothing. Resending the SAME signed authorization is safe (its nonce lands at
// most once), so the wallet resends it a few times before giving up.
describe("relayerSubmitAndConfirm: channels busy", () => {
  const busy = () =>
    new Response(
      JSON.stringify({
        success: false,
        error: "Too many transactions queued. Please try again later",
        data: { code: "POOL_CAPACITY", details: { reason: "all_channels_busy_or_claim_contention" } },
      }),
      { status: 429 },
    );

  it("resends the same authorization after POOL_CAPACITY and lands it", async () => {
    const bodies: string[] = [];
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: unknown, init: { body: string }) => {
        bodies.push(init.body);
        n++;
        if (n <= 2) return busy();
        return new Response(
          JSON.stringify({ data: { transactionId: "tx1", hash: n === 3 ? null : "abc", status: n === 3 ? "submitted" : "confirmed" } }),
          { status: 200 },
        );
      }),
    );
    const waits: number[] = [];
    const out = await relayerSubmitAndConfirm(fakeSignedTx(), {
      baseUrl: "https://relay.test",
      sleep: async (ms) => void waits.push(ms),
    });
    expect(out).toEqual({ hash: "abc" });
    expect(waits).toEqual([4_000, 8_000]);
    // Three submissions of byte-identical {func, auth}, then the poll.
    expect(bodies.slice(0, 3).every((b) => b === bodies[0])).toBe(true);
  });

  it("gives up after its resends, as an uncertain outcome", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => busy()));
    const err = await relayerSubmitAndConfirm(fakeSignedTx(), {
      baseUrl: "https://relay.test",
      sleep: async () => {},
    }).catch((e) => e);
    expect(err).toBeInstanceOf(RelayerError);
    expect((err as RelayerError).code).toBe("SUBMIT_UNKNOWN");
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(4);
  });

  it("does not resend on any other refusal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ success: false, error: "bad", data: { code: "INVALID_PARAMS" } }), { status: 400 })),
    );
    await relayerSubmitAndConfirm(fakeSignedTx(), { baseUrl: "https://relay.test", sleep: async () => {} }).catch(() => {});
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });
});

describe("classicSubmitAndPoll: sequence numbers", () => {
  function server() {
    const sent: Transaction[] = [];
    return {
      sent,
      simulateTransaction: async () => ({
        _parsed: true,
        latestLedger: 1,
        minResourceFee: "5000",
        transactionData: new SorobanDataBuilder().setResourceFee("5000"),
        result: { auth: [], retval: xdr.ScVal.scvVoid() },
        events: [],
      }),
      sendTransaction: async (tx: Transaction) => {
        sent.push(tx);
        return { status: "PENDING", hash: `h${sent.length}` };
      },
      getTransaction: async () => ({ status: "SUCCESS" }),
    };
  }

  it("never reuses a sequence number a stale read handed back, and signs what it sends", async () => {
    const submitter = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9));
    const s = server();
    // Both built from the same read (sequence 1 -> sends 2), as when the
    // second read reaches an RPC node that hasn't seen the first transaction.
    await classicSubmitAndPoll(fakeSignedTx(), submitter, s as unknown as rpc.Server);
    await classicSubmitAndPoll(fakeSignedTx(), submitter, s as unknown as rpc.Server);
    expect(s.sent.map((t) => t.sequence)).toEqual(["2", "3"]);
    const second = s.sent[1]!;
    // Signed after the sequence moved: one signature, by the submitter.
    // ed25519 signatures are deterministic, so the expected one can be made here.
    expect(second.signatures.map((sig) => sig.toXDR("base64"))).toEqual([
      submitter.signDecorated(second.hash()).toXDR("base64"),
    ]);
  });

  it("keeps a sequence number that is already past the last one sent", async () => {
    const submitter = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 10));
    const s = server();
    await classicSubmitAndPoll(fakeSignedTx(), submitter, s as unknown as rpc.Server);
    const later = TransactionBuilder.cloneFrom(fakeSignedTx(), { fee: "100", networkPassphrase: Networks.TESTNET }).build();
    const ahead = new (later.constructor as typeof Transaction)(
      xdr.TransactionEnvelope.envelopeTypeTx(
        new xdr.TransactionV1Envelope({
          tx: new xdr.Transaction({ ...xdr.expectUnionVariant(later.toEnvelope(), "envelopeTypeTx").v1.tx, seqNum: 7n }),
          signatures: [],
        }),
      ),
      Networks.TESTNET,
    );
    await classicSubmitAndPoll(ahead, submitter, s as unknown as rpc.Server);
    expect(s.sent.map((t) => t.sequence)).toEqual(["2", "7"]);
  });
});

describe("classicSubmitAndPoll: checking the refitted fee", () => {
  const submitter = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 5));

  /** A stub RPC whose enforce-mode simulation prices resources at `resourceFee`. */
  function server(resourceFee: string) {
    const sent: Transaction[] = [];
    return {
      sent,
      simulateTransaction: async () => ({
        _parsed: true,
        latestLedger: 1,
        minResourceFee: resourceFee,
        transactionData: new SorobanDataBuilder().setResourceFee(resourceFee),
        result: { auth: [], retval: xdr.ScVal.scvVoid() },
        events: [],
      }),
      sendTransaction: async (tx: Transaction) => {
        sent.push(tx);
        return { status: "PENDING", hash: "h" };
      },
      getTransaction: async () => ({ status: "SUCCESS" }),
    };
  }

  it("passes the fee as refitted, not as built, and sends when the check allows it", async () => {
    const s = server("5000");
    const seen: bigint[] = [];
    await classicSubmitAndPoll(fakeSignedTx(), submitter, s as unknown as rpc.Server, (fee) => seen.push(fee));
    expect(s.sent).toHaveLength(1);
    expect(seen).toEqual([BigInt(s.sent[0]!.fee)]);
    expect(seen[0]).toBe(5100n);
  });

  it("replaces the built resource fee with the re-simulated one, counting it once", async () => {
    // 100000 inclusion + 4000 resource, re-simulated at 5000.
    const built = fakeSignedTx({ fee: "100000", resourceFee: "4000" });
    expect(built.fee).toBe("104000");
    const s = server("5000");
    await classicSubmitAndPoll(built, submitter, s as unknown as rpc.Server);
    expect(s.sent[0]!.fee).toBe("105000");
  });

  it("signs and sends nothing when the check refuses the fee", async () => {
    const s = server("5000");
    await expect(
      classicSubmitAndPoll(fakeSignedTx(), submitter, s as unknown as rpc.Server, () => {
        throw new Error("too high");
      }),
    ).rejects.toThrow("too high");
    expect(s.sent).toEqual([]);
  });

  it("sends the refitted transaction when no check is given", async () => {
    const s = server("5000");
    await classicSubmitAndPoll(fakeSignedTx(), submitter, s as unknown as rpc.Server);
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]!.fee).toBe("5100");
  });
});

describe("classicSubmitAndPoll: send hooks", () => {
  const submitter = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 5));
  function server(send: { status: string; hash: string } = { status: "PENDING", hash: "netHash" }) {
    const events: string[] = [];
    return {
      events,
      simulateTransaction: async () => ({
        _parsed: true,
        latestLedger: 1,
        minResourceFee: "5000",
        transactionData: new SorobanDataBuilder().setResourceFee("5000"),
        result: { auth: [], retval: xdr.ScVal.scvVoid() },
        events: [],
      }),
      sendTransaction: async (tx: Transaction) => {
        events.push(`send:${Buffer.from(tx.hash()).toString("hex")}`);
        return send;
      },
      getTransaction: async () => (events.push("poll"), { status: "SUCCESS" }),
    };
  }

  it("hands beforeSend the signed transaction's hash first, and tells onSent once the network accepted it", async () => {
    const s = server();
    await classicSubmitAndPoll(fakeSignedTx(), submitter, s as unknown as rpc.Server, undefined, {
      beforeSend: async (hash) => void s.events.push(`before:${hash}`),
      onSent: (hash) => void s.events.push(`sent:${hash}`),
    });
    const sentHash = s.events[1]!.slice("send:".length);
    expect(s.events).toEqual([`before:${sentHash}`, `send:${sentHash}`, "sent:netHash", "poll"]);
  });

  it("sends nothing when beforeSend rejects", async () => {
    const s = server();
    await expect(
      classicSubmitAndPoll(fakeSignedTx(), submitter, s as unknown as rpc.Server, undefined, {
        beforeSend: async () => Promise.reject(new Error("no ack")),
      }),
    ).rejects.toThrow("no ack");
    expect(s.events).toEqual([]);
  });

  it("keeps the transaction's ledger bound through the refit and a sequence bump", async () => {
    const s = server();
    const sent: Transaction[] = [];
    const send = s.sendTransaction;
    s.sendTransaction = async (tx: Transaction) => (sent.push(tx), send(tx));
    // The second send reuses the sequence the first one took, so it is bumped.
    await classicSubmitAndPoll(fakeSignedTx({ maxLedger: 5_000 }), submitter, s as unknown as rpc.Server);
    await classicSubmitAndPoll(fakeSignedTx({ maxLedger: 5_000 }), submitter, s as unknown as rpc.Server);
    expect(sent).toHaveLength(2);
    expect(BigInt(sent[1]!.sequence)).toBeGreaterThan(BigInt(sent[0]!.sequence));
    for (const tx of sent) expect(tx.ledgerBounds).toEqual({ minLedger: 0, maxLedger: 5_000 });
  });

  it("does not tell onSent about a transaction the network refused", async () => {
    const s = server({ status: "TRY_AGAIN_LATER", hash: "netHash" });
    const onSent = vi.fn();
    await expect(classicSubmitAndPoll(fakeSignedTx(), submitter, s as unknown as rpc.Server, undefined, { onSent })).rejects.toThrow(
      /TRY_AGAIN_LATER/,
    );
    expect(onSent).not.toHaveBeenCalled();
  });
});

// Once sendTransaction answers PENDING the network holds the signed
// transaction: without a result read from the chain it may still land, and a
// second approval would sign a new nonce and run the action twice.
describe("classicSubmitAndPoll: an accepted transaction whose result can't be read", () => {
  const submitter = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 5));
  const HASH = "ab".repeat(32);

  function server(opts: { send?: string; poll: () => Promise<{ status: string }> }) {
    return {
      simulateTransaction: async () => ({
        _parsed: true,
        latestLedger: 1,
        minResourceFee: "100",
        transactionData: new SorobanDataBuilder(),
        result: { auth: [], retval: xdr.ScVal.scvVoid() },
        events: [],
      }),
      sendTransaction: async () => ({ status: opts.send ?? "PENDING", hash: HASH }),
      getTransaction: opts.poll,
    } as unknown as rpc.Server;
  }

  afterEach(() => vi.useRealTimers());

  it("throws SubmitOutcomeUnknown with the hash when polling ends still NOT_FOUND", async () => {
    vi.useFakeTimers();
    const poll = vi.fn(async () => ({ status: "NOT_FOUND" }));
    const run = classicSubmitAndPoll(fakeSignedTx(), submitter, server({ poll })).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(60_000);
    const err = await run;
    expect(err).toBeInstanceOf(SubmitOutcomeUnknown);
    expect((err as SubmitOutcomeUnknown).name).toBe("SubmitOutcomeUnknown");
    expect((err as SubmitOutcomeUnknown).details.hash).toBe(HASH);
    expect(poll.mock.calls.length).toBeGreaterThan(1);
    expect(submitOutcomeBlocksRetry(err)).toBe(true);
  });

  it("throws SubmitOutcomeUnknown with the hash when a poll request fails", async () => {
    const err = await classicSubmitAndPoll(
      fakeSignedTx(),
      submitter,
      server({
        poll: async () => {
          throw new TypeError("Failed to fetch");
        },
      }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubmitOutcomeUnknown);
    expect((err as SubmitOutcomeUnknown).details.hash).toBe(HASH);
    // Blocks a second approval, for a name claim too.
    expect(submitOutcomeBlocksRetry(err)).toBe(true);
    expect(submitOutcomeBlocksRetry(err, true)).toBe(true);
  });

  it("throws SubmitOutcomeUnknown with the sent transaction's hash when the send request itself fails", async () => {
    // The node may have taken the transaction before the answer was lost.
    const handed: Transaction[] = [];
    const poll = vi.fn(async () => ({ status: "SUCCESS" }));
    const s = {
      ...server({ poll }),
      sendTransaction: async (tx: Transaction) => {
        handed.push(tx);
        throw new TypeError("Failed to fetch");
      },
    } as unknown as rpc.Server;
    const err = await classicSubmitAndPoll(fakeSignedTx(), submitter, s).catch((e: unknown) => e);
    expect(handed).toHaveLength(1);
    expect(err).toBeInstanceOf(SubmitOutcomeUnknown);
    expect((err as SubmitOutcomeUnknown).details.hash).toBe(Buffer.from(handed[0]!.hash()).toString("hex"));
    expect((err as SubmitOutcomeUnknown).details.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(submitOutcomeBlocksRetry(err)).toBe(true);
    expect(submitOutcomeBlocksRetry(err, true)).toBe(true);
    expect(poll).not.toHaveBeenCalled();
  });

  it("a transaction that failed on-chain is SubmitFailed: its signed authorization may still be reused", async () => {
    const err = await classicSubmitAndPoll(
      fakeSignedTx(),
      submitter,
      server({ poll: async () => ({ status: "FAILED" }) }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubmitFailed);
    expect(err).not.toBeInstanceOf(SubmitOutcomeUnknown);
    expect((err as Error).message).toBe(`Tx ${HASH} FAILED`);
    expect((err as SubmitFailed).details.hash).toBe(HASH);
    // Not an unknown outcome, but not safe to approve again at once either.
    expect(submitOutcomeBlocksRetry(err)).toBe(false);
    expect(signedAuthMayBeReused(err)).toBe(true);
  });

  it.each(["ERROR", "DUPLICATE", "TRY_AGAIN_LATER"])("a submit answered %s is a plain error and is never polled", async (send) => {
    const poll = vi.fn(async () => ({ status: "SUCCESS" }));
    const err = await classicSubmitAndPoll(fakeSignedTx(), submitter, server({ send, poll })).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(SubmitOutcomeUnknown);
    expect(submitOutcomeBlocksRetry(err)).toBe(false);
    expect(poll).not.toHaveBeenCalled();
  });
});

describe("submitOutcomeBlocksRetry", () => {
  it("decides a RelayerError as relayerOutcomeBlocksRetry does", () => {
    expect(submitOutcomeBlocksRetry(new RelayerError("x", "WAIT_TIMEOUT"), true)).toBe(true);
    expect(submitOutcomeBlocksRetry(new RelayerError("x", "SUBMIT_UNKNOWN"))).toBe(true);
    expect(submitOutcomeBlocksRetry(new RelayerError("x", "SUBMIT_UNKNOWN"), true)).toBe(false);
    expect(submitOutcomeBlocksRetry(new RelayerError("x", "INVALID_PARAMS"))).toBe(false);
  });

  it("a relayer result that failed on-chain or is unknown always leaves the signed authorization reusable", () => {
    for (const code of ["ONCHAIN_FAILED", "SUBMIT_UNKNOWN", "WAIT_TIMEOUT"]) {
      expect(signedAuthMayBeReused(new RelayerError("x", code))).toBe(true);
    }
    expect(signedAuthMayBeReused(new RelayerError("x", "INVALID_PARAMS"))).toBe(false);
    expect(signedAuthMayBeReused(new Error("refused before sending"))).toBe(false);
  });

  it("does not block on an error raised before anything was sent", () => {
    expect(submitOutcomeBlocksRetry(new Error("Final simulation failed: boom"))).toBe(false);
    expect(submitOutcomeBlocksRetry("cancelled")).toBe(false);
    expect(submitOutcomeBlocksRetry(null)).toBe(false);
  });
});
