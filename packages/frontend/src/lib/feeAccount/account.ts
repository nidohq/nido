/**
 * This browser's fee account for an account: the record its passkey keeps
 * (`feeAccount.loadFeeAccountRecord`) and the key a signing ceremony brings
 * back, checked against that record before it signs anything.
 */

import type { Keypair } from '@stellar/stellar-sdk';
import { feeAccount, loadCredential } from '@nidohq/passkey-sdk';
import { FEE_BUDGET_CONTRACT } from './config';

/** An account's fee account as this browser knows it, once enrolled. */
export interface EnrolledFeeAccount {
  account: string;
  /** This browser's passkey for the account, hex. */
  passkey: string;
  record: feeAccount.FeeAccountRecord & { index: number };
}

/** The account's enrolled fee account on this browser, or `null`: no
 *  passkey here, no record for it under this build's fee-budget contract
 *  (a record from another instance does not count), or enrollment not
 *  finished. */
export function enrolledFeeAccount(
  account: string,
  store?: Pick<Storage, 'getItem'>,
): EnrolledFeeAccount | null {
  const cred = loadCredential(account);
  if (!cred) return null;
  const record = feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, account, cred.publicKey, store);
  if (!record || record.index === null) return null;
  return { account, passkey: cred.publicKey, record: { ...record, index: record.index } };
}

/** The PRF salt a signing ceremony must evaluate for this fee account, or
 *  `undefined` when its key is kept in this browser. */
export function feePrfSalt(fee: EnrolledFeeAccount): Uint8Array | undefined {
  return fee.record.source === 'prf-v1' ? feeAccount.FEE_DERIVATION_V1.prfSalt : undefined;
}

/** This passkey and browser cannot produce the key of the F the record
 *  names. Nothing was sent. */
export class FeeKeyUnavailable extends Error {
  constructor(why: string) {
    super(`${why} To pay fees without the fee account, close it on the Fees page.`);
    this.name = 'FeeKeyUnavailable';
  }
}

/** The fee account's key, from the ceremony's PRF output or this browser,
 *  and only if it is the F the record names (`FeeKeyUnavailable` otherwise).
 *  A derived F whose key this browser also keeps (its PRF output came from
 *  `create()` and no `get()` has given it again) signs with the kept key
 *  when the ceremony's output gives another F or none. */
export function feeKeypairFor(
  fee: EnrolledFeeAccount,
  prfOutput: Uint8Array | null,
  store?: Pick<Storage, 'getItem' | 'setItem'>,
): Keypair {
  let kp: Keypair;
  if (fee.record.source === 'prf-v1') {
    const derived = prfOutput ? feeAccount.deriveFeeKeypair(prfOutput) : null;
    const kept = derived?.publicKey() === fee.record.feeAccount ? null : feeAccount.keptFeeKeypair(fee.account, fee.passkey, store);
    if (kept?.publicKey() === fee.record.feeAccount) return kept;
    if (!derived) {
      throw new FeeKeyUnavailable(
        "This passkey gave no key for your Nido's fee account here, so nothing was sent. " +
          'Try again, or sign on the device you turned the fee account on with.',
      );
    }
    kp = derived;
  } else {
    kp = feeAccount.localFeeKeypair(fee.account, fee.passkey, store);
  }
  if (kp.publicKey() !== fee.record.feeAccount) {
    throw new FeeKeyUnavailable(
      "This device's passkey gives a different fee account than the one your Nido uses, so nothing was sent.",
    );
  }
  return kp;
}
