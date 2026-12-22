// packages/frontend/src/lib/signing/runSign.test.ts
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  path: "relayer" as "relayer" | "classic" | "fee-account",
  /** What the passkey prompt's PRF evaluation gives. */
  prf: new Uint8Array(32).fill(1) as Uint8Array | null,
  keyError: null as Error | null,
  /** What F's submit does, when not the default confirmed send. */
  feeSubmit: null as (() => Promise<unknown>) | null,
}));

vi.mock("../walletSign.js", () => ({
  signTransactionXdr: vi.fn(async (args: { fee?: { use(out: Uint8Array | null): void } }) => {
    args.fee?.use(h.prf);
    return "SIGNEDXDR";
  }),
}));
vi.mock("../submitPath", () => ({ submitPathFor: () => h.path }));
vi.mock("../feeAccount/account", () => ({
  enrolledFeeAccount: (account: string) => ({ account, passkey: "pk", record: { feeAccount: "GF", source: "prf-v1" } }),
  feePrfSalt: () => new Uint8Array([9]),
  feeKeypairFor: vi.fn((_fee: unknown, out: Uint8Array | null) => {
    if (h.keyError) throw h.keyError;
    return { publicKey: () => "GF", __prf: out };
  }),
}));
vi.mock("../feeAccount/submit", () => ({
  feeAccountInvocation: vi.fn((_tx: unknown, account: string, f: string) => ({ __fromF: f, account })),
  feeAccountSubmitAndPoll: vi.fn(async () => (h.feeSubmit ? h.feeSubmit() : { status: "PENDING", hash: "feehash" })),
}));
vi.mock("./submit", async (orig) => ({
  ...(await orig<typeof import("./submit")>()),
  relayerSubmitAndConfirm: vi.fn(async () => ({ hash: "dapphash" })),
}));
vi.mock("../primaryPasskeySigner", () => ({ signAndSubmit: vi.fn(async () => ({ hash: "ownhash" })) }));
vi.mock("./operationBuilders", () => ({ buildOperation: vi.fn(async () => ({ __op: true })) }));
vi.mock("./authSettle", () => ({
  signedAccountAuth: vi.fn((_tx: unknown, account: string) => ({ account, nonce: 7n, expirationLedger: 1_020 })),
}));
vi.mock("@stellar/stellar-sdk", async (orig) => {
  const real = await orig<any>();
  class TransactionBuilder extends real.TransactionBuilder {
    static fromXDR() {
      return { __tx: true };
    }
  }
  return { ...real, TransactionBuilder };
});

import { runSign } from "./runSign";
import { signTransactionXdr } from "../walletSign.js";
import { Account, Contract, Keypair, Networks, SorobanDataBuilder, TransactionBuilder, xdr, type rpc } from "@stellar/stellar-sdk";
import { classicSubmitAndPoll, relayerSubmitAndConfirm, signedAuthMayBeReused, submitOutcomeBlocksRetry } from "./submit";
import { signAndSubmit } from "../primaryPasskeySigner";
import { feeKeypairFor } from "../feeAccount/account";
import { feeAccountInvocation, feeAccountSubmitAndPoll } from "../feeAccount/submit";
const C1 = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";

const dappReq = {
  v: 1 as const, kind: "dapp-tx" as const, account: C1,
  operation: { type: "raw-xdr" as const, xdr: "RAW" },
  title: "t", submitMode: "return-to-dapp" as const,
  returnTarget: { type: "dapp" as const, origin: "https://x" },
};

