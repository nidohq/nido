/**
 * Creating an account with a fee account (testnet builds where
 * `feeAccountEnabled()`): every transaction setup sends is paid by F,
 * never the relayer.
 *
 * 1. Before deploy, `feeAccountPrf` settles the PRF output F is derived
 *    from: the one the post-quantum plan already read, otherwise one more
 *    read (`create()`'s output where it gave one, `firstReadFrom`); `null`
 *    (a key kept in this browser) where the passkey has none.
 * 2. `createFeeAccount` (enroll.ts) records F, not yet enrolled. The page
 *    then asks the person to fund F ("Fund your Nido": a deposit to F's
 *    address, or Friendbot on testnet) with at least
 *    `SETUP_FUNDING_MINIMUM`, before anything else is sent. An F derived from `create()`'s output
 *    (`derivedFromCreate`) has its key kept in this browser too, until the
 *    account's first document confirms that output with a `get()`
 *    (`confirmFeeKey`); a different read there leaves it kept, and setup
 *    goes on with the same F, its key from this browser.
 * 3. F submits the factory's `create_account` (`NewAccountChain.invokeAs`)
 *    and, for a hybrid account, the account's first document.
 * 4. `finishNewFeeAccount`: F sends the account its starting balance,
 *    keeping its reserve, the budget's `target` and one budget call
 *    (`FEE_ACCOUNT_KEEPS`), then `enrollFeeAccount` opens the account's
 *    entry and approves its allowance, two passkey prompts, paid by F.
 *    Nothing taps for these prompts, and a browser may refuse them (Firefox
 *    does whenever the page is not the active tab) or the user may close
 *    one: `finalizeRefusal` turns that into a tap to continue, with the
 *    account already created and funded.
 *
 * Where the factory takes one-step setup (onestep.ts), step 3 is one
 * transaction that also applies the first document, opens the entry and
 * approves the allowance, one passkey prompt, and step 4 finds both on
 * chain: F grants the account its allowance unless that call already made
 * the grant (onestep.ts), then sends it everything above what F keeps, net
 * of the transfer's own fee, with no prompt.
 *
 * Every step can run again: F is created once, the starting balance moves
 * only while F holds more than it keeps, and enrollment adopts the entry an
 * earlier attempt opened.
 */

