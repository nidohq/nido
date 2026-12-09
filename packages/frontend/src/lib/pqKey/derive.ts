/**
 * The account's main ML-DSA key, derived from its passkey: nothing is stored.
 *
 *   seed = HKDF-SHA256(ikm = PRF(credential, prfSalt), salt = none, info)
 *   key  = ml_dsa65.keygen(seed)            (key.ts)
 *
 * The PRF output is a function of the passkey's own secret, so a synced
 * passkey brings the same key to the owner's other devices, and deleting the
 * passkey loses it. The account's document holds only `sha256(public key)`,
 * which every device checks before it signs (`keyForCommitment`): a provider
 * that answers with a different PRF output on another device (an iCloud
 * Keychain report, a provider migration) shows up as "this device can't sign",
 * never as a new key.
 *
 * The PRF salt and the HKDF `info` are pinned in the account record this
 * device keeps (`MainKeyRecord`); a device with no record uses `DERIVATION_V1`.
 * Changing either one is a key rotation, so a later version is a new signer
 * in the document, not a new reading of this one.
 */

import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { nidoKey } from '@nidohq/passkey-sdk';
import { keyFromSeed, SEED_LEN, type MlDsaKey } from './key';
import { PRF_OUTPUT_LEN } from './prf';

/** How a seed is derived from the passkey's PRF output. */
export interface Derivation {
  /** The PRF extension's `eval.first` input. */
  prfSalt: Uint8Array;
  /** HKDF-SHA256's `info`. */
  info: string;
}

const utf8 = (s: string) => new TextEncoder().encode(s);

/** The first (and so far only) derivation. */
export const DERIVATION_V1: Derivation = Object.freeze({
  prfSalt: utf8('nido/mldsa/main/prf/v1'),
  info: 'nido/mldsa/main/v1',
});

/** The 32-byte keygen seed for a PRF output. */
export function deriveSeed(prfOutput: Uint8Array, d: Derivation): Uint8Array {
  if (prfOutput.length !== PRF_OUTPUT_LEN) throw new Error(`a PRF output is ${PRF_OUTPUT_LEN} bytes`);
  return hkdf(sha256, prfOutput, undefined, utf8(d.info), SEED_LEN);
}

/** The ML-DSA-65 key a PRF output determines. */
export function deriveMainKey(prfOutput: Uint8Array, d: Derivation): MlDsaKey {
  return keyFromSeed(deriveSeed(prfOutput, d));
}

/** The passkey returned no usable PRF output. */
export class NoPrf extends Error {
  constructor() {
    super("This passkey can't add post-quantum protection: it gave no WebAuthn PRF output.");
    this.name = 'NoPrf';
  }
}

/** A second, independent read of the PRF output differed from the first, so
 *  the key it would derive can't be trusted to come back. */
export class PrfMismatch extends Error {
  constructor() {
    super(
      'Your passkey gave a different post-quantum key on a second try, so it was not added. ' +
        'Your Nido stays protected by your passkey alone.',
    );
    this.name = 'PrfMismatch';
  }
}

/** This device's passkey does not give the key the account holds. Nothing
 *  was signed with the post-quantum key and nothing was sent. */
export class DeviceCantSign extends Error {
  constructor(readonly reason: 'no-prf' | 'mismatch') {
    super(
      "This device can't sign for this Nido. " +
        (reason === 'no-prf'
          ? 'Its passkey gives no post-quantum key here'
          : 'Its passkey gives a different post-quantum key here than the one your Nido holds') +
        ', so nothing was sent. Sign on the device you set this Nido up on, or try again and choose ' +
        '"use a phone or tablet" in the passkey prompt to scan a code with that phone.',
    );
    this.name = 'DeviceCantSign';
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** Rule 3 of deriving safely: a second, independent `get()` must give the
 *  same PRF output as the first before the key is enrolled. Throws `NoPrf`
 *  when the second gave none and `PrfMismatch` when it differs. */
export function confirmSecondRead(first: Uint8Array, second: Uint8Array | null): void {
  if (!second) throw new NoPrf();
  if (!sameBytes(first, second)) throw new PrfMismatch();
}

/** Rule 4: the key this device derives, only if its commitment is the one
 *  the account holds (`commitment`, hex). Throws `DeviceCantSign`
 *  otherwise. */
export function keyForCommitment(prfOutput: Uint8Array | null, d: Derivation, commitment: string): MlDsaKey {
  if (!prfOutput) throw new DeviceCantSign('no-prf');
  const key = deriveMainKey(prfOutput, d);
  if (bytesToHex(key.commitment) !== commitment.toLowerCase()) throw new DeviceCantSign('mismatch');
  return key;
}

/** What this device keeps about the account's main key: no secret, only how
 *  to derive it and what the chain should hold. */
export interface MainKeyRecord {
  v: 1;
  /** `Derivation.prfSalt`, hex. */
  prfSalt: string;
  info: string;
  /** `sha256(public key)`, hex. */
  commitment: string;
  verifier: string;
  verifierName: string;
  /** Set while the enrolling change may still land. */
  pendingUntil?: number;
}

const recordKey = (account: string) => nidoKey(`pq-main:${account}`);

export function mainKeyRecord(
  d: Derivation,
  key: Pick<MlDsaKey, 'commitment'>,
  verifier: { verifier: string; verifierName: string },
): MainKeyRecord {
  return {
    v: 1,
    prfSalt: bytesToHex(d.prfSalt),
    info: d.info,
    commitment: bytesToHex(key.commitment),
    verifier: verifier.verifier,
    verifierName: verifier.verifierName,
  };
}

export function loadMainKeyRecord(
  account: string,
  store: Pick<Storage, 'getItem'> = localStorage,
): MainKeyRecord | null {
  try {
    const raw = store.getItem(recordKey(account));
    if (!raw) return null;
    const r = JSON.parse(raw) as Partial<MainKeyRecord>;
    if (r.v !== 1 || typeof r.prfSalt !== 'string' || typeof r.info !== 'string') return null;
    if (typeof r.commitment !== 'string' || !/^[0-9a-f]{64}$/.test(r.commitment)) return null;
    if (typeof r.verifier !== 'string' || typeof r.verifierName !== 'string') return null;
    hexToBytes(r.prfSalt);
    return r as MainKeyRecord;
  } catch {
    return null;
  }
}

export function saveMainKeyRecord(
  account: string,
  record: MainKeyRecord,
  store: Pick<Storage, 'setItem'> = localStorage,
): void {
  store.setItem(recordKey(account), JSON.stringify(record));
}

export function forgetMainKeyRecord(account: string, store: Pick<Storage, 'removeItem'> = localStorage): void {
  store.removeItem(recordKey(account));
}

/** The derivation a record pins, or `DERIVATION_V1` without one. */
export function derivationOf(record: MainKeyRecord | null): Derivation {
  return record ? { prfSalt: hexToBytes(record.prfSalt), info: record.info } : DERIVATION_V1;
}
