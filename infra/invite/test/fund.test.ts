import { Account, Keypair, rpc } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { MemoryStore } from "../src/memoryStore.js";
import { fundFeeAccount } from "../src/fundInvite.js";
import { FundingNotSent, chainFunder, checkFunderConfig, type FeeFunder, type FunderRpc } from "../src/funder.js";
import type { CodeRecord } from "../src/types.js";

const F = Keypair.random().publicKey();
const OTHER_F = Keypair.random().publicKey();

function record(overrides: Partial<CodeRecord> = {}): CodeRecord {
  return { code: "C1", status: "claimed", address: "CADDR", issuedAt: 0, claimedAt: 1, expiresAt: 1e15, ...overrides };
}

async function storeWith(r: CodeRecord): Promise<MemoryStore> {
  const store = new MemoryStore();
  await store.put(r);
  return store;
}

function funder(impl: FeeFunder["fund"] = async () => "h".repeat(64)) {
  return { fund: vi.fn(impl) };
}

describe("fundFeeAccount", () => {
  it("funds a claimed code's fee account once and records the hash", async () => {
    const store = await storeWith(record());
    const f = funder();

    expect(await fundFeeAccount(store, f, "C1", F, "5")).toEqual({ ok: true, hash: "h".repeat(64) });
    expect(f.fund).toHaveBeenCalledWith(F, "5");
    const saved = await store.get("C1");
    expect(saved?.fundedFeeAccount).toBe(F);
    expect(saved?.fundTxHash).toBe("h".repeat(64));
  });

  it("returns the earlier hash on a retry for the same fee account, without paying again", async () => {
    const store = await storeWith(record());
    const f = funder();
    await fundFeeAccount(store, f, "C1", F, "5");

    expect(await fundFeeAccount(store, f, "C1", F, "5")).toEqual({ ok: true, hash: "h".repeat(64) });
    expect(f.fund).toHaveBeenCalledTimes(1);
  });

  it("refuses a second fee account on the same code", async () => {
    const store = await storeWith(record());
    const f = funder();
    await fundFeeAccount(store, f, "C1", F, "5");

    expect(await fundFeeAccount(store, f, "C1", OTHER_F, "5")).toEqual({ ok: false, reason: "already_funded" });
    expect(f.fund).toHaveBeenCalledTimes(1);
  });

  it("pays once when two requests race", async () => {
    const store = await storeWith(record());
    const f = funder();

    const results = await Promise.all([
      fundFeeAccount(store, f, "C1", F, "5"),
      fundFeeAccount(store, f, "C1", OTHER_F, "5"),
    ]);
    expect(f.fund).toHaveBeenCalledTimes(1);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it("refuses a code that hasn't been claimed yet", async () => {
    const store = await storeWith(record({ status: "issued", address: undefined }));
    const f = funder();

    expect(await fundFeeAccount(store, f, "C1", F, "5")).toEqual({ ok: false, reason: "not_claimed" });
    expect(f.fund).not.toHaveBeenCalled();
  });

  it("refuses an unknown code and a malformed fee account", async () => {
    const store = await storeWith(record());
    const f = funder();

    expect(await fundFeeAccount(store, f, "nope", F, "5")).toEqual({ ok: false, reason: "not_found" });
    expect(await fundFeeAccount(store, f, "C1", "CADDR", "5")).toEqual({ ok: false, reason: "invalid_fee_account" });
    expect(f.fund).not.toHaveBeenCalled();
  });

  it("releases the code when the payment definitely wasn't sent", async () => {
    const store = await storeWith(record());
    const failing = funder(async () => {
      throw new FundingNotSent("refused");
    });

    await expect(fundFeeAccount(store, failing, "C1", F, "5")).rejects.toThrow(FundingNotSent);
    expect((await store.get("C1"))?.fundedFeeAccount).toBeUndefined();
    expect(await fundFeeAccount(store, funder(), "C1", F, "5")).toMatchObject({ ok: true });
  });

  it("keeps the code reserved when the outcome is unknown, so it can't pay twice", async () => {
    const store = await storeWith(record());
    const unknown = funder(async () => {
      throw new Error("timeout");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await fundFeeAccount(store, unknown, "C1", F, "5")).toEqual({ ok: false, reason: "funding_unconfirmed" });
    const again = funder();
    expect(await fundFeeAccount(store, again, "C1", F, "5")).toEqual({ ok: false, reason: "funding_in_progress" });
    expect(again.fund).not.toHaveBeenCalled();
  });
});

describe("checkFunderConfig", () => {
  it("accepts no funder at all", () => {
    expect(checkFunderConfig({})).toEqual([]);
  });

  it("accepts a real secret and amount", () => {
    expect(checkFunderConfig({ FUNDER_SECRET: Keypair.random().secret(), FUND_AMOUNT_XLM: "5" })).toEqual([]);
  });

  it("refuses a malformed secret or amount", () => {
    expect(checkFunderConfig({ FUNDER_SECRET: "nope" })).toEqual([expect.stringMatching(/^FUNDER_SECRET/)]);
    expect(checkFunderConfig({ FUND_AMOUNT_XLM: "-1" })).toEqual([expect.stringMatching(/^FUND_AMOUNT_XLM/)]);
  });
});

describe("chainFunder", () => {
  const funderKey = Keypair.random();

  /** A fake RPC server: F missing, the funder at sequence 1, and
   *  `sendTransaction` / `pollTransaction` as given. */
  function fakeRpc(overrides: Partial<Record<keyof FunderRpc, unknown>> = {}) {
    const server = {
      getAccount: vi.fn(async (id: string) => {
        if (id === funderKey.publicKey()) return new Account(id, "1");
        throw new Error(`Account not found: ${id}`);
      }),
      sendTransaction: vi.fn(async () => ({ status: "PENDING", hash: "a".repeat(64) })),
      pollTransaction: vi.fn(async () => ({ status: rpc.Api.GetTransactionStatus.SUCCESS })),
      ...overrides,
    };
    return server as typeof server & FunderRpc;
  }

  it("creates a missing fee account and returns the hash", async () => {
    const server = fakeRpc();
    const hash = await chainFunder(funderKey.secret(), "", undefined, server).fund(F, "12");
    expect(hash).toBe("a".repeat(64));
    expect(server.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("throws FundingNotSent when the RPC server fails before anything is sent", async () => {
    const server = fakeRpc({
      getAccount: vi.fn(async () => {
        throw new Error("connect ECONNREFUSED");
      }),
    });
    await expect(chainFunder(funderKey.secret(), "", undefined, server).fund(F, "12")).rejects.toBeInstanceOf(
      FundingNotSent,
    );
    expect(server.sendTransaction).not.toHaveBeenCalled();
  });

  it("leaves the outcome unknown when sendTransaction itself fails", async () => {
    const server = fakeRpc({
      sendTransaction: vi.fn(async () => {
        throw new Error("socket hang up");
      }),
    });
    const err = await chainFunder(funderKey.secret(), "", undefined, server)
      .fund(F, "12")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(FundingNotSent);
  });

  it("throws FundingNotSent when the submission is refused", async () => {
    const server = fakeRpc({ sendTransaction: vi.fn(async () => ({ status: "ERROR", hash: "b".repeat(64) })) });
    await expect(chainFunder(funderKey.secret(), "", undefined, server).fund(F, "12")).rejects.toBeInstanceOf(
      FundingNotSent,
    );
  });
});

it("releases the code when the RPC server fails before sending, so a retry can fund", async () => {
  const store = await storeWith(record());
  const failing = funder(async () => {
    throw new FundingNotSent("funding not sent: connect ECONNREFUSED");
  });
  await expect(fundFeeAccount(store, failing, "C1", F, "12")).rejects.toBeInstanceOf(FundingNotSent);
  expect(await fundFeeAccount(store, funder(), "C1", F, "12")).toEqual({ ok: true, hash: "h".repeat(64) });
});
