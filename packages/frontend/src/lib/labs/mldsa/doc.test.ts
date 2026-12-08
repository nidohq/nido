import { describe, expect, it } from "vitest";
import { bytesToHex } from "@noble/hashes/utils.js";
import { isAccountDocument } from "@stellar-registry/perch-v05";
import { backstopDoc, docBytes, PQ_RULE } from "./doc";

const stack = {
  network: "Test SDF Network ; September 2015",
  webauthnVerifier: "CBKABZ4ZJIJ3BEYEXAPFDOF45HBU4MLCAIHUV2Y2NJ37RLRS5OOWVA3C",
  webauthnVerifierName: "perch-webauthn-verifier@0.1.3",
  mldsaVerifier: "CBFDU5AREW4KO73BME7INQDTCXUPBGZEMAQZSYNJBZ3AXZN7JC262M6Z",
  mldsaVerifierName: "perch-mldsa-verifier@0.1.1",
};
const passkeyKey = Uint8Array.from({ length: 65 }, (_, i) => (i === 0 ? 4 : i));
const mldsaCommitment = new Uint8Array(32).fill(9);

describe("the backstop document", () => {
  const doc = backstopDoc({ stack, passkeyKey, mldsaCommitment });

  it("keeps the passkey admin rule and adds a self-admin rule for the ML-DSA key alone", () => {
    expect(isAccountDocument(doc)).toBe(true);
    expect(doc.rules.map((r) => [r.name, r.scope.type, r.principals])).toEqual([
      ["admin", "self-admin", { type: "all", signers: ["passkey"] }],
      [PQ_RULE, "self-admin", { type: "all", signers: ["mldsa"] }],
    ]);
  });

  it("names both verifiers from the stack's registry, with the ML-DSA key's commitment", () => {
    expect(doc.signers).toEqual([
      { id: "passkey", verifier: stack.webauthnVerifier, "verifier-name": stack.webauthnVerifierName, key: bytesToHex(passkeyKey) },
      { id: "mldsa", verifier: stack.mldsaVerifier, "verifier-name": stack.mldsaVerifierName, key: bytesToHex(mldsaCommitment) },
    ]);
  });

  it("is canonical JSON with a stable hash", () => {
    const a = docBytes(doc);
    const b = docBytes(backstopDoc({ stack, passkeyKey, mldsaCommitment }));
    expect(new TextDecoder().decode(a.canonical)).toBe(new TextDecoder().decode(b.canonical));
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.hash).toBe(b.hash);
  });

  it("refuses a misspelled verifier name and wrong key sizes", () => {
    expect(() => backstopDoc({ stack: { ...stack, mldsaVerifierName: "perch-mldsa-verifier" }, passkeyKey, mldsaCommitment })).toThrow();
    expect(() => backstopDoc({ stack, passkeyKey: passkeyKey.slice(1), mldsaCommitment })).toThrow(/65-byte/);
    expect(() => backstopDoc({ stack, passkeyKey, mldsaCommitment: new Uint8Array(31) })).toThrow(/32 bytes/);
  });
});
