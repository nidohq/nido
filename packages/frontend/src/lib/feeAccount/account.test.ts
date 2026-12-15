import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { feeAccount, nidoKey, saveCredential, setStorageNetwork } from "@nidohq/passkey-sdk";

const h = vi.hoisted(() => ({ relayer: false }));
vi.mock("./config", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  feeAccountEnabled: () => true,
}));
vi.mock("../relayerClient", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  relayerEnabled: () => h.relayer,
}));

import { FeeKeyUnavailable, enrolledFeeAccount, feeKeypairFor, feePrfSalt, type EnrolledFeeAccount } from "./account";
import { FEE_BUDGET_CONTRACT } from "./config";
import { submitPathFor } from "../submitPath";

const ACCOUNT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PASSKEY = "ab".repeat(32);
const prf = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const F = feeAccount.deriveFeeKeypair(prf).publicKey();

function memStore() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

function enrolled(source: feeAccount.FeeKeySource, feeAddress = F): EnrolledFeeAccount {
  return { account: ACCOUNT, passkey: PASSKEY, record: { v: 1, feeAccount: feeAddress, source, index: 0 } };
}

beforeAll(() => setStorageNetwork("testnet"));

describe("feeKeypairFor", () => {
  it("derives F from the ceremony's PRF output", () => {
    expect(feeKeypairFor(enrolled("prf-v1"), prf).publicKey()).toBe(F);
    expect(feePrfSalt(enrolled("prf-v1"))).toEqual(feeAccount.FEE_DERIVATION_V1.prfSalt);
  });

  it("refuses when the passkey gave no PRF output", () => {
    expect(() => feeKeypairFor(enrolled("prf-v1"), null)).toThrow(/no key/);
  });

  it("refuses a key that is not the F the record names", () => {
    const other = prf.slice();
    other[0] ^= 1;
    expect(() => feeKeypairFor(enrolled("prf-v1"), other)).toThrow(/different fee account/);
  });

  it("uses this browser's kept key for a passkey without PRF", () => {
    const store = memStore();
    const kept = feeAccount.localFeeKeypair(ACCOUNT, PASSKEY, store);
    const fee = enrolled("local", kept.publicKey());
    expect(feePrfSalt(fee)).toBeUndefined();
    expect(feeKeypairFor(fee, null, store).publicKey()).toBe(kept.publicKey());
    expect(() => feeKeypairFor(enrolled("local", F), null, store)).toThrow(/different fee account/);
  });

  it("says the fee account can be closed on the Fees page whenever F's key cannot be produced", () => {
    const other = prf.slice();
    other[0] ^= 1;
    const failures = [
      () => feeKeypairFor(enrolled("prf-v1"), null),
      () => feeKeypairFor(enrolled("prf-v1"), other),
      () => feeKeypairFor(enrolled("local", F), null, memStore()),
    ];
    for (const fail of failures) {
      expect(fail).toThrow(FeeKeyUnavailable);
      expect(fail).toThrow(/nothing was sent\..* close it on the Fees page/);
    }
  });
});

describe("enrolledFeeAccount", () => {
  const record = feeAccount.feeAccountRecord(F, "prf-v1", 0);

  afterEach(() => {
    localStorage.clear();
    h.relayer = false;
  });

  it("is the record kept for this build's fee-budget contract, and puts the account on the fee-account path", () => {
    saveCredential(ACCOUNT, new Uint8Array([1, 2, 3]), Uint8Array.from(Buffer.from(PASSKEY, "hex")));
    feeAccount.saveFeeAccountRecord(FEE_BUDGET_CONTRACT, ACCOUNT, PASSKEY, record);
    expect(enrolledFeeAccount(ACCOUNT)).toEqual({ account: ACCOUNT, passkey: PASSKEY, record });
    expect(submitPathFor(ACCOUNT)).toBe("fee-account");
  });

  it("is none for a record kept for the previous fee-budget instance, so the account submits on the build's path", () => {
    saveCredential(ACCOUNT, new Uint8Array([1, 2, 3]), Uint8Array.from(Buffer.from(PASSKEY, "hex")));
    localStorage.setItem(nidoKey(`fee-account:${ACCOUNT}:${PASSKEY}`), JSON.stringify(record));
    expect(enrolledFeeAccount(ACCOUNT)).toBeNull();
    expect(submitPathFor(ACCOUNT)).toBe("classic");
    h.relayer = true;
    expect(submitPathFor(ACCOUNT)).toBe("relayer");
  });
});
