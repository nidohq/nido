import { describe, expect, it } from "vitest";
import { bytesToHex } from "@noble/hashes/utils.js";
import { keyFromSeed } from "./key";
import {
  confirmationPositions,
  confirmsPhrase,
  devRawRecord,
  mnemonicToSeed,
  newPrfSalt,
  openSeed,
  parseKeyRecord,
  phraseRecord,
  prfRecord,
  recordSeed,
  sealSeed,
  seedToMnemonic,
} from "./custody";

const seed = Uint8Array.from({ length: 32 }, (_, i) => i);
const prf = new Uint8Array(32).fill(0xab);

describe("backup phrase", () => {
  it("round-trips the seed through 24 words", () => {
    const phrase = seedToMnemonic(seed);
    expect(phrase.split(" ")).toHaveLength(24);
    expect(bytesToHex(mnemonicToSeed(phrase))).toBe(bytesToHex(seed));
  });

  it("forgives spacing and case", () => {
    const phrase = seedToMnemonic(seed);
    expect(bytesToHex(mnemonicToSeed(`  ${phrase.toUpperCase().replace(/ /g, "\n ")} `))).toBe(bytesToHex(seed));
  });

  it("refuses a wrong word, a bad checksum, and a short phrase", () => {
    const words = seedToMnemonic(seed).split(" ");
    expect(() => mnemonicToSeed([...words.slice(0, 23), "zzzz"].join(" "))).toThrow(/not a valid/);
    const swapped = [...words];
    [swapped[0], swapped[1]] = [swapped[1]!, swapped[0]!];
    expect(() => mnemonicToSeed(swapped.join(" "))).toThrow(/not a valid/);
    expect(() => mnemonicToSeed(words.slice(0, 12).join(" "))).toThrow(/24 words/);
  });

  it("asks for three distinct positions and checks the typed words", () => {
    let n = 0;
    const seq = [0, 0, 0.5, 0.99];
    const positions = confirmationPositions(() => seq[n++]!);
    expect(positions).toEqual([1, 13, 24]);
    const words = seedToMnemonic(seed).split(" ");
    expect(confirmsPhrase(words.join(" "), { 1: words[0]!, 13: ` ${words[12]!.toUpperCase()} `, 24: words[23]! })).toBe(true);
    expect(confirmsPhrase(words.join(" "), { 1: words[1]! })).toBe(false);
    expect(confirmsPhrase(words.join(" "), {})).toBe(false);
  });
});

describe("PRF encryption", () => {
  it("seals and opens the seed under the PRF output", async () => {
    const sealed = await sealSeed(seed, prf);
    expect(bytesToHex(sealed.ciphertext)).not.toContain(bytesToHex(seed));
    expect(bytesToHex(await openSeed(sealed, prf))).toBe(bytesToHex(seed));
  });

  it("refuses another PRF output and an altered ciphertext", async () => {
    const sealed = await sealSeed(seed, prf);
    await expect(openSeed(sealed, new Uint8Array(32).fill(1))).rejects.toThrow(/cannot unlock/);
    const altered = { ...sealed, ciphertext: sealed.ciphertext.slice() };
    altered.ciphertext[0]! ^= 1;
    await expect(openSeed(altered, prf)).rejects.toThrow(/cannot unlock/);
  });

  it("uses a fresh IV each time", async () => {
    const a = await sealSeed(seed, prf);
    const b = await sealSeed(seed, prf);
    expect(bytesToHex(a.iv)).not.toBe(bytesToHex(b.iv));
  });
});

describe("key records", () => {
  const key = keyFromSeed(seed);

  it("stores a PRF record without the seed in clear, and unlocks it with the PRF output", async () => {
    const record = await prfRecord({
      seed,
      publicKey: key.publicKey,
      commitment: key.commitment,
      credentialId: new Uint8Array([1, 2, 3]),
      salt: newPrfSalt(),
      prfOutput: prf,
    });
    const raw = JSON.stringify(record);
    expect(raw).not.toContain(bytesToHex(seed));
    const back = parseKeyRecord(raw)!;
    expect(back.custody.kind).toBe("prf");
    expect(back.backupConfirmed).toBe(false);
    await expect(recordSeed(back)).rejects.toThrow(/needs the passkey/);
    expect(bytesToHex(await recordSeed(back, prf))).toBe(bytesToHex(seed));
  });

  it("stores the dev fallback in clear, labelled as such", async () => {
    const record = devRawRecord({ seed, publicKey: key.publicKey, commitment: key.commitment });
    const back = parseKeyRecord(JSON.stringify(record))!;
    expect(back.custody.kind).toBe("dev-raw");
    expect(bytesToHex(await recordSeed(back))).toBe(bytesToHex(seed));
  });

  it("keeps nothing of a phrase-only key's seed: only its on-chain commitment", async () => {
    const record = phraseRecord(key.commitment);
    const raw = JSON.stringify(record);
    expect(JSON.parse(raw)).toEqual({ v: 1, commitment: bytesToHex(key.commitment), custody: { kind: "phrase" }, backupConfirmed: true });
    expect(raw).not.toContain(bytesToHex(seed));
    expect(raw).not.toContain(bytesToHex(key.publicKey).slice(0, 64));
    const back = parseKeyRecord(raw)!;
    expect(back).toEqual(record);
    await expect(recordSeed(back)).rejects.toThrow(/keeps no copy.*24 words/);
  });

  it("refuses a phrase-only record that carries key material or an unconfirmed phrase", () => {
    const record = phraseRecord(key.commitment);
    expect(parseKeyRecord(JSON.stringify({ ...record, publicKey: bytesToHex(key.publicKey) }))).toBeNull();
    expect(parseKeyRecord(JSON.stringify({ ...record, custody: { kind: "phrase", seed: bytesToHex(seed) } }))).toBeNull();
    expect(parseKeyRecord(JSON.stringify({ ...record, backupConfirmed: false }))).toBeNull();
  });

  it("reads nothing from a missing or malformed record", () => {
    expect(parseKeyRecord(null)).toBeNull();
    expect(parseKeyRecord("{")).toBeNull();
    const record = devRawRecord({ seed, publicKey: key.publicKey, commitment: key.commitment });
    expect(parseKeyRecord(JSON.stringify({ ...record, publicKey: "00" }))).toBeNull();
    expect(parseKeyRecord(JSON.stringify({ ...record, custody: { kind: "other" } }))).toBeNull();
  });
});
