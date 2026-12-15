import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_EXPIRATION_OFFSET } from "@nidohq/passkey-sdk";

const h = vi.hoisted(() => ({ relayer: false, feeFlag: false, enrolled: new Set<string>() }));
vi.mock("./relayerClient", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  relayerEnabled: () => h.relayer,
}));
vi.mock("./feeAccount/config", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  feeAccountEnabled: () => h.feeFlag,
}));
vi.mock("./feeAccount/account", () => ({
  enrolledFeeAccount: (account: string) => (h.enrolled.has(account) ? { account } : null),
}));

import { dappSubmitPathFor, submitPathFor } from "./submitPath";
import { signatureExpirationOffset } from "./relayerClient";
import { RELAYER_EXPIRATION_OFFSET } from "./network";

const A = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const B = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";

afterEach(() => {
  h.relayer = false;
  h.feeFlag = false;
  h.enrolled.clear();
});

describe("submitPathFor", () => {
  it("sends every account through the relayer when the build has one", () => {
    h.relayer = true;
    expect(submitPathFor(A)).toBe("relayer");
    expect(submitPathFor(B)).toBe("relayer");
    expect(signatureExpirationOffset(submitPathFor(A))).toBe(RELAYER_EXPIRATION_OFFSET);
  });

  it("submits from this browser when the build has no relayer", () => {
    expect(submitPathFor(A)).toBe("classic");
    expect(signatureExpirationOffset(submitPathFor(A))).toBe(DEFAULT_EXPIRATION_OFFSET);
  });

  it("chooses the fee account for an enrolled account only, and only with the flag on", () => {
    h.relayer = true;
    h.enrolled.add(A);
    expect(submitPathFor(A)).toBe("relayer");
    h.feeFlag = true;
    expect(submitPathFor(A)).toBe("fee-account");
    expect(submitPathFor(B)).toBe("relayer");
    // The signed authorization never leaves the browser on this path.
    expect(signatureExpirationOffset("fee-account")).toBe(DEFAULT_EXPIRATION_OFFSET);
  });
});

describe("dappSubmitPathFor", () => {
  it("keeps a dApp's raw transaction on the build's path, enrolled or not", () => {
    h.relayer = true;
    h.feeFlag = true;
    h.enrolled.add(A);
    expect(dappSubmitPathFor(A)).toBe("relayer");
    expect(signatureExpirationOffset(dappSubmitPathFor(A))).toBe(RELAYER_EXPIRATION_OFFSET);
    h.relayer = false;
    expect(dappSubmitPathFor(A)).toBe("classic");
  });
});
