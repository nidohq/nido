import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_EXPIRATION_OFFSET } from "@nidohq/passkey-sdk";

const h = vi.hoisted(() => ({ relayer: false }));
vi.mock("./relayerClient", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  relayerEnabled: () => h.relayer,
}));

import { submitPathFor } from "./submitPath";
import { signatureExpirationOffset } from "./relayerClient";
import { RELAYER_EXPIRATION_OFFSET } from "./network";

const A = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const B = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";

afterEach(() => {
  h.relayer = false;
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
});
