import { afterEach, describe, expect, it, vi } from "vitest";
import { fundFromInvitation, invitationFundProblem } from "./inviteFund.js";

const F = "GDFEEACCOUNT";

describe("fundFromInvitation", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("posts the fee account with the api key header and returns the hash", async () => {
    const fetchSpy = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, hash: "h".repeat(64) }) }));
    vi.stubGlobal("fetch", fetchSpy);

    expect(await fundFromInvitation("https://invite.example", "key", "ABC 123", F)).toEqual({
      ok: true,
      hash: "h".repeat(64),
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://invite.example/codes/ABC%20123/fund",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "x-api-key": "key" }),
        body: JSON.stringify({ feeAccount: F }),
      }),
    );
  });

  it("passes on the service's reason", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, json: async () => ({ ok: false, reason: "already_funded" }) })),
    );
    expect(await fundFromInvitation("https://invite.example", "key", "ABC", F)).toEqual({
      ok: false,
      reason: "already_funded",
    });
  });

  it("is a service_error when the service is unset, unreachable, or answers without a reason", async () => {
    expect(await fundFromInvitation("", "key", "ABC", F)).toEqual({ ok: false, reason: "service_error" });

    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    expect(await fundFromInvitation("https://invite.example", "key", "ABC", F)).toEqual({
      ok: false,
      reason: "service_error",
    });

    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, json: async () => Promise.reject(new Error("no json")) })));
    expect(await fundFromInvitation("https://invite.example", "key", "ABC", F)).toEqual({
      ok: false,
      reason: "service_error",
    });
  });
});

describe("invitationFundProblem", () => {
  it("says the XLM may still come when the outcome is unknown, and to send XLM otherwise", () => {
    expect(invitationFundProblem("funding_unconfirmed")).toMatch(/may still be on its way/);
    expect(invitationFundProblem("already_funded")).toMatch(/already funded another Nido/);
    expect(invitationFundProblem("funding_disabled")).toMatch(/couldn't fund this Nido/);
  });
});
