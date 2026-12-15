/**
 * Submitting from the fee account, F: F is the source and fee payer, and it
 * tops itself up from the account through its fee-budget entry first when
 * its balance is below the entry's `low`. The refill is F's own call (it is
 * the entry's executor), so it needs no passkey prompt.
 *
 * The transaction was built and signed by the account before F's key was
 * known (it comes back with the passkey's PRF output), so a refill uses the
 * sequence number the transaction was built with. The transaction is moved
 * to F's next sequence before F signs it; its authorization entries carry
 * their own nonces and are unaffected.
 */

import { Address, Contract, Keypair, Transaction, TransactionBuilder, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { feeAccount } from '@nidohq/passkey-sdk';
import { NATIVE_SAC_ID, NETWORK_PASSPHRASE, latestLedgerSequence } from '../network';
import { classicSubmitAndPoll } from '../signing/submit';
import { FEE_ACCOUNT_INCLUSION_FEE, FEE_ACCOUNT_RESERVE, FEE_BUDGET_CONTRACT } from './config';
import type { EnrolledFeeAccount } from './account';

/** F cannot pay this fee and the account's entry can no longer refill it. */
export class FeeBudgetEnded extends Error {
  constructor(readonly reason: Exclude<feeAccount.RefillRefusal, 'not-needed'>) {
    super(
      (reason === 'paused'
        ? "Your Nido's fee budget is paused"
        : reason === 'expired'
          ? "Your Nido's fee budget has expired"
          : "Your Nido's fee budget is used up") +
        ", and its fee account can't pay this action's network fee, so nothing was sent. Renew it on the Fees page.",
    );
    this.name = 'FeeBudgetEnded';
  }
}

/** F cannot pay this fee and the account could not fund a refill. */
export class FeeRefillFailed extends Error {
  constructor(cause: string) {
    super(
      "Your Nido couldn't top up its fee account, and the fee account can't pay this action's network fee, so nothing was sent.",
      { cause },
    );
    this.name = 'FeeRefillFailed';
  }
}

/** The network fee is more than F can pay even after a refill. */
export class FeeTooHigh extends Error {
  constructor(
    readonly fee: bigint,
    readonly spendable: bigint,
  ) {
    super(
      `This action's network fee (${xlm(fee)} XLM) is more than your fee account can pay ` +
        `(${xlm(spendable)} XLM), so nothing was sent. Try again when the network is less busy.`,
    );
    this.name = 'FeeTooHigh';
  }
}

function xlm(stroops: bigint): string {
  const whole = stroops / 10_000_000n;
  const frac = (stroops % 10_000_000n).toString().padStart(7, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** What a read-only call returns, simulated from F. */
async function read(server: rpc.Server, source: string, contract: string, fn: string, args: xdr.ScVal[]): Promise<xdr.ScVal> {
  const tx = new TransactionBuilder(await server.getAccount(source), {
    fee: '100',
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(new Contract(contract).call(fn, ...args))
    .setTimeout(0)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`Reading ${fn} failed: ${(sim as rpc.Api.SimulateTransactionErrorResponse).error}`);
  }
  const retval = (sim as rpc.Api.SimulateTransactionSuccessResponse).result?.retval;
  if (!retval) throw new Error(`Reading ${fn} returned nothing.`);
  return retval;
}

/** F's native balance in stroops, its base reserve included. */
export async function feeAccountBalance(server: rpc.Server, fee: string): Promise<bigint> {
  const v = await read(server, fee, NATIVE_SAC_ID, 'balance', [new Address(fee).toScVal()]);
  return BigInt(scValToNative(v) as bigint);
}

/** The account's entry `index`, as the contract reports it. */
export async function budgetStatus(
  server: rpc.Server,
  source: string,
  account: string,
  index: number,
): Promise<feeAccount.BudgetStatus> {
  return feeAccount.decodeStatus(
    await read(server, source, FEE_BUDGET_CONTRACT, 'status', feeAccount.statusArgs(account, index)),
  );
}

/** `tx` at sequence number `sequence`, unsigned. */
export function withSequence(tx: Transaction, sequence: bigint): Transaction {
  const v1 = xdr.expectUnionVariant(tx.toEnvelope(), 'envelopeTypeTx').v1;
  const env = xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({ tx: new xdr.Transaction({ ...v1.tx, seqNum: sequence }), signatures: [] }),
  );
  return new Transaction(env, NETWORK_PASSPHRASE);
}

/**
 * F's `refill(C, index)`, submitted and confirmed. Returns the failure,
 * with nothing sent, when the account cannot fund it (simulation fails).
 */
async function refill(
  server: rpc.Server,
  kp: Keypair,
  fee: EnrolledFeeAccount,
  checkFee: (fee: bigint) => void,
): Promise<FeeRefillFailed | null> {
  const simTx = new TransactionBuilder(await server.getAccount(kp.publicKey()), {
    fee: String(FEE_ACCOUNT_INCLUSION_FEE),
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(feeAccount.refillOperation(FEE_BUDGET_CONTRACT, fee.account, fee.record.index))
    .setTimeout(0)
    .build();
  const sim = await server.simulateTransaction(simTx);
  if (rpc.Api.isSimulationError(sim)) {
    return new FeeRefillFailed((sim as rpc.Api.SimulateTransactionErrorResponse).error);
  }
  await classicSubmitAndPoll(rpc.assembleTransaction(simTx, sim).build(), kp, server, checkFee);
  return null;
}

/**
 * Refuses a fee above what F can spend out of `balance`, with `unfunded`
 * when F went without a refill.
 */
function feeFits(balance: bigint, unfunded: FeeBudgetEnded | FeeRefillFailed | null): (fee: bigint) => void {
  const spendable = balance - FEE_ACCOUNT_RESERVE;
  return (fee) => {
    if (fee <= spendable) return;
    throw unfunded ?? new FeeTooHigh(fee, spendable);
  };
}

/**
 * Submit `assembledTx` (built with F as its source, the account's
 * authorization already injected) from F: refill F first when it is below
 * `low` and its entry is live, then re-simulate, sign and send
 * (`classicSubmitAndPoll`). An ended entry is not refilled, nor is one the
 * account cannot fund, and F still pays while it can. Every fee F pays is
 * checked as refitted, before F signs: one that does not fit is refused, as
 * `FeeBudgetEnded` when the entry has ended and `FeeRefillFailed` when the
 * account could not fund the refill.
 */
export async function feeAccountSubmitAndPoll(
  assembledTx: Transaction,
  kp: Keypair,
  fee: EnrolledFeeAccount,
  server: rpc.Server,
): Promise<rpc.Api.SendTransactionResponse> {
  const f = kp.publicKey();
  let balance = await feeAccountBalance(server, f);
  const status = await budgetStatus(server, f, fee.account, fee.record.index);
  let unfunded: FeeBudgetEnded | FeeRefillFailed | null = null;
  if (balance < status.config.low) {
    const refusal = feeAccount.refillRefusal(status, balance, await latestLedgerSequence(server));
    if (refusal && refusal !== 'not-needed') {
      unfunded = new FeeBudgetEnded(refusal);
    } else {
      unfunded = await refill(server, kp, fee, feeFits(balance, null));
      if (!unfunded) balance = await feeAccountBalance(server, f);
    }
  }

  const next = BigInt((await server.getAccount(f)).sequenceNumber()) + 1n;
  return classicSubmitAndPoll(withSequence(assembledTx, next), kp, server, feeFits(balance, unfunded));
}
