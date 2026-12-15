import { describe, expect, it } from "vitest";
import { UNAVAILABLE_TEXT, pausedText, payerText } from "./text";

describe("the Fees page's copy about who pays", () => {
  it("says a build without the fee account has it turned off, not that the network pays", () => {
    const text = UNAVAILABLE_TEXT["not-enabled"];
    expect(text).toBe("The fee account is not enabled in this build, so there is nothing to set up here.");
    expect(text).not.toMatch(/paid for you|network pays/i);
  });

  it("says fees are paid for you only where the relayer pays them", () => {
    expect(payerText("relayer")).toBe("Fees are paid for you today.");
    expect(pausedText("relayer")).toBe("Fees are paid for you again");
  });

  it("names this browser's testnet key where the build has no relayer", () => {
    expect(payerText("classic")).toBe("Fees are paid from this browser's testnet key today.");
    expect(pausedText("classic")).toBe("Fees are paid from this browser's testnet key again");
  });
});
