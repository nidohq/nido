/**
 * The fee account's key, F, derived from the account passkey: the
 * derivation stores nothing (what a browser keeps about F is `record.ts`).
 *
 *   seed = HKDF-SHA256(ikm = PRF(credential, prfSalt), salt = none, info)
 *   F    = ed25519 keypair from seed
 *
 * `prfSalt` is the one the account's ML-DSA main key evaluates
 * (`nido/mldsa/main/prf/v1`), so a single passkey ceremony returns one PRF
 * output that yields both keys; only the HKDF `info` differs, which keeps the
 * two keys independent. F has no authority over the account: it is a
 * transaction source and fee payer, refilled through the fee-budget entry the
 * account opened for it.
 *
 * Changing the salt or the label is a new F, so a later derivation is a new
 * fee account with its own budget entry, never a new reading of this one.
 */

import { Buffer } from 'buffer';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { Keypair } from '@stellar/stellar-sdk';

/** A WebAuthn PRF output's length, in bytes. */
export const PRF_OUTPUT_LEN = 32;

/** How F's seed is derived from the passkey's PRF output. */
export interface FeeDerivation {
  /** The PRF extension's `eval.first` input. */
  prfSalt: Uint8Array;
  /** HKDF-SHA256's `info`. */
  info: string;
}

const utf8 = (s: string) => new TextEncoder().encode(s);

/** The first derivation. Its salt is the ML-DSA main key's (see above). */
export const FEE_DERIVATION_V1: FeeDerivation = Object.freeze({
  prfSalt: utf8('nido/mldsa/main/prf/v1'),
  info: 'nido/fee/ed25519/v1',
});

/** The 32-byte ed25519 seed for a PRF output. */
export function feeSeed(prfOutput: Uint8Array, d: FeeDerivation = FEE_DERIVATION_V1): Uint8Array {
  if (prfOutput.length !== PRF_OUTPUT_LEN) throw new Error(`a PRF output is ${PRF_OUTPUT_LEN} bytes`);
  return hkdf(sha256, prfOutput, undefined, utf8(d.info), 32);
}

/** The fee account a PRF output determines. */
export function deriveFeeKeypair(prfOutput: Uint8Array, d: FeeDerivation = FEE_DERIVATION_V1): Keypair {
  return Keypair.fromRawEd25519Seed(Buffer.from(feeSeed(prfOutput, d)));
}
