import { describe, it, expect } from "vitest";
import { relayerOutcomeBlocksRetry } from "./relayerClient";

describe("relayerOutcomeBlocksRetry (duplicate-payment guard)", () => {
  it("blocks a fresh-payment retry while the outcome is still in flight", () => {
    expect(relayerOutcomeBlocksRetry("WAIT_TIMEOUT")).toBe(true);
  });

  it("blocks a fresh-payment retry on a relayer-reported failure (not trusted chain evidence)", () => {
    // A lying/faulty relayer reporting failure must not let the wallet pay again.
    expect(relayerOutcomeBlocksRetry("ONCHAIN_FAILED")).toBe(true);
  });

  it("allows a relayer-reported failure through when the caller reconciles on-chain itself", () => {
    // e.g. a name claim re-checked against the registry can tell a real failure
    // from a false one, so it may proceed.
    expect(relayerOutcomeBlocksRetry("ONCHAIN_FAILED", true)).toBe(false);
  });

  it("does not block ordinary (non-relayer) errors", () => {
    expect(relayerOutcomeBlocksRetry(undefined)).toBe(false);
    expect(relayerOutcomeBlocksRetry("SOME_OTHER")).toBe(false);
  });

  it("blocks a fresh-payment retry when submission began but its outcome is unknown", () => {
    // Any failure after the signed authorization was sent (connection loss,
    // non-JSON, acceptance without a handle, a relayer-reported failure) is
    // uncertain: the relayer may already hold a usable authorization.
    expect(relayerOutcomeBlocksRetry("SUBMIT_UNKNOWN")).toBe(true);
  });

  it("lets a trusted-reconcile caller proceed past an unknown submission outcome", () => {
    expect(relayerOutcomeBlocksRetry("SUBMIT_UNKNOWN", true)).toBe(false);
  });
});
