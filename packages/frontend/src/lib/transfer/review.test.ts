import { describe, it, expect } from "vitest";
import { StrKey } from "@stellar/stellar-sdk";
import { renderTransferReview, renderGenericOp, renderNameRegister, type TransferView } from "./review";
import type { OpSummary } from "./txSummary";

const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 0xee));
const FROM = StrKey.encodeContract(Buffer.alloc(32, 0xaa));
const TO = StrKey.encodeContract(Buffer.alloc(32, 0xbb));
const REGISTRY = StrKey.encodeContract(Buffer.alloc(32, 0x12));

const base: TransferView = {
  token: TOKEN,
  from: FROM,
  to: TO,
  amountRaw: 12_500_000n,
  decimals: 7,
  code: "XLM",
  verified: true,
};

describe("renderTransferReview", () => {
  it("formats the amount with the token's decimals when known", () => {
    expect(renderTransferReview(base)).toContain("1.25");
  });

  it("falls back to the raw integer amount when decimals are unknown", () => {
    const html = renderTransferReview({ ...base, decimals: undefined, code: undefined });
    expect(html).toContain("12500000");
  });

  it("renders a network-fee line only when a fee is given", () => {
    expect(renderTransferReview(base)).not.toContain("Network fee");
    const withFee = renderTransferReview({ ...base, feeStroops: 1_234_500n });
    expect(withFee).toContain("Network fee");
    expect(withFee).toContain("0.12345"); // 1,234,500 stroops = 0.12345 XLM
  });

  it("says who pays the fee: the fee account isn't paid for the person", () => {
    const fee = { ...base, feeStroops: 1_234_500n };
    expect(renderTransferReview({ ...fee, feePayer: "fee-account" })).toContain("from your fee account");
    expect(renderTransferReview({ ...fee, feePayer: "fee-account" })).not.toContain("paid for you");
    expect(renderTransferReview({ ...fee, feePayer: "relayer" })).toContain("paid for you");
    expect(renderTransferReview({ ...fee, feePayer: "classic" })).toContain("testnet key");
    expect(renderTransferReview(fee)).not.toContain("paid for you");
  });

  it("tags unverified tokens and shows their contract id, but not verified ones", () => {
    expect(renderTransferReview(base)).not.toContain("unverified");
    const unv = renderTransferReview({ ...base, verified: false, code: "USDC" });
    expect(unv).toContain("unverified");
    expect(unv).toContain(TOKEN); // contract id surfaced so a spoof is checkable
  });

  it("only renders a logo for verified holdings with an icon", () => {
    expect(renderTransferReview({ ...base, verified: false, icon: "https://evil.example/x.png" }))
      .not.toContain("<img");
    expect(renderTransferReview({ ...base, verified: true, icon: "https://ex.test/x.png" }))
      .toContain("<img");
  });

  // --- security: every untrusted field must be HTML-escaped ---
  it("escapes a malicious asset code (no raw markup reaches the DOM)", () => {
    const html = renderTransferReview({
      ...base,
      verified: false,
      code: `<img src=x onerror="alert(1)">`,
    });
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img");
  });

  it("escapes a malicious icon URL inside the src attribute", () => {
    const html = renderTransferReview({
      ...base,
      verified: true,
      icon: `https://x/"><script>alert(1)</script>`,
    });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("escapes recipient and sender labels", () => {
    const html = renderTransferReview({
      ...base,
      toLabel: `<b>evil</b>`,
      fromLabel: `</span><script>x</script>`,
    });
    expect(html).not.toContain("<b>evil</b>");
    expect(html).not.toContain("<script>x</script>");
    expect(html).toContain("&lt;b&gt;evil");
  });
});

describe("renderGenericOp", () => {
  it("summarizes a contract invoke with its function, contract and argument values", () => {
    const op: OpSummary = { kind: "invoke", contract: TOKEN, fn: "mint", args: ["CDES…TXYZ", "100"], callXdr: "" };
    const html = renderGenericOp(op);
    expect(html).toContain("mint");
    expect(html).toContain("with 2 arguments:");
    expect(html).toMatch(/arg 1<\/span><code[^>]*>CDES…TXYZ<\/code>/);
    expect(html).toMatch(/arg 2<\/span><code[^>]*>100<\/code>/);
  });

  it("pluralizes a single argument correctly", () => {
    const op: OpSummary = { kind: "invoke", contract: TOKEN, fn: "burn", args: ["1"], callXdr: "" };
    expect(renderGenericOp(op)).toContain("with 1 argument:");
  });

  it("says when a call has no arguments", () => {
    const op: OpSummary = { kind: "invoke", contract: TOKEN, fn: "ping", args: [], callXdr: "" };
    expect(renderGenericOp(op)).toContain("with no arguments");
    expect(renderGenericOp(op)).not.toContain("arg 1");
  });

  it("keeps runs of spaces in an argument value instead of collapsing them", () => {
    const op: OpSummary = { kind: "invoke", contract: TOKEN, fn: "pay", args: [`"pay  alice"`], callXdr: "" };
    expect(renderGenericOp(op)).toMatch(
      /arg 1<\/span><code[^>]*style="[^"]*white-space:pre-wrap[^"]*">&quot;pay  alice&quot;<\/code>/,
    );
  });

  it("escapes argument values, which come from a dApp's XDR", () => {
    const op: OpSummary = { kind: "invoke", contract: TOKEN, fn: "f", args: [`"<img src=x>"`], callXdr: "" };
    const html = renderGenericOp(op);
    expect(html).not.toContain("<img");
    expect(html).toContain("&quot;&lt;img src=x&gt;&quot;");
  });

  it("describes nothing beyond the values (no verified wording for an unknown contract)", () => {
    const op: OpSummary = { kind: "invoke", contract: TOKEN, fn: "transfer_all", args: ["\"hello\""], callXdr: "" };
    const html = renderGenericOp(op).toLowerCase();
    expect(html).not.toContain("verified");
    expect(html).not.toContain("transfer of");
  });

  it("names a classic operation type", () => {
    const op: OpSummary = { kind: "other", type: "payment" };
    expect(renderGenericOp(op)).toContain("payment");
  });

  it("escapes the function name of an invoke", () => {
    const op: OpSummary = { kind: "invoke", contract: TOKEN, fn: `<script>x</script>`, args: [], callXdr: "" };
    const html = renderGenericOp(op);
    expect(html).not.toContain("<script>x</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("summarizes a name-register op by its name", () => {
    const op: OpSummary = { kind: "name-register", contract: REGISTRY, account: FROM, name: "alice" };
    const html = renderGenericOp(op);
    expect(html).toContain("alice");
    expect(html.toLowerCase()).toContain("name");
  });
});

describe("renderNameRegister", () => {
  const op = { kind: "name-register" as const, contract: REGISTRY, account: FROM, name: "alice" };

  it("shows the name being registered and the account it's bound to", () => {
    const html = renderNameRegister(op);
    expect(html).toContain("alice");
    expect(html).toContain(FROM.slice(0, 4)); // account address surfaced (shortened)
  });

  it("renders a network-fee line only when a fee is given", () => {
    expect(renderNameRegister(op)).not.toContain("Network fee");
    const withFee = renderNameRegister(op, 1_234_500n);
    expect(withFee).toContain("Network fee");
    expect(withFee).toContain("0.12345"); // 1,234,500 stroops = 0.12345 XLM
    expect(renderNameRegister(op, 1_234_500n, "fee-account")).toContain("from your fee account");
  });

  it("escapes the name so a hostile decoded value can't inject markup", () => {
    const html = renderNameRegister({ ...op, name: `<img src=x onerror=alert(1)>` });
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img");
  });
});
