import { describe, expect, it } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import accepted from "./testdata/verifier-accepted.json";
import {
  keyFromSeed,
  parseSigData,
  PUBLIC_KEY_LEN,
  sigDataBytes,
  signDigest,
  signSigData,
  SIGNATURE_LEN,
  verifyDigest,
} from "./key";

const seed = new Uint8Array(32).fill(7);
const digest = new Uint8Array(32).fill(0x42);

describe("ML-DSA-65 key", () => {
  it("derives the same key from the same seed, committed by sha256", () => {
    const a = keyFromSeed(seed);
    const b = keyFromSeed(seed.slice());
    expect(a.publicKey).toHaveLength(PUBLIC_KEY_LEN);
    expect(bytesToHex(a.publicKey)).toBe(bytesToHex(b.publicKey));
    expect(bytesToHex(a.commitment)).toBe(bytesToHex(sha256(a.publicKey)));
  });

  it("refuses a seed that is not 32 bytes", () => {
    expect(() => keyFromSeed(new Uint8Array(31))).toThrow(/32 bytes/);
  });

  it("signs under the verifier's context, and not under another", () => {
    const key = keyFromSeed(seed);
    const sig = signDigest(key, digest);
    expect(sig).toHaveLength(SIGNATURE_LEN);
    expect(verifyDigest(key.publicKey, digest, sig)).toBe(true);
    expect(verifyDigest(key.publicKey, new Uint8Array(32), sig)).toBe(false);
  });

  it("signs only a 32-byte digest", () => {
    expect(() => signDigest(keyFromSeed(seed), new Uint8Array(33))).toThrow(/32 bytes/);
  });
});

describe("sig_data", () => {
  it("encodes MlDsaSigData as an ScMap of public_key then signature (5,332 bytes)", () => {
    const key = keyFromSeed(seed);
    const bytes = signSigData(key, digest);
    expect(bytes).toHaveLength(5332);
    // scvMap (17), Some, two entries; scvSymbol (15) "public_key" padded to
    // 12 bytes; scvBytes (13) of 1,952 (0x7a0) bytes.
    const symbol = bytesToHex(new TextEncoder().encode("public_key")) + "0000";
    expect(bytesToHex(bytes.slice(0, 40))).toBe(
      "00000011" + "00000001" + "00000002" + "0000000f" + "0000000a" + symbol + "0000000d" + "000007a0",
    );
    const back = parseSigData(bytes);
    expect(bytesToHex(back.publicKey)).toBe(bytesToHex(key.publicKey));
    expect(verifyDigest(back.publicKey, digest, back.signature)).toBe(true);
  });

  it("matches a sig_data the protocol-30 verifier accepted on testnet", () => {
    const bytes = hexToBytes(accepted.sig_data);
    const { publicKey, signature } = parseSigData(bytes);
    expect(bytesToHex(sha256(publicKey))).toBe(accepted.key_data);
    expect(verifyDigest(publicKey, hexToBytes(accepted.payload), signature)).toBe(true);
    expect(bytesToHex(sigDataBytes(publicKey, signature))).toBe(accepted.sig_data);
  });

  it("refuses a key or signature of the wrong length", () => {
    expect(() => sigDataBytes(new Uint8Array(10), new Uint8Array(SIGNATURE_LEN))).toThrow(/1952/);
    expect(() => sigDataBytes(new Uint8Array(PUBLIC_KEY_LEN), new Uint8Array(10))).toThrow(/3309/);
  });
});
