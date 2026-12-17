import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  Account,
  Contract,
  Keypair,
  Networks,
  SorobanDataBuilder,
  StrKey,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  xdr,
  type rpc,
} from "@stellar/stellar-sdk";
import { feeAccount } from "@nidohq/passkey-sdk";

const h = vi.hoisted(() => ({
  submitted: [] as { fn: string; sequence: string; signer: string }[],
  ledger: 1000,
  /** What the enforce-mode refit adds to an action's fee. */
  refitExtra: 0n,
  /** What it adds to a refill's fee. */
  refillExtra: 0n,
}));

vi.mock("../signing/submit", () => ({
  classicSubmitAndPoll: async (tx: Transaction, kp: Keypair, _server: unknown, checkFee?: (fee: bigint) => void) => {
    const fn = fnOf(tx);
    checkFee?.(BigInt(tx.fee) + (fn === "refill" ? h.refillExtra : h.refitExtra));
    h.submitted.push({ fn, sequence: tx.sequence, signer: kp.publicKey() });
    return { status: "PENDING", hash: "h" };
  },
}));
vi.mock("../network", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  NETWORK_NAME: "testnet",
  NETWORK_PASSPHRASE: Networks.TESTNET,
  latestLedgerSequence: async () => h.ledger,
}));

import {
  FeeAccountTooLow,
  FeeBudgetEnded,
  FeeRefillFailed,
  FeeTooHigh,
  feeAccountCovers,
  feeAccountSubmitAndPoll,
  withSequence,
} from "./submit";
import type { EnrolledFeeAccount } from "./account";
import { FEE_ACCOUNT_INCLUSION_FEE, FEE_ACCOUNT_RESERVE, REFILL_HEADROOM } from "./config";

function fnOf(tx: Transaction): string {
  const op = tx.operations[0] as unknown as { func: xdr.HostFunction };
  return xdr.expectUnionVariant(op.func, "hostFunctionTypeInvokeContract").invokeContract.functionName.toString();
}

const XLM = 10_000_000n;
const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 7));
const kp = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9));
const F = kp.publicKey();
const fee: EnrolledFeeAccount = {
  account: ACCOUNT,
  passkey: "ab".repeat(32),
  record: { v: 1, feeAccount: F, source: "prf-v1", index: 0 },
};

const config: feeAccount.BudgetConfig = {
  treasury: ACCOUNT,
  token: StrKey.encodeContract(Buffer.alloc(32, 2)),
  fee: F,
  executor: F,
  cap: 50n * XLM,
  low: 2n * XLM,
  target: 5n * XLM,
  expires: 5000,
};

/** A stub RPC: F's balances in the order they are read, its entry, its sequence. */
function server(opts: {
  balances: bigint[];
  spent?: bigint;
  closed?: boolean;
  sequence?: string;
  /** The refill's simulation error, when the account cannot fund it. */
  refillError?: string;
}) {
  const balances = [...opts.balances];
  const status = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("config"), val: feeAccount.configToScVal(config) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("closed"), val: xdr.ScVal.scvBool(opts.closed ?? false) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("spent"), val: nativeToScVal(opts.spent ?? 0n, { type: "i128" }) }),
  ]);
  const success = (retval: xdr.ScVal) => ({
    _parsed: true,
    latestLedger: h.ledger,
    minResourceFee: "100",
    transactionData: new SorobanDataBuilder(),
    result: { auth: [], retval },
    events: [],
  });
  return {
    getAccount: async (id: string) => new Account(id, opts.sequence ?? "500"),
    simulateTransaction: async (tx: Transaction) => {
      const fn = fnOf(tx);
      if (fn === "balance") return success(nativeToScVal(balances.shift()!, { type: "i128" }));
      if (fn === "status") return success(status);
      if (fn === "refill" && opts.refillError) return { _parsed: true, latestLedger: h.ledger, error: opts.refillError };
      return success(xdr.ScVal.scvVoid());
    },
  } as unknown as rpc.Server;
}

