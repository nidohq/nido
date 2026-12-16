import { describe, expect, it } from "vitest";
import { UNAVAILABLE_TEXT, closedText, payerText, sweptText } from "./text";

describe("the Fees page's copy about who pays", () => {
  it("says a build without the fee account has it turned off, not that the network pays", () => {
    const text = UNAVAILABLE_TEXT["not-enabled"];
    expect(text).toBe("The fee account is not enabled in this build, so there is nothing to set up here.");
    expect(text).not.toMatch(/paid for you|network pays/i);
  });

  it("says fees are paid for you only where the relayer pays them", () => {
    expect(payerText("relayer")).toBe("Fees are paid for you today.");
    expect(closedText("relayer")).toBe("Fees are paid for you again");
  });

  it("names this browser's testnet key where the build has no relayer", () => {
    expect(payerText("classic")).toBe("Fees are paid from this browser's testnet key today.");
    expect(closedText("classic")).toBe("Fees are paid from this browser's testnet key again");
  });
});

describe("the Fees page's copy about F's balance once closed", () => {
  it("names what F sent back to the Nido", () => {
    expect(sweptText(23_500_000n)).toBe("Your fee account sent 2.35 XLM back to your Nido.");
  });

  it("says nothing where F had nothing above what it keeps", () => {
    expect(sweptText(0n)).toBe("");
  });

  it("says F keeps its XLM where this browser has no key for it", () => {
    expect(sweptText(null)).toBe("Your fee account keeps its XLM: this browser has no key for it.");
  });
});