describe("runSign", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.path = "relayer";
    h.prf = new Uint8Array(32).fill(1);
    h.keyError = null;
    h.feeSubmit = null;
  });
  it("own action: builds op, signs+submits, returns hash", async () => {
    const out = await runSign({
      v: 1, kind: "name-claim", account: C1,
      operation: { type: "register", name: "alice" },
      title: "t", submitMode: "relayer", returnTarget: { type: "route", url: "/x" },
    });
    expect(out).toEqual({ hash: "ownhash" });
  });
  it("dapp raw-xdr: signs then relayer-submits, returns hash", async () => {
    const out = await runSign({
      v: 1, kind: "dapp-tx", account: C1,
      operation: { type: "raw-xdr", xdr: "RAW" },
      title: "t", submitMode: "return-to-dapp",
      returnTarget: { type: "dapp", origin: "https://x" },
    }, { reviewedInvocationXdr: "TREE" });
    expect(out).toEqual({ hash: "dapphash" });
    expect(signTransactionXdr).toHaveBeenCalledWith(
      expect.objectContaining({ txXdr: "RAW", reviewedInvocationXdr: "TREE", signOnly: false }),
    );
  });
  it("dapp raw-xdr, sign-only: returns the signed XDR and submits nothing", async () => {
    const out = await runSign({
      v: 1, kind: "dapp-tx", account: C1,
      operation: { type: "raw-xdr", xdr: "RAW" },
      title: "t", submitMode: "sign-only",
      returnTarget: { type: "dapp", origin: "https://x" },
    }, { reviewedInvocationXdr: "TREE" });
    expect(out).toEqual({ signedXdr: "SIGNEDXDR" });
    expect(relayerSubmitAndConfirm).not.toHaveBeenCalled();
    expect(signTransactionXdr).toHaveBeenCalledWith(expect.objectContaining({ signOnly: true }));
  });
  it("dapp raw-xdr, sign-only: an account with a fee account uses no fee key", async () => {
    h.path = "fee-account";
    const out = await runSign({ ...dappReq, submitMode: "sign-only" }, { reviewedInvocationXdr: "TREE" });
    expect(out).toEqual({ signedXdr: "SIGNEDXDR" });
    const args = vi.mocked(signTransactionXdr).mock.calls[0]![0] as { fee?: unknown };
    expect(args.fee).toBeUndefined();
    expect(feeKeypairFor).not.toHaveBeenCalled();
    expect(feeAccountSubmitAndPoll).not.toHaveBeenCalled();
    expect(relayerSubmitAndConfirm).not.toHaveBeenCalled();
  });
  it("dapp raw-xdr: refuses to sign a transaction whose authorization wasn't reviewed", async () => {
    await expect(
      runSign({
        v: 1, kind: "dapp-tx", account: C1,
        operation: { type: "raw-xdr", xdr: "RAW" },
        title: "t", submitMode: "return-to-dapp",
        returnTarget: { type: "dapp", origin: "https://x" },
      }),
    ).rejects.toThrow(/wasn't reviewed/);
    expect(signTransactionXdr).not.toHaveBeenCalled();
  });

  it("dapp raw-xdr on the relayer path: signs for the relayer and asks no fee-account key", async () => {
    await runSign(dappReq, { reviewedInvocationXdr: "TREE" });
    expect(signTransactionXdr).toHaveBeenCalledWith(expect.objectContaining({ fee: undefined }));
    expect(feeAccountSubmitAndPoll).not.toHaveBeenCalled();
  });

  it("dapp raw-xdr on the fee-account path: the same prompt gives F's key, and F submits", async () => {
    h.path = "fee-account";
    const out = await runSign(dappReq, { reviewedInvocationXdr: "TREE" });
    expect(out).toEqual({ hash: "feehash" });
    const args = vi.mocked(signTransactionXdr).mock.calls[0]![0] as { fee?: { salt?: Uint8Array } };
    expect(args.fee?.salt).toEqual(new Uint8Array([9]));
    expect(vi.mocked(feeKeypairFor).mock.calls[0]![1]).toEqual(h.prf);
    expect(feeAccountInvocation).toHaveBeenCalledWith(expect.anything(), C1, "GF");
    expect(feeAccountSubmitAndPoll).toHaveBeenCalledWith(
      { __fromF: "GF", account: C1 },
      expect.objectContaining({ __prf: h.prf }),
      expect.objectContaining({ account: C1 }),
      expect.anything(),
    );
    expect(relayerSubmitAndConfirm).not.toHaveBeenCalled();
  });

  it("dapp raw-xdr on the fee-account path: sends nothing when F's key is not here", async () => {
    h.path = "fee-account";
    h.keyError = new Error("This passkey gave no key for your Nido's fee account here, so nothing was sent.");
    await expect(runSign(dappReq, { reviewedInvocationXdr: "TREE" })).rejects.toThrow(/nothing was sent/);
    expect(feeAccountSubmitAndPoll).not.toHaveBeenCalled();
    expect(relayerSubmitAndConfirm).not.toHaveBeenCalled();
  });

  // The double-approve sequence: F's transaction is accepted, reading its
  // result fails, and the user would approve again. The first may still land,
  // so the page's retry decision must refuse the second approval.
  it("dapp raw-xdr on the fee-account path: an accepted submit whose result can't be read blocks a second approval", async () => {
    h.path = "fee-account";
    const HASH = "cd".repeat(32);
    const f = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9));
    const fromF = new TransactionBuilder(new Account(f.publicKey(), "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
      .addOperation(new Contract(C1).call("noop"))
      .setTimeout(0)
      .build();
    const sent: string[] = [];
    const server = {
      simulateTransaction: async () => ({
        _parsed: true,
        latestLedger: 1,
        minResourceFee: "100",
        transactionData: new SorobanDataBuilder(),
        result: { auth: [], retval: xdr.ScVal.scvVoid() },
        events: [],
      }),
      sendTransaction: async () => {
        sent.push(HASH);
        return { status: "PENDING", hash: HASH };
      },
      getTransaction: async () => {
        throw new TypeError("Failed to fetch");
      },
    } as unknown as rpc.Server;
    h.feeSubmit = () => classicSubmitAndPoll(fromF, f, server);

    const err = await runSign(dappReq, { reviewedInvocationXdr: "TREE" }).catch((e: unknown) => e);
    expect(sent).toEqual([HASH]);
    expect((err as { name: string }).name).toBe("SubmitOutcomeUnknown");
    expect((err as { details: { hash: string } }).details.hash).toBe(HASH);
    expect(submitOutcomeBlocksRetry(err)).toBe(true);
  });

  it("dapp raw-xdr on the fee-account path: a failure before anything is sent leaves approval open", async () => {
    h.path = "fee-account";
    h.keyError = new Error("This passkey gave no key for your Nido's fee account here, so nothing was sent.");
    const err = await runSign(dappReq, { reviewedInvocationXdr: "TREE" }).catch((e: unknown) => e);
    expect(feeAccountSubmitAndPoll).not.toHaveBeenCalled();
    expect(submitOutcomeBlocksRetry(err)).toBe(false);
  });

  // A failed submit waits for the signed authorization to die before the page
  // allows another approval, so the page must learn it before anything is sent.
  it("dapp raw-xdr: hands onSigned to signTransactionXdr, which calls it before the signed authorization is sent", async () => {
    // signTransactionXdr's own test (walletSignExpiry.test.ts) shows the
    // call comes before the enforce simulation, the first request to carry it.
    const onSigned = vi.fn();
    await runSign(dappReq, { reviewedInvocationXdr: "TREE", onSigned });
    expect(vi.mocked(signTransactionXdr).mock.calls[0]![0]).toEqual(
      expect.objectContaining({ onSigned, signOnly: false }),
    );
    expect(onSigned).not.toHaveBeenCalled();
  });

  it("dapp raw-xdr, sign-only: nothing is submitted, so no onSigned is handed on", async () => {
    const onSigned = vi.fn();
    await runSign({ ...dappReq, submitMode: "sign-only" }, { reviewedInvocationXdr: "TREE", onSigned });
    expect((vi.mocked(signTransactionXdr).mock.calls[0]![0] as { onSigned?: unknown }).onSigned).toBeUndefined();
    expect(onSigned).not.toHaveBeenCalled();
  });

  it("own action: hands onSigned to signAndSubmit", async () => {
    const onSigned = vi.fn();
    await runSign(
      {
        v: 1, kind: "name-claim", account: C1,
        operation: { type: "register", name: "alice" },
        title: "t", submitMode: "relayer", returnTarget: { type: "route", url: "/x" },
      },
      { onSigned },
    );
    expect(vi.mocked(signAndSubmit).mock.calls[0]![0]).toEqual(expect.objectContaining({ onSigned }));
  });

  it("dapp raw-xdr on the fee-account path: a transaction that failed on the ledger leaves the signed authorization reusable", async () => {
    h.path = "fee-account";
    const HASH = "ef".repeat(32);
    const f = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9));
    const fromF = new TransactionBuilder(new Account(f.publicKey(), "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
      .addOperation(new Contract(C1).call("noop"))
      .setTimeout(0)
      .build();
    const server = {
      simulateTransaction: async () => ({
        _parsed: true,
        latestLedger: 1,
        minResourceFee: "100",
        transactionData: new SorobanDataBuilder(),
        result: { auth: [], retval: xdr.ScVal.scvVoid() },
        events: [],
      }),
      sendTransaction: async () => ({ status: "PENDING", hash: HASH }),
      getTransaction: async () => ({ status: "FAILED" }),
    } as unknown as rpc.Server;
    h.feeSubmit = () => classicSubmitAndPoll(fromF, f, server);

    const err = await runSign(dappReq, { reviewedInvocationXdr: "TREE" }).catch((e: unknown) => e);
    expect((err as { name: string }).name).toBe("SubmitFailed");
    expect((err as { details: { hash: string } }).details.hash).toBe(HASH);
    expect(submitOutcomeBlocksRetry(err)).toBe(false);
    expect(signedAuthMayBeReused(err)).toBe(true);
  });
});
