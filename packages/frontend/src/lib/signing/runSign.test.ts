// packages/frontend/src/lib/signing/runSign.test.ts
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  path: "relayer" as "relayer" | "classic" | "fee-account",
  /** What the passkey prompt's PRF evaluation gives. */
  prf: new Uint8Array(32).fill(1) as Uint8Array | null,
  keyError: null as Error | null,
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
  feeAccountSubmitAndPoll: vi.fn(async () => ({ status: "PENDING", hash: "feehash" })),
}));
vi.mock("./submit", () => ({ relayerSubmitAndConfirm: vi.fn(async () => ({ hash: "dapphash" })) }));
vi.mock("../primaryPasskeySigner", () => ({ signAndSubmit: vi.fn(async () => ({ hash: "ownhash" })) }));
vi.mock("./operationBuilders", () => ({ buildOperation: vi.fn(async () => ({ __op: true })) }));
vi.mock("@stellar/stellar-sdk", async (orig) => {
  const real = await orig<any>();
  return { ...real, TransactionBuilder: { ...real.TransactionBuilder, fromXDR: () => ({ __tx: true }) } };
});

import { runSign } from "./runSign";
import { signTransactionXdr } from "../walletSign.js";
import { relayerSubmitAndConfirm } from "./submit";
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
      expect.objectContaining({ txXdr: "RAW", reviewedInvocationXdr: "TREE" }),
    );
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
    expect(signTransactionXdr).toHaveBeenCalledWith(expect.objectContaining({ path: "relayer", fee: undefined }));
    expect(feeAccountSubmitAndPoll).not.toHaveBeenCalled();
  });

  it("dapp raw-xdr on the fee-account path: the same prompt gives F's key, and F submits", async () => {
    h.path = "fee-account";
    const out = await runSign(dappReq, { reviewedInvocationXdr: "TREE" });
    expect(out).toEqual({ hash: "feehash" });
    const args = vi.mocked(signTransactionXdr).mock.calls[0]![0] as { path: string; fee?: { salt?: Uint8Array } };
    expect(args.path).toBe("fee-account");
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
});
