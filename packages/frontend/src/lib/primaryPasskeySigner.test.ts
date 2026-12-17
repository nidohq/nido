import { describe, it, expect } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { inclusionBid, signAndSubmit } from "./primaryPasskeySigner";
import { FEE_ACCOUNT_INCLUSION_FEE } from "./feeAccount/config";
describe("signAndSubmit surface", () => {
  it("is callable with onProgress in its args type", () => {
    const ref: Parameters<typeof signAndSubmit>[0] = {
      account: "C", operation: {}, onProgress: (p) => void p.phase,
    };
    expect(typeof signAndSubmit).toBe("function");
    expect(ref.onProgress).toBeTypeOf("function");
  });
});

describe("inclusionBid", () => {
  it("bids the fee account's small fee when a fee account pays, and 1 XLM otherwise", () => {
    const small = String(FEE_ACCOUNT_INCLUSION_FEE);
    expect(inclusionBid("fee-account")).toBe(small);
    expect(inclusionBid("classic", Keypair.random())).toBe(small);
    expect(inclusionBid("classic", "classic")).toBe("10000000");
    expect(inclusionBid("classic")).toBe("10000000");
    expect(inclusionBid("relayer")).toBe("10000000");
  });
});