/** What the account signed: a call built from F at the sequence it had then. */
function signedTx(totalFee: bigint, sequence = "500"): Transaction {
  return new TransactionBuilder(new Account(F, sequence), {
    fee: totalFee.toString(),
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(new Contract(StrKey.encodeContract(Buffer.alloc(32, 3))).call("transfer"))
    .setTimeout(0)
    .build();
}

beforeEach(() => {
  h.submitted = [];
  h.ledger = 1000;
  h.refitExtra = 0n;
  h.refillExtra = 0n;
});

describe("feeAccountSubmitAndPoll", () => {
  it("submits straight from F when it is at or above low", async () => {
    await feeAccountSubmitAndPoll(signedTx(XLM / 10n), kp, fee, server({ balances: [3n * XLM] }));
    expect(h.submitted).toEqual([{ fn: "transfer", sequence: "501", signer: F }]);
  });

  it("refills F first when it is below low, then submits at F's next sequence", async () => {
    // The refill moved F's sequence on: the signed call is moved past it.
    await feeAccountSubmitAndPoll(
      signedTx(XLM / 10n),
      kp,
      fee,
      server({ balances: [XLM + XLM / 2n, 5n * XLM], sequence: "501" }),
    );
    expect(h.submitted.map((s) => s.fn)).toEqual(["refill", "transfer"]);
    expect(h.submitted[1]).toEqual({ fn: "transfer", sequence: "502", signer: F });
  });

  const ENDED = [
    ["closed", { closed: true }, 1000],
    ["expired", {}, 5001],
    ["cap-spent", { spent: 50n * XLM }, 1000],
  ] as const;

  it.each(ENDED)("sends without a refill when the entry is %s and the fee fits", async (_reason, entry, ledger) => {
    h.ledger = ledger;
    await feeAccountSubmitAndPoll(
      signedTx(XLM / 20n),
      kp,
      fee,
      server({ balances: [XLM + (XLM * 9n) / 10n], ...entry }),
    );
    expect(h.submitted).toEqual([{ fn: "transfer", sequence: "501", signer: F }]);
  });

  it.each(ENDED)("refuses a fee that does not fit when the entry is %s", async (reason, entry, ledger) => {
    h.ledger = ledger;
    const err = await feeAccountSubmitAndPoll(
      signedTx(XLM / 10n),
      kp,
      fee,
      server({ balances: [XLM], ...entry }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FeeBudgetEnded);
    expect((err as FeeBudgetEnded).reason).toBe(reason);
    expect(h.submitted).toEqual([]);
  });

  it.each(ENDED)("refuses a fee that would not leave room for a refill when the entry is %s", async (reason, entry, ledger) => {
    h.ledger = ledger;
    const err = await feeAccountSubmitAndPoll(
      signedTx((XLM * 8n) / 100n),
      kp,
      fee,
      server({ balances: [XLM + XLM / 10n], ...entry }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FeeBudgetEnded);
    expect((err as FeeBudgetEnded).reason).toBe(reason);
    expect(h.submitted).toEqual([]);
  });

  it("refuses a fee that would not leave room for a refill when the account cannot fund it", async () => {
    const err = await feeAccountSubmitAndPoll(
      signedTx((XLM * 8n) / 100n),
      kp,
      fee,
      server({ balances: [XLM + XLM / 10n], refillError: "HostError: balance is not sufficient" }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FeeRefillFailed);
    expect(h.submitted).toEqual([]);
  });

  it("sends without a refill when the account cannot fund it and the fee fits", async () => {
    await feeAccountSubmitAndPoll(
      signedTx(XLM / 20n),
      kp,
      fee,
      server({ balances: [XLM + (XLM * 9n) / 10n], refillError: "HostError: balance is not sufficient" }),
    );
    expect(h.submitted).toEqual([{ fn: "transfer", sequence: "501", signer: F }]);
  });

  it("refuses a fee that does not fit when the account cannot fund the refill", async () => {
    const err = await feeAccountSubmitAndPoll(
      signedTx(XLM / 10n),
      kp,
      fee,
      server({ balances: [XLM], refillError: "HostError: balance is not sufficient" }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FeeRefillFailed);
    expect((err as FeeRefillFailed).cause).toBe("HostError: balance is not sufficient");
    expect((err as FeeRefillFailed).message).not.toContain("HostError");
    expect(h.submitted).toEqual([]);
  });

  it("refuses a fee F cannot pay above its reserve", async () => {
    const err = await feeAccountSubmitAndPoll(
      signedTx(3n * XLM),
      kp,
      fee,
      server({ balances: [3n * XLM] }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FeeTooHigh);
    expect((err as FeeTooHigh).spendable).toBe(2n * XLM - REFILL_HEADROOM);
    expect(h.submitted).toEqual([]);
  });

  it("keeps room for its next refill when F needs none: at 2 XLM, a fee leaving less than REFILL_HEADROOM is refused", async () => {
    // F at `low` is not refilled; spending to its exact reserve would leave
    // it unable to pay its own refill once it falls below `low`.
    const err = await feeAccountSubmitAndPoll(
      signedTx((XLM * 995n) / 1000n),
      kp,
      fee,
      server({ balances: [2n * XLM] }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FeeTooHigh);
    expect((err as FeeTooHigh).spendable).toBe(XLM - REFILL_HEADROOM);
    expect(h.submitted).toEqual([]);

    await feeAccountSubmitAndPoll(signedTx(XLM - REFILL_HEADROOM), kp, fee, server({ balances: [2n * XLM] }));
    expect(h.submitted).toEqual([{ fn: "transfer", sequence: "501", signer: F }]);
  });

  it("keeps room for its next refill right after a refill: at 5 XLM, a fee near 4 XLM is refused", async () => {
    const err = await feeAccountSubmitAndPoll(
      signedTx((XLM * 3995n) / 1000n),
      kp,
      fee,
      server({ balances: [XLM + XLM / 2n, 5n * XLM], sequence: "501" }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FeeTooHigh);
    expect((err as FeeTooHigh).spendable).toBe(4n * XLM - REFILL_HEADROOM);
    expect(h.submitted.map((s) => s.fn)).toEqual(["refill"]);
  });
});

describe("feeAccountSubmitAndPoll: the fee F pays", () => {
  it("refuses a fee that fits as built but not as refitted", async () => {
    h.refitExtra = XLM / 10n;
    const err = await feeAccountSubmitAndPoll(
      signedTx((XLM * 95n) / 100n),
      kp,
      fee,
      server({ balances: [2n * XLM] }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FeeTooHigh);
    expect((err as FeeTooHigh).fee).toBe((XLM * 105n) / 100n);
    expect((err as FeeTooHigh).spendable).toBe(XLM - REFILL_HEADROOM);
    expect(h.submitted).toEqual([]);
  });

  it("sends without a refill when F cannot pay the refill's fee and the action's fee fits", async () => {
    h.refillExtra = XLM;
    await feeAccountSubmitAndPoll(signedTx(XLM / 10n), kp, fee, server({ balances: [XLM + XLM / 2n] }));
    expect(h.submitted).toEqual([{ fn: "transfer", sequence: "501", signer: F }]);
  });

  it("refuses when F can pay neither the refill's fee nor the action's", async () => {
    h.refillExtra = XLM;
    const err = await feeAccountSubmitAndPoll(
      signedTx(XLM / 10n),
      kp,
      fee,
      server({ balances: [XLM + XLM / 50n] }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FeeAccountTooLow);
    expect(h.submitted).toEqual([]);
  });

  it("keeps room for a refill when F cannot pay the refill's fee", async () => {
    h.refillExtra = XLM;
    const err = await feeAccountSubmitAndPoll(
      signedTx((XLM * 8n) / 100n),
      kp,
      fee,
      server({ balances: [XLM + XLM / 10n] }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FeeAccountTooLow);
    expect(h.submitted).toEqual([]);
  });
});

describe("feeAccountCovers", () => {
  /** The most a resource fee may be for F to pay it, out of `most` F can
   *  spend: the largest `r` with the inclusion bid, `r` and its 5% margin
   *  (rounded down) within `most`. */
  const largest = (most: bigint) => {
    const fits = (r: bigint) => BigInt(FEE_ACCOUNT_INCLUSION_FEE) + r + (r * 5n) / 100n <= most;
    let r = ((most - BigInt(FEE_ACCOUNT_INCLUSION_FEE)) * 100n) / 105n;
    while (fits(r + 1n)) r++;
    return r;
  };

  it("refuses a recovery setup's fee (5.39 XLM) for an F holding 5.68 XLM: no refill takes it past its 5 XLM target", async () => {
    expect(await feeAccountCovers(server({ balances: [56_793_787n] }), fee, 53_897_065n)).toBe(false);
  });

  it("counts a refill to target for an F below low, and no further", async () => {
    const most = 5n * XLM - FEE_ACCOUNT_RESERVE - REFILL_HEADROOM;
    expect(await feeAccountCovers(server({ balances: [XLM + XLM / 2n] }), fee, largest(most))).toBe(true);
    expect(await feeAccountCovers(server({ balances: [XLM + XLM / 2n] }), fee, largest(most) + 1n)).toBe(false);
  });

  it("counts F's own balance where it holds more than target, as it does once enrolled", async () => {
    const most = 7n * XLM - FEE_ACCOUNT_RESERVE - REFILL_HEADROOM;
    expect(await feeAccountCovers(server({ balances: [7n * XLM] }), fee, largest(most))).toBe(true);
    expect(await feeAccountCovers(server({ balances: [7n * XLM] }), fee, largest(most) + 1n)).toBe(false);
  });

  it("leaves to F an action a refill makes room for, though the entry has ended: the submit refuses it there and says so", async () => {
    expect(await feeAccountCovers(server({ balances: [XLM + XLM / 2n], closed: true }), fee, XLM)).toBe(true);
  });
});

describe("FeeTooHigh", () => {
  it("names what limits the fee account, not the network", () => {
    const msg = new FeeTooHigh(53_997_065n, 46_293_787n).message;
    expect(msg).toContain("5.3997065 XLM");
    expect(msg).toContain("4.6293787 XLM");
    expect(msg).not.toMatch(/less busy/);
    expect(msg).toMatch(/holds only a few XLM/);
  });
});

describe("withSequence", () => {
  it("moves a transaction to a new sequence and keeps the rest", () => {
    const tx = signedTx(XLM, "41");
    const moved = withSequence(tx, 77n);
    expect(moved.sequence).toBe("77");
    expect(moved.fee).toBe(tx.fee);
    expect(moved.source).toBe(tx.source);
    expect(moved.operations[0]).toEqual(tx.operations[0]);
    expect(moved.signatures).toEqual([]);
  });
});
