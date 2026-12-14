import { describe, expect, it } from "vitest";
import { bytesToHex } from "@noble/hashes/utils.js";
import { checkVerifiers, isAccountDocument, parsePolicyDoc } from "@stellar-registry/perch";
import {
  BACKUP_RULE,
  BACKUP_SIGNER,
  backupKeyOf,
  placeTestGrant,
  TEST_RULE,
  testGrantDoc,
  withBackupKey,
  withoutBackupKey,
} from "./plan";

const NET = "Test SDF Network ; September 2015";
const WEBAUTHN = "CB5OHHMFCANLWLHXROFNUA2EBOBR6VCBIIT7YNQD6DM4TFVGBGEFFHTS";
const MLDSA = "CDXZ5YYKY3VPV7HEVY2LRJW56R6PA75MCQ24Y4M25K376BKAT2AO2RJ6";
const SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const passkey = "04" + "11".repeat(64);
const commitment = new Uint8Array(32).fill(7);
const registered = { verifier: MLDSA, verifierName: "perch-mldsa-verifier@0.2.0" };

// The first-apply baseline Nido builds: the passkey under its named verifier.
const base = parsePolicyDoc({
  version: 1,
  network: NET,
  signers: [{ id: "admin", verifier: WEBAUTHN, "verifier-name": "perch-webauthn-verifier@0.1.3", key: passkey }],
  rules: [{ name: "admin", scope: { type: "self-admin" }, principals: { type: "all", signers: ["admin"] } }],
});

describe("the backup key document", () => {
  it("keeps every rule and adds a self-admin rule the key alone satisfies", () => {
    const doc = withBackupKey(base, registered, commitment);
    expect(doc.rules).toEqual([
      base.rules[0],
      { name: BACKUP_RULE, scope: { type: "self-admin" }, principals: { type: "all", signers: [BACKUP_SIGNER] } },
    ]);
    expect(doc.signers[1]).toEqual({
      id: BACKUP_SIGNER,
      verifier: MLDSA,
      "verifier-name": "perch-mldsa-verifier@0.2.0",
      key: bytesToHex(commitment),
    });
    // An account document names every verifier, as the compiler requires.
    expect(isAccountDocument(doc)).toBe(true);
    expect(() => checkVerifiers(doc)).not.toThrow();
  });

  it("is read back and removed again", () => {
    const doc = withBackupKey(base, registered, commitment);
    expect(backupKeyOf(doc)).toEqual({ verifier: MLDSA, commitment: bytesToHex(commitment) });
    expect(withoutBackupKey(doc)).toEqual(base);
    expect(backupKeyOf(base)).toBeNull();
    expect(backupKeyOf(null)).toBeNull();
  });

  it("refuses a second backup key and a malformed commitment", () => {
    const doc = withBackupKey(base, registered, commitment);
    expect(() => withBackupKey(doc, registered, commitment)).toThrow(/already has/);
    expect(() => withBackupKey(base, registered, new Uint8Array(31))).toThrow(/32 bytes/);
  });
});

describe("the test grant", () => {
  const grant = testGrantDoc(NET, MLDSA, commitment, SAC);

  it("lets the key alone call transfer on the XLM token, and nothing on the account", () => {
    expect(isAccountDocument(grant)).toBe(false);
    expect(grant.rules).toEqual([
      {
        name: TEST_RULE,
        scope: { type: "contract", address: SAC },
        functions: ["transfer"],
        principals: { type: "all", signers: ["pq-test"] },
      },
    ]);
  });

  it("names the test verifier by id alone, which a grant may", () => {
    expect(grant.signers).toEqual([{ id: "pq-test", verifier: MLDSA, key: bytesToHex(commitment) }]);
    expect(() => checkVerifiers(grant)).not.toThrow();
  });

  it("is found by its rule, or placed at the first free grant id", () => {
    const other = { rules: [{ id: 3, name: "app" }] };
    const mine = { rules: [{ id: 4, name: TEST_RULE }] };
    expect(placeTestGrant([{ id: 1, grant: other }, { id: 2, grant: mine }])).toEqual({ found: { grantId: 2, ruleId: 4 }, free: null });
    expect(placeTestGrant([{ id: 1, grant: other }, { id: 2, grant: null }])).toEqual({ found: null, free: 2 });
    expect(placeTestGrant([{ id: 1, grant: other }])).toEqual({ found: null, free: null });
  });
});
