import { describe, expect, it } from "vitest";
import { UNAVAILABLE_TEXT, closeProgressText, closedText, finalizeContinueText, movedText, payerText, sweptText, turnOnText } from "./text";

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

describe("the Fees page's copy about turning the fee account on", () => {
  it("counts the prompt that reads the fee account's key with the two that open and approve its budget", () => {
    expect(turnOnText(true)).toBe(
      "Turn on your fee account to pay them from your Nido instead. It takes three passkey confirmations.",
    );
  });

  it("counts only the two that open and approve its budget where the key is not read from the passkey", () => {
    expect(turnOnText(false)).toBe(
      "Turn on your fee account to pay them from your Nido instead. It takes two passkey confirmations.",
    );
  });
});

describe("the Fees page's copy while closing", () => {
  it("announces both passkey prompts where the fee account's key is read from the passkey and the entry is still open", () => {
    expect(closeProgressText(true, false)).toBe(
      "Confirm twice with your passkey: once to reach your fee account so its XLM comes back to your Nido, once to end the budget…",
    );
  });

  it("announces the one prompt that reads the fee account's key where the entry is already closed", () => {
    expect(closeProgressText(true, true)).toBe(
      "Confirm with your passkey so your fee account's XLM comes back to your Nido…",
    );
  });

  it("announces only the close where the fee account's key is not read from the passkey", () => {
    expect(closeProgressText(false, false)).toBe("Confirm ending the budget with your passkey…");
    expect(closeProgressText(false, true)).toBeNull();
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

describe("new-account setup's copy when its fee-budget prompts were refused or closed", () => {
  it("says the Nido is created and funded, and how many confirmations are left", () => {
    expect(finalizeContinueText(2)).toBe(
      "Your Nido is created and funded. Two passkey confirmations are left to set up the budget that pays its network fees. Tap Continue when you're ready.",
    );
    expect(finalizeContinueText(1)).toBe(
      "Your Nido is created and funded. One passkey confirmation is left to set up the budget that pays its network fees. Tap Continue when you're ready.",
    );
  });
});

describe("the Fees page's toast once a recovery's move is done", () => {
  it("says only that the fee account moved where nothing came back and nothing stayed", () => {
    expect(movedText(0n, 0n)).toBe("Your fee account moved to this passkey");
  });

  it("names what came back from the replaced fee account", () => {
    expect(movedText(50_000_000n, 0n)).toBe(
      "Your fee account moved to this passkey, and 5 XLM came back from the replaced one",
    );
  });

  it("names what stayed with the replaced fee account when nothing was taken back", () => {
    expect(movedText(0n, 44_700_000n)).toBe(
      "Your fee account moved to this passkey, but 4.47 XLM stayed with the replaced fee account",
    );
  });

  it("names both where only part came back", () => {
    expect(movedText(20_000_000n, 30_000_000n)).toBe(
      "Your fee account moved to this passkey, and 2 XLM came back from the replaced one, but 3 XLM stayed with the replaced fee account",
    );
  });

  it("says XLM may have stayed where the replaced fee account's balance could not be read", () => {
    expect(movedText(0n, null)).toBe(
      "Your fee account moved to this passkey, but some XLM may have stayed with the replaced fee account",
    );
  });
});
