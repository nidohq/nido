import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { MemoryStore } from "../src/memoryStore.js";
import { fundFeeAccount } from "../src/fundInvite.js";
import { FundingNotSent, checkFunderConfig, type FeeFunder } from "../src/funder.js";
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
