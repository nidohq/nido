/**
 * Where the wallet keeps an ML-DSA key (nidohq/nido#145's chosen option).
 *
 * - **The seed, not the key.** The record holds the 32-byte keygen seed;
 *   `keyFromSeed` re-derives the 4,032-byte secret key when signing.
 * - **Encrypted with the passkey's PRF output** where the authenticator
 *   supports WebAuthn PRF: AES-256-GCM under a key HKDF-derived from the PRF
 *   output for a per-record salt. The seed exists in clear only during a
 *   passkey ceremony, so a script reading storage gets ciphertext.
 * - **A 24-word BIP39 phrase** encodes the same 32 bytes. It is offered at
 *   enrolment and the page asks for it until the holder confirms it. It is
 *   the copy that survives losing the passkey, which the PRF-wrapped copy
 *   does not.
 * - **Raw storage is a dev fallback only**, for an authenticator without
 *   PRF, behind a warning the holder accepts: the seed then sits in this
 *   browser's storage in clear.
 *
 * Everything here is pure or WebCrypto, with the PRF output and storage
 * injected, so it runs under unit tests without an authenticator.
 */

import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { entropyToMnemonic, mnemonicToEntropy, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { SEED_LEN } from "./key";

/** HKDF `info`: binds the derived AES key to this one purpose. */
const HKDF_INFO = new TextEncoder().encode("nido-labs-mldsa-seed-v1");
const IV_LEN = 12;
const SALT_LEN = 32;

/** 24 words: BIP39 over the 32-byte seed. */
export function seedToMnemonic(seed: Uint8Array): string {
  if (seed.length !== SEED_LEN) throw new Error(`a seed is ${SEED_LEN} bytes`);
  return entropyToMnemonic(seed, wordlist);
}

/** The seed a phrase encodes. Whitespace and case are forgiven; a wrong word,
 *  a bad checksum, or a phrase that is not 24 words throws. */
export function mnemonicToSeed(phrase: string): Uint8Array {
  const words = phrase.trim().toLowerCase().split(/\s+/);
  if (words.length !== 24) throw new Error("A backup phrase is 24 words.");
  const normalized = words.join(" ");
  if (!validateMnemonic(normalized, wordlist)) throw new Error("That is not a valid backup phrase.");
  return mnemonicToEntropy(normalized, wordlist);
}

/** Positions (1-based) the holder is asked to type back to confirm the
 *  phrase: three distinct words, from `random` (injectable for tests). */
export function confirmationPositions(random: () => number = Math.random): number[] {
  const out: number[] = [];
  while (out.length < 3) {
    const n = 1 + Math.floor(random() * 24);
    if (!out.includes(n)) out.push(n);
  }
  return out.sort((a, b) => a - b);
}

/** Whether `answers` (position → typed word) match the phrase. */
export function confirmsPhrase(phrase: string, answers: Record<number, string>): boolean {
  const words = phrase.trim().split(/\s+/);
  const entries = Object.entries(answers);
  return (
    entries.length > 0 &&
    entries.every(([pos, word]) => words[Number(pos) - 1] === word.trim().toLowerCase())
  );
}

function buf(b: Uint8Array): ArrayBuffer {
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

async function aesKey(prfOutput: Uint8Array): Promise<CryptoKey> {
  if (prfOutput.length < 32) throw new Error("the PRF output is 32 bytes");
  const ikm = await crypto.subtle.importKey("raw", buf(prfOutput), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: buf(HKDF_INFO) },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** A seed encrypted under a passkey's PRF output for `salt`. */
export interface SealedSeed {
  iv: Uint8Array;
  ciphertext: Uint8Array;
}

/** A fresh PRF salt for a new record. */
export function newPrfSalt(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(SALT_LEN));
}

export async function sealSeed(seed: Uint8Array, prfOutput: Uint8Array): Promise<SealedSeed> {
  if (seed.length !== SEED_LEN) throw new Error(`a seed is ${SEED_LEN} bytes`);
  const iv = crypto.getRandomValues(new Uint8Array(IV_LEN));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv: buf(iv) }, await aesKey(prfOutput), buf(seed));
  return { iv, ciphertext: new Uint8Array(ct) };
}

