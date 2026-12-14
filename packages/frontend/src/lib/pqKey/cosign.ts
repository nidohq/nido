/**
 * Signing a hybrid rule: the passkey's assertion and the derived ML-DSA
 * key's signature over the same auth digest, from ONE passkey prompt.
 *
 * The prompt asks for the PRF output with the assertion; the key is derived
 * from it and used only if its commitment is the one the rule holds
 * (`keyForCommitment`), so a device whose provider answers differently never
 * signs and never submits (`DeviceCantSign`). After such a refusal the next
 * prompt for the account asks the browser to offer a phone over QR first
 * (`otherDeviceHint`).
 *
 * A rule is hybrid when it names, beside this passkey, an External signer
 * whose verifier the account's document names `perch-mldsa-verifier@…`: by
 * verifier, never by key length. A passkey-only rule costs no extra read.
 */

import { nidoKey, parsePolicyDocJson, perch } from '@nidohq/passkey-sdk';
import type { SignerKey } from '@stellar-registry/perch';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { NETWORK_PASSPHRASE, RPC_URL } from '../network';
import {
  DeviceCantSign,
  derivationOf,
  keyForCommitment,
  loadMainKeyRecord,
  saveMainKeyRecord,
  type Derivation,
  type MainKeyRecord,
} from './derive';
import { hasOtherExternalSigner, mlDsaVerifiersOf, ruleCosigners } from './hybrid';
import { signSigData } from './key';
import { currentUserAgent, prfBlockedHere } from './prf';

/** Thrown before any prompt where this browser would send the PRF read to
 *  security keys alone and the person hasn't chosen to try here
 *  (`prfBlockedHere`). */
export class BrowserCantSign extends Error {
  constructor() {
    super("This browser can't sign for this Nido. Open it in Safari or Chrome.");
    this.name = 'BrowserCantSign';
  }
}

/** The rule's ML-DSA signer, and how this device signs for it. */
export interface MainKeyCosigner {
  verifier: string;
  /** `sha256(public key)`, hex. */
  commitment: string;
  derivation: Derivation;
  /** The signer and its `sig_data` over `digest`, from the PRF output the
   *  same prompt returned. Throws `DeviceCantSign` (and asks the next prompt
   *  to offer another device) when this device's key is not the rule's. */
  sign(account: string, prfOutput: Uint8Array | null, digest: Uint8Array): { signer: SignerKey; signature: Uint8Array };
}

/** The ML-DSA verifiers the account's applied document names, address to
 *  `perch-mldsa-verifier@<version>`. */
export type DocVerifiers = (account: string) => Promise<ReadonlyMap<string, string>>;

export const appliedDocVerifiers: DocVerifiers = async (account) => {
  const { canonical } = await perch.readDocument({ account, rpcUrl: RPC_URL, networkPassphrase: NETWORK_PASSPHRASE });
  return mlDsaVerifiersOf(canonical ? parsePolicyDocJson(canonical) : null);
};

/** The derivation to use for `commitment`: the one this device's record pins
 *  when the record is for that key, else the current version's. */
function derivationFor(record: MainKeyRecord | null, commitment: string): Derivation {
  return derivationOf(record && record.commitment === commitment ? record : null);
}

/**
 * What a rule needs from this device besides its passkey (`passkeyHex`):
 * `null` for a passkey-only rule, or the derived key's cosigner. Throws when
 * the rule names a signer neither can sign for alongside an ML-DSA one, and
 * throws `BrowserCantSign` for a hybrid rule in a browser that would send
 * the passkey prompt to security keys alone.
 */
export async function mainKeyCosigner(
  account: string,
  ruleSigners: readonly SignerKey[],
  passkeyHex: string,
  deps: { docVerifiers?: DocVerifiers; store?: Pick<Storage, 'getItem' | 'setItem'>; userAgent?: string } = {},
): Promise<MainKeyCosigner | null> {
  if (!hasOtherExternalSigner(ruleSigners, passkeyHex)) return null;
  const verifiers = await (deps.docVerifiers ?? appliedDocVerifiers)(account);
  const { pq, others } = ruleCosigners(ruleSigners, passkeyHex, verifiers);
  if (!pq) return null;
  if (others > 0) {
    throw new Error("This rule needs a signer this device doesn't hold besides its passkey and post-quantum key.");
  }
  if (prfBlockedHere(deps.userAgent ?? currentUserAgent())) throw new BrowserCantSign();
  const store = deps.store ?? localStorage;
  const record = loadMainKeyRecord(account, store);
  const derivation = derivationFor(record, pq.commitment);
  return {
    verifier: pq.verifier,
    commitment: pq.commitment,
    derivation,
    sign(account, prfOutput, digest) {
      let key;
      try {
        key = keyForCommitment(prfOutput, derivation, pq.commitment);
      } catch (err) {
        if (err instanceof DeviceCantSign) preferOtherDevice(account);
        throw err;
      }
      clearOtherDevice(account);
      // Pin how this device derived the key the chain holds.
      if (!record || record.commitment !== pq.commitment) {
        saveMainKeyRecord(
          account,
          {
            v: 1,
            prfSalt: bytesToHex(derivation.prfSalt),
            info: derivation.info,
            commitment: pq.commitment,
            verifier: pq.verifier,
            verifierName: verifiers.get(pq.verifier) ?? '',
          },
          store,
        );
      }
      return {
        signer: { kind: 'external', verifier: pq.verifier, key: hexToBytes(pq.commitment) },
        signature: signSigData(key, digest),
      };
    },
  };
}

const otherDeviceKey = (account: string) => nidoKey(`pq-other-device:${account}`);

function session(): Storage | null {
  try {
    return sessionStorage;
  } catch {
    return null;
  }
}

/** Ask the account's next passkey prompt to offer a phone over QR first. */
export function preferOtherDevice(account: string): void {
  try {
    session()?.setItem(otherDeviceKey(account), '1');
  } catch {
    // best effort
  }
}

function clearOtherDevice(account: string): void {
  try {
    session()?.removeItem(otherDeviceKey(account));
  } catch {
    // best effort
  }
}

/** WebAuthn `hints` for the account's next prompt: `["hybrid"]` (a phone over
 *  QR) after this device could not sign, else none. */
export function otherDeviceHint(account: string): string[] | undefined {
  try {
    return session()?.getItem(otherDeviceKey(account)) === '1' ? ['hybrid'] : undefined;
  } catch {
    return undefined;
  }
}
