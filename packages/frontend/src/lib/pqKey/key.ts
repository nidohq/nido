/**
 * An ML-DSA-65 (FIPS 204) signer for a Perch account, in the format of
 * Perch's `perch-mldsa-verifier` (crates/perch-mldsa-verifier/src/lib.rs at
 * Perch main 1fb14767):
 *
 * - The signer's `key` is `sha256(public_key)`: an encoded ML-DSA-65 public
 *   key is 1,952 bytes, over the 256-byte cap on an external signer's key, so
 *   the account holds a commitment and every signature carries the key.
 * - `sig_data` is the XDR of `MlDsaSigData { public_key, signature }`, a
 *   Soroban struct: an `ScMap` with Symbol keys in name order.
 * - The signature is pure ML-DSA.Sign with the context `nido-mldsa-v1` over
 *   the 32-byte digest the account hands its verifiers (perch-js
 *   `signingDigest`).
 *
 * The key is kept as its 32-byte keygen seed (`ml_dsa65.keygen(seed)` is
 * deterministic); `custody.ts` keeps the seed.
 */

import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";

/** The verifier's `SIG_CONTEXT`. */
export const MLDSA_CONTEXT = new TextEncoder().encode("nido-mldsa-v1");
export const SEED_LEN = 32;
export const PUBLIC_KEY_LEN = 1952;
export const SIGNATURE_LEN = 3309;
/** What the account hands a verifier: perch-js `signingDigest`. */
export const DIGEST_LEN = 32;

export interface MlDsaKey {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  /** `sha256(publicKey)`: the signer's `key` in the account document. */
  commitment: Uint8Array;
}

/** The key a 32-byte seed determines. */
export function keyFromSeed(seed: Uint8Array): MlDsaKey {
  if (seed.length !== SEED_LEN) throw new Error(`an ML-DSA seed is ${SEED_LEN} bytes`);
  const { publicKey, secretKey } = ml_dsa65.keygen(seed);
  return { publicKey, secretKey, commitment: sha256(publicKey) };
}

/** A fresh 32-byte seed from the platform CSPRNG. */
export function newSeed(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(SEED_LEN));
}

/** Sign the account's 32-byte auth digest with the verifier's context. */
export function signDigest(key: MlDsaKey, digest: Uint8Array): Uint8Array {
  if (digest.length !== DIGEST_LEN) throw new Error(`the auth digest is ${DIGEST_LEN} bytes`);
  return ml_dsa65.sign(digest, key.secretKey, { context: MLDSA_CONTEXT });
}

/** Whether `signature` verifies as the on-chain verifier checks it. */
export function verifyDigest(publicKey: Uint8Array, digest: Uint8Array, signature: Uint8Array): boolean {
  return ml_dsa65.verify(signature, digest, publicKey, { context: MLDSA_CONTEXT });
}

/** `XDR(MlDsaSigData { public_key, signature })`: the bytes an ML-DSA signer
 *  contributes to the account's `AuthPayload`. */
export function sigDataBytes(publicKey: Uint8Array, signature: Uint8Array): Uint8Array {
  if (publicKey.length !== PUBLIC_KEY_LEN) throw new Error(`an ML-DSA-65 public key is ${PUBLIC_KEY_LEN} bytes`);
  if (signature.length !== SIGNATURE_LEN) throw new Error(`an ML-DSA-65 signature is ${SIGNATURE_LEN} bytes`);
  const map = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("public_key"), val: xdr.ScVal.scvBytes(Buffer.from(publicKey)) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("signature"), val: xdr.ScVal.scvBytes(Buffer.from(signature)) }),
  ]);
  return new Uint8Array(map.toXDR());
}

/** Read `sigDataBytes` back: its public key and signature. Throws on any
 *  other shape. */
export function parseSigData(bytes: Uint8Array): { publicKey: Uint8Array; signature: Uint8Array } {
  const val = xdr.ScVal.fromXdr(bytes);
  const entries = val.type === "scvMap" ? val.map : null;
  if (!entries || entries.length !== 2) throw new Error("sig_data: expected a two-field map");
  const field = (e: xdr.ScMapEntry, name: string): Uint8Array => {
    if (e.key.type !== "scvSymbol" || e.key.sym.toString() !== name || e.val.type !== "scvBytes") {
      throw new Error("sig_data: expected the fields public_key, signature");
    }
    return new Uint8Array(e.val.bytes.toBytes());
  };
  return { publicKey: field(entries[0]!, "public_key"), signature: field(entries[1]!, "signature") };
}

/** Sign `digest` and encode the result as `sig_data`. */
export function signSigData(key: MlDsaKey, digest: Uint8Array): Uint8Array {
  return sigDataBytes(key.publicKey, signDigest(key, digest));
}
