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

import { Account, Address, Contract, Keypair, Operation, Transaction, TransactionBuilder, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { feeAccount } from '@nidohq/passkey-sdk';
import { NATIVE_SAC_ID, NETWORK_PASSPHRASE, latestLedgerSequence } from '../network';
import { SubmitFailed, SubmitOutcomeUnknown, classicSubmitAndPoll, type SendHooks } from '../signing/submit';
import { accountAuthEntry } from '../signing/authReview';
import { FEE_ACCOUNT_INCLUSION_FEE, FEE_ACCOUNT_RESERVE, FEE_BUDGET_CONTRACT, REFILL_HEADROOM } from './config';
import type { EnrolledFeeAccount } from './account';
import { formatXlm } from './text';

/** F cannot pay this fee and the account's entry can no longer refill it. */
export class FeeBudgetEnded extends Error {
  constructor(readonly reason: Exclude<feeAccount.RefillRefusal, 'not-needed'>) {
    super(
      (reason === 'closed'
        ? "Your Nido's fee budget is closed"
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

/** F cannot pay this fee, nor the fee of its own refill. */
export class FeeAccountTooLow extends Error {
  constructor() {
    super("Your Nido's fee account is too low to top itself up or to pay this action's network fee, so nothing was sent.");
    this.name = 'FeeAccountTooLow';
  }
}

/** The network fee is more than F can pay even after a refill. */
export class FeeTooHigh extends Error {
  constructor(
    readonly fee: bigint,
    readonly spendable: bigint,
  ) {
    super(
      `This action's network fee (${formatXlm(fee)} XLM) is more than your fee account can pay ` +
        `(${formatXlm(spendable)} XLM), so nothing was sent. Try again when the network is less busy.`,
    );
    this.name = 'FeeTooHigh';
  }
}

/** A read-only call's raw return value, simulated from `source`; throws
 *  when the simulation fails. */
export async function read(server: rpc.Server, source: string, contract: string, fn: string, args: xdr.ScVal[]): Promise<xdr.ScVal> {
  const tx = new TransactionBuilder(new Account(source, '0'), {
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
 * `signed`'s invocation and its signed authorization, as a transaction with
 * F as its source, for `feeAccountSubmitAndPoll`: how a dApp's transaction
 * signed on `/sign/` is paid for, built for whatever source the dApp chose.
 * Refused, with nothing sent, unless its one authorization entry is
 * `account`'s address credential: an entry standing for the transaction's
 * source would stand for F once F is the source. With `maxLedger`, the
 * transaction is valid only before that ledger.
 */
export function feeAccountInvocation(
  signed: Transaction,
  account: string,
  f: string,
  opts: { maxLedger?: number } = {},
): Transaction {
  const ops = xdr.expectUnionVariant(signed.toEnvelope(), 'envelopeTypeTx').v1.tx.operations;
  const body = ops.length === 1 ? ops[0]!.body : null;
  const op = body?.type === 'invokeHostFunction' ? xdr.expectUnionVariant(body, 'invokeHostFunction').invokeHostFunctionOp : null;
  if (!op) throw new Error('unreachable: a signed dApp transaction that is not one contract call');
  if (op.auth.length !== 1) {
    throw new Error(
      "This transaction asks for authorization beyond your Nido's own, which its fee account can't pay for, so nothing was sent.",
    );
  }
  accountAuthEntry(op.auth, account);
  const builder = new TransactionBuilder(new Account(f, '0'), {
    fee: String(FEE_ACCOUNT_INCLUSION_FEE),
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(Operation.invokeHostFunction({ func: op.hostFunction, auth: op.auth }))
    .setTimeout(0);
  if (opts.maxLedger !== undefined) builder.setLedgerbounds(0, opts.maxLedger);
  return builder.build();
}

/**
 * F's `refill(C, index)`, submitted and confirmed. Returns the failure,
 * with nothing sent, when the account cannot fund it (simulation fails) or
 * F cannot pay the refill's fee out of `balance`. A refill that failed or
 * whose outcome is unknown throws a plain error: the action itself was not
 * sent, so it can be approved again.
 */
async function refill(
  server: rpc.Server,
  kp: Keypair,
  fee: EnrolledFeeAccount,
  balance: bigint,
): Promise<FeeRefillFailed | FeeAccountTooLow | null> {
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
  const tooLow = new FeeAccountTooLow();
  try {
    await classicSubmitAndPoll(rpc.assembleTransaction(simTx, sim).build(), kp, server, (refitted) => {
      if (refitted > balance - FEE_ACCOUNT_RESERVE) throw tooLow;
    });
  } catch (e) {
    if (e === tooLow) return tooLow;
    if (e instanceof SubmitOutcomeUnknown) {
      throw new Error(`Your Nido's fee account refill was sent but not confirmed, so nothing else was sent. (${e.message})`);
    }
    if (e instanceof SubmitFailed) {
      throw new Error(`Your Nido's fee account refill failed, so nothing else was sent. (${e.message})`);
    }
    throw e;
  }
  return null;
}

type Unfunded = FeeBudgetEnded | FeeRefillFailed | FeeAccountTooLow;

/**
 * Refuses a fee above what F can spend out of `balance`: everything above its
 * reserve and `REFILL_HEADROOM`, so F can always pay its next refill's fee.
 * When F went without a refill the refusal is `unfunded`.
 */
function feeFits(balance: bigint, unfunded: Unfunded | null): (fee: bigint) => void {
  const spendable = balance - FEE_ACCOUNT_RESERVE - REFILL_HEADROOM;
  return (fee) => {
    if (fee <= spendable) return;
    throw unfunded ?? new FeeTooHigh(fee, spendable);
  };
}

/**
 * Submit `assembledTx` (built with F as its source, the account's
 * authorization already injected) from F: refill F first when it is below
 * `low` and its entry is live, then re-simulate, sign and send
 * (`classicSubmitAndPoll`). F goes without a refill when the entry has
 * ended, the account cannot fund it, or F cannot pay the refill's fee; it
 * then still pays. Either way F pays only while the fee leaves it
 * `REFILL_HEADROOM` above its reserve, so a later refill fits. Every fee F
 * pays is checked as refitted, before F signs: one that does not fit is
 * refused, as `FeeBudgetEnded`, `FeeRefillFailed` or `FeeAccountTooLow` when
 * F went without a refill and as `FeeTooHigh` otherwise. `opts.checkFee`
 * sees the fee first and may refuse it too; `opts.beforeSend` and
 * `opts.onSent` wrap the action's send (`SendHooks`), not a refill's.
 */
export async function feeAccountSubmitAndPoll(
  assembledTx: Transaction,
  kp: Keypair,
  fee: EnrolledFeeAccount,
  server: rpc.Server,
  opts: SendHooks & { checkFee?: (fee: bigint) => void } = {},
): Promise<rpc.Api.SendTransactionResponse> {
  const f = kp.publicKey();
  let balance = await feeAccountBalance(server, f);
  const status = await budgetStatus(server, f, fee.account, fee.record.index);
  let unfunded: Unfunded | null = null;
  if (balance < status.config.low) {
    const refusal = feeAccount.refillRefusal(status, balance, await latestLedgerSequence(server));
    if (refusal && refusal !== 'not-needed') {
      unfunded = new FeeBudgetEnded(refusal);
    } else {
      unfunded = await refill(server, kp, fee, balance);
      if (!unfunded) balance = await feeAccountBalance(server, f);
    }
  }

  const next = BigInt((await server.getAccount(f)).sequenceNumber()) + 1n;
  const fits = feeFits(balance, unfunded);
  const check = opts.checkFee;
  return classicSubmitAndPoll(
    withSequence(assembledTx, next),
    kp,
    server,
    check
      ? (refitted) => {
          check(refitted);
          fits(refitted);
        }
      : fits,
    opts,
  );
}