import type { Keypair } from '@stellar/stellar-sdk';
import { feeAccount } from '@nidohq/passkey-sdk';
import type { MainKeyPlan } from '../newAccount/hybridSetup';
import {
  confirmSecondRead,
  DERIVATION_V1,
  forgetMainKeyRecord,
  loadMainKeyRecord,
  mainKeyRecord,
  NoPrf,
  PrfMismatch,
  saveMainKeyRecord,
} from '../pqKey/derive';
import { currentUserAgent, prfBlockedHere } from '../pqKey/prf';
import { transferOperation, type NewAccountChain } from './chain';
import { FEE_ACCOUNT_KEEPS, FEE_BUDGET_CONTRACT } from './config';
import {
  createFeeAccount,
  enrollFeeAccount,
  liveEntryFor,
  openAndApprove,
  surplusAbove,
  type EnrollStep,
} from './enroll';
import { TRANSFER_FEE } from './onestep';

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** The PRF output F is derived from, settled before deploy. A hybrid plan
 *  already read it; a passkey that reported no PRF at `create()`, a plan
 *  that found none or was not asked here, or a browser that must not be
 *  asked (`prfBlockedHere`; `userAgent` and `store` default to this
 *  browser's), has none (`null`). Otherwise `read` makes one more read. */
export async function feeAccountPrf(
  plan: MainKeyPlan | null,
  prfEnabledAtCreate: boolean | undefined,
  read: () => Promise<Uint8Array | null>,
  userAgent: string = currentUserAgent(),
  store?: Pick<Storage, 'getItem'> | null,
): Promise<Uint8Array | null> {
  if (plan?.kind === 'hybrid') return plan.firstPrf;
  if (prfEnabledAtCreate === false) return null;
  if (plan?.kind === 'passkey-only' && plan.reason !== 'unavailable') return null;
  if (prfBlockedHere(userAgent, store)) return null;
  return read();
}

/** Whether F's PRF output `prf` is the one the passkey's `create()`
 *  returned (`createPrf`), not yet confirmed by a `get()`. */
export function derivedFromCreate(prf: Uint8Array | null, createPrf: Uint8Array | null): boolean {
  return !!prf && !!createPrf && prf.length === createPrf.length && prf.every((b, i) => b === createPrf[i]);
}

/** A `get()` gave the PRF output `prf` that F was derived from again (the
 *  account's first document, `enrolMainKey`): F's key comes back from the
 *  passkey, so this browser stops keeping it. Only where this browser's
 *  record names that F as `prf-v1`: an F recorded `local` signs with the
 *  kept key alone, and a kept key of another F is left alone. */
export function confirmFeeKey(
  account: string,
  passkey: string,
  prf: Uint8Array,
  store?: Pick<Storage, 'getItem' | 'removeItem'>,
): void {
  const fee = feeAccount.deriveFeeKeypair(prf).publicKey();
  const record = feeAccount.loadFeeAccountRecord(FEE_BUDGET_CONTRACT, account, passkey, store);
  if (record?.source !== 'prf-v1' || record.feeAccount !== fee) return;
  feeAccount.forgetKeptFeeKeypair(account, passkey, fee, store);
}

/**
 * One attempt at one-step setup (onestep.ts) for `plan`, a hybrid plan or
 * `null` for a passkey-only account, paid by the fee account `fee`. `send`
 * prepares, signs and submits the call; for a hybrid plan it is given the
 * second read to ask the passkey prompt for, which must hand its output to
 * `use` before anything is sent.
 *
 * The record pinning how the plan's key is derived is saved before `send`,
 * so a document that lands is never one this device forgot. An attempt that
 * sent nothing (the simulation failed, the prompt was closed, or the second
 * read refused the key) leaves the record as it found it, as `enrolMainKey`
 * does.
 *
 * A second read that gave the first read's output confirms F's key too
 * (`confirmFeeKey`). One that gave another or none returns that `NoPrf` or
 * `PrfMismatch`: nothing was sent, the caller sets the account up
 * passkey-only with the same F, and F's key is kept in this browser
 * (`keepFeeKeypair`), since no read has given its output twice. Returns
 * `null` once the call landed; any other failure is thrown.
 */
export async function attemptOnestep(args: {
  account: string;
  passkey: string;
  fee: Keypair;
  plan: Extract<MainKeyPlan, { kind: 'hybrid' }> | null;
  send(prf: { salt: Uint8Array; use(output: Uint8Array | null): void } | undefined): Promise<void>;
  store?: Store;
}): Promise<NoPrf | PrfMismatch | null> {
  const { account, passkey, plan } = args;
  if (!plan) {
    await args.send(undefined);
    return null;
  }
  const store = args.store ?? localStorage;
  const earlier = loadMainKeyRecord(account, store);
  saveMainKeyRecord(account, mainKeyRecord(DERIVATION_V1, plan.key, plan.verifier), store);
  let confirmed = false;
  try {
    await args.send({
      salt: DERIVATION_V1.prfSalt,
      use(output) {
        confirmSecondRead(plan.firstPrf, output);
        confirmed = true;
      },
    });
  } catch (err) {
    if (confirmed) throw err;
    if (earlier) saveMainKeyRecord(account, earlier, store);
    else forgetMainKeyRecord(account, store);
    if (!(err instanceof PrfMismatch || err instanceof NoPrf)) throw err;
    feeAccount.keepFeeKeypair(account, passkey, args.fee, store);
    return err;
  }
  confirmFeeKey(account, passkey, plan.firstPrf, store);
  return null;
}

/** The account's starting balance from an F holding `feeBalance`
 *  (Friendbot's 10,000 XLM): everything above what F keeps, or nothing
 *  below one budget call's fee, so a transfer that already landed is not
 *  repeated. */
export function startingBalance(feeBalance: bigint | null): bigint {
  return surplusAbove(feeBalance, FEE_ACCOUNT_KEEPS);
}

/** What setup itself costs F, in stroops (an estimate, 3 XLM): the
 *  factory's `create_account`, a hybrid account's first document, the
 *  starting-balance transfer, and the budget's `open` and `approve`, which
 *  F pays for itself when it can. */
export const SETUP_FEES = 30_000_000n;

/** The least F must hold before setup starts ("Fund your Nido"): what it
 *  keeps afterwards plus what setup costs. Anything above it becomes the
 *  account's starting balance. */
export const SETUP_FUNDING_MINIMUM = FEE_ACCOUNT_KEEPS + SETUP_FEES;

/** Roughly what the new account starts with once setup is done, from F's
 *  balance before setup: everything above `minimum` (setup's funding
 *  minimum: `SETUP_FUNDING_MINIMUM`, or one-step setup's simulated
 *  `onestepFundingMinimum`). An estimate, since setup's real fees vary;
 *  `startingBalance` decides the actual transfer. Shown on "Fund your Nido"
 *  so sending only the minimum isn't a surprise (nido#470). */
export function expectedStartingBalance(feeBalance: bigint | null, minimum: bigint = SETUP_FUNDING_MINIMUM): bigint {
  const left = (feeBalance ?? 0n) - minimum;
  return left > 0n ? left : 0n;
}

/** How much more F needs before setup can start: `0n` once its balance
 *  (`null` while F does not exist) reaches `minimum`. */
export function fundingShortfall(feeBalance: bigint | null, minimum: bigint = SETUP_FUNDING_MINIMUM): bigint {
  const short = minimum - (feeBalance ?? 0n);
  return short > 0n ? short : 0n;
}

/** After the account exists: F sends it its starting balance, then the
 *  account opens its entry and approves its allowance, paid by F. Returns
 *  the enrolled record. */
export async function finishNewFeeAccount(
  account: string,
  passkey: string,
  deps: {
    chain: NewAccountChain;
    prf: Uint8Array | null;
    /** Passed to `createFeeAccount`: `false` where the person funded F. */
    fund?: boolean;
    store?: Store;
    onStep?(step: EnrollStep): void;
  },
): Promise<feeAccount.FeeAccountRecord & { index: number }> {
  const { chain, prf, store } = deps;
  const { kp, source } = await createFeeAccount(account, passkey, { chain, prf, fund: deps.fund, store });
  const fee = kp.publicKey();

  if ((await liveEntryFor(account, fee, chain)) >= 0) {
    // One-step setup opened the entry and approved the allowance, and made
    // F's grant where the factory takes it (create_and_enroll_version 2):
    // F grants the account its own only where that read finds none, then
    // sends it all F does not keep, net of the transfer's fee, so F ends at
    // its keep.
    const record = await openAndApprove(account, passkey, kp, source, { chain, store, onStep: deps.onStep });
    const amount = surplusAbove(await chain.balance(fee), FEE_ACCOUNT_KEEPS + TRANSFER_FEE);
    if (amount > 0n) await chain.invokeAs(kp, transferOperation(fee, account, amount));
    return record;
  }

  const amount = startingBalance(await chain.balance(fee));
  if (amount > 0n) await chain.invokeAs(kp, transferOperation(fee, account, amount));

  return enrollFeeAccount(account, passkey, { chain, readPrf: async () => prf, store, onStep: deps.onStep });
}

/** What is left after `finishNewFeeAccount` threw `err`, its last step
 *  `step`, when `err` is a passkey prompt the browser refused or the user
 *  closed (WebAuthn's `NotAllowedError` or `AbortError`) at one of the two
 *  prompts `finishNewFeeAccount` itself makes: two confirmations (open,
 *  then approve) or one (approve, the entry already open). `null` for any
 *  other failure, a prompt refused at any other step included (the PRF
 *  read that comes before it after a reload). */
export function finalizeRefusal(err: unknown, step: EnrollStep | null): { left: 1 | 2 } | null {
  const name = typeof err === 'object' && err !== null ? (err as { name?: unknown }).name : undefined;
  if (name !== 'NotAllowedError' && name !== 'AbortError') return null;
  if (step === 'open') return { left: 2 };
  if (step === 'approve') return { left: 1 };
  return null;
}