/** The seed back. Throws when `prfOutput` is not the one it was sealed under
 *  (another passkey, another salt) or the record was altered. */
export async function openSeed(sealed: SealedSeed, prfOutput: Uint8Array): Promise<Uint8Array> {
  let pt: ArrayBuffer;
  try {
    pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: buf(sealed.iv) },
      await aesKey(prfOutput),
      buf(sealed.ciphertext),
    );
  } catch {
    throw new Error("This passkey cannot unlock the ML-DSA key.");
  }
  const seed = new Uint8Array(pt);
  if (seed.length !== SEED_LEN) throw new Error("the unlocked seed is not 32 bytes");
  return seed;
}

/** How a record keeps its seed. */
export type Custody =
  /** AES-GCM under the passkey's PRF output. */
  | { kind: "prf"; credentialId: string; salt: string; iv: string; ciphertext: string }
  /** In clear: the dev fallback for an authenticator without PRF. */
  | { kind: "dev-raw"; seed: string };

/** What the wallet stores for one enrolled ML-DSA key. Hex throughout. */
export interface KeyRecord {
  v: 1;
  publicKey: string;
  /** `sha256(publicKey)`, the signer key on chain. */
  commitment: string;
  custody: Custody;
  /** The holder typed back words of the 24-word phrase. Until then the page
   *  keeps asking. */
  backupConfirmed: boolean;
}

export async function prfRecord(args: {
  seed: Uint8Array;
  publicKey: Uint8Array;
  commitment: Uint8Array;
  credentialId: Uint8Array;
  salt: Uint8Array;
  prfOutput: Uint8Array;
}): Promise<KeyRecord> {
  const sealed = await sealSeed(args.seed, args.prfOutput);
  return {
    v: 1,
    publicKey: bytesToHex(args.publicKey),
    commitment: bytesToHex(args.commitment),
    custody: {
      kind: "prf",
      credentialId: bytesToHex(args.credentialId),
      salt: bytesToHex(args.salt),
      iv: bytesToHex(sealed.iv),
      ciphertext: bytesToHex(sealed.ciphertext),
    },
    backupConfirmed: false,
  };
}

export function devRawRecord(args: { seed: Uint8Array; publicKey: Uint8Array; commitment: Uint8Array }): KeyRecord {
  return {
    v: 1,
    publicKey: bytesToHex(args.publicKey),
    commitment: bytesToHex(args.commitment),
    custody: { kind: "dev-raw", seed: bytesToHex(args.seed) },
    backupConfirmed: false,
  };
}

/** The record's seed. A `prf` record needs `prfOutput`, from a passkey
 *  ceremony evaluating the record's salt. */
export async function recordSeed(record: KeyRecord, prfOutput?: Uint8Array): Promise<Uint8Array> {
  if (record.custody.kind === "dev-raw") return hexToBytes(record.custody.seed);
  if (!prfOutput) throw new Error("Unlocking this key needs the passkey.");
  return openSeed(
    { iv: hexToBytes(record.custody.iv), ciphertext: hexToBytes(record.custody.ciphertext) },
    prfOutput,
  );
}

/** Parse a stored record; `null` for anything that is not one. */
export function parseKeyRecord(raw: string | null): KeyRecord | null {
  if (raw === null) return null;
  try {
    const r = JSON.parse(raw) as KeyRecord;
    const hex = (s: unknown, bytes?: number) =>
      typeof s === "string" && /^[0-9a-f]*$/.test(s) && (bytes === undefined || s.length === bytes * 2);
    if (r.v !== 1 || !hex(r.publicKey, 1952) || !hex(r.commitment, 32) || typeof r.backupConfirmed !== "boolean") {
      return null;
    }
    const c = r.custody;
    if (c?.kind === "dev-raw" && hex(c.seed, SEED_LEN)) return r;
    if (c?.kind === "prf" && hex(c.credentialId) && hex(c.salt, SALT_LEN) && hex(c.iv, IV_LEN) && hex(c.ciphertext)) {
      return r;
    }
    return null;
  } catch {
    return null;
  }
}
