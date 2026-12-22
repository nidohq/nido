/**
 * A dApp's `submitOperations` request (SEP-43, `@nidohq/wallet-sdk`) in the
 * signing window, `/sign/?kind=ops`.
 *
 * The dApp sends one contract call; Nido builds the transaction around it
 * with the account's fee account F as its source, signs the account's
 * authorization with the passkey, and submits it from F. So, besides the
 * request checks the SDK also runs (`checkOperationsRequest`), the window
 * checks what only a simulation from F shows, before anything is signed
 * ({@link operationsSimulationCheck}): exactly one authorization entry, the
 * account's, rooted at the call; no source-account entry; nothing to
 * restore that the call cannot restore itself; a fee under
 * `MAX_TRANSACTION_FEE`. The fee is checked again as F is about to pay it.
 *
 * Every refusal before the account's signed authorization leaves the window
 * is the SEP-43 error the dApp gets. After that, the dApp always gets the
 * `requestId`: before the signed authorization first leaves the window, and
 * before each transaction is sent, the window hands the request over to the
 * dApp's SDK and waits for its ack (`confirmHandover`), so the dApp can
 * always tell the outcome with `getOperationsStatus`, even if this window
 * closes. With no ack, nothing is sent.
 */

import { Keypair, Operation, Transaction, TransactionBuilder, rpc, xdr, type Account } from '@stellar/stellar-sdk';
import {
  ErrorCode,
  HandoverUnconfirmed,
  checkFee,
  checkOperationsRequest,
  checkSimulatedAuth,
  walletError,
  type CheckedOperation,
  type Handover,
  type WalletError,
} from '@nidohq/wallet-sdk';
import type { SignedAuth } from '@nidohq/passkey-sdk/settle';
import {
  AuthTreeRefused,
  LedgerBoundTooNear,
  MIN_BOUNDED_EXPIRATION_OFFSET,
  SimulationFailed,
  previewTransactionAuth,
  signTransactionXdr,
  type SimulationCheck,
} from '../walletSign.js';
import { NETWORK_PASSPHRASE, RPC_URL } from '../network.js';
import { submitPathFor } from '../submitPath';
import { enrolledFeeAccount, feeKeypairFor, feePrfSalt, type EnrolledFeeAccount } from '../feeAccount/account';
import { FEE_ACCOUNT_INCLUSION_FEE } from '../feeAccount/config';
import { feeAccountInvocation, feeAccountSubmitAndPoll } from '../feeAccount/submit';
import type { SendHooks } from './submit';
import type { AuthNode } from './authReview.js';

/** A request Nido refuses, as the SEP-43 error the dApp gets. */
export class OperationsRefused extends Error {
  constructor(readonly error: WalletError) {
    super(error.message);
    this.name = 'OperationsRefused';
  }
}

/** The account has another signed authorization pending, so this one is not
 *  sent (nor, for a dApp's operations, handed over): the request waits for it.
 *  Shared by every sign request on the signing page. */
export class EarlierAuthPending extends Error {
  constructor() {
    super('An earlier approval from this account may still be used.');
    this.name = 'EarlierAuthPending';
  }
}

/** A `submitOperations` request as the window's URL carries it. */
export interface OperationsParams {
  operation: string;
  requestId: string | null;
  networkPassphrase: string | null;
  memo: string | null;
  preconditions: string | null;
}

/** The request in `/sign/?kind=ops&op=…&request=…&network=…[&memo=…][&preconditions=…]`. */
export function operationsParams(params: URLSearchParams): OperationsParams {
  return {
    operation: params.get('op') ?? '',
    requestId: params.get('request'),
    networkPassphrase: params.get('network'),
    memo: params.get('memo'),
    preconditions: params.get('preconditions'),
  };
}

/** Check the request in `p` for `account`: the call it asks for, or the
 *  refusal. A request must name its `requestId`. */
export function checkOperationsParams(
  p: OperationsParams,
  account: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): { ok: true; checked: CheckedOperation; requestId: string } | { ok: false; error: WalletError } {
  if (p.requestId === null) {
    return { ok: false, error: walletError(ErrorCode.INVALID_REQUEST, 'invalid-request-id', 'The request has no requestId.') };
  }
  const result = checkOperationsRequest(
    {
      operations: p.operation ? [p.operation] : [],
      address: account,
      requestId: p.requestId,
      ...(p.networkPassphrase !== null ? { networkPassphrase: p.networkPassphrase } : {}),
      ...(p.memo !== null ? { memo: p.memo } : {}),
      ...(p.preconditions !== null ? { preconditions: p.preconditions } : {}),
    },
    { account, networkPassphrase: NETWORK_PASSPHRASE, nowSeconds },
  );
  return result.ok ? { ok: true, checked: result.checked, requestId: p.requestId } : result;
}

/** The account's enrolled fee account, which pays for every request:
 *  `-5` when the account has not turned it on in this browser. */
export function operationsPayer(account: string): EnrolledFeeAccount {
  const payer = submitPathFor(account) === 'fee-account' ? enrolledFeeAccount(account) : null;
  if (payer) return payer;
  throw new OperationsRefused(
    walletError(
      ErrorCode.UNSUPPORTED,
      'fee-account-required',
      "Nido submits an app's operations from the account's own fee account, which this account has not turned on " +
        'in this browser. Turn it on from the Fees page in Nido and try again.',
    ),
  );
}

/** The transaction for `checked`, F as its source at F's next sequence. */
export function operationsTransaction(f: Account, checked: CheckedOperation): Transaction {
  const builder = new TransactionBuilder(f, {
    fee: String(FEE_ACCOUNT_INCLUSION_FEE),
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(checked.call), auth: [] }))
    .setTimeout(0);
  if (checked.maxLedger !== undefined) builder.setLedgerbounds(0, checked.maxLedger);
  return builder.build();
}

/**
 * What a simulation of `checked`'s transaction from F must show before the
 * account signs anything: one authorization entry, `account`'s, rooted at
 * the call; nothing the call cannot restore itself (an RPC that answers
 * with a separate restore step); a fee within `MAX_TRANSACTION_FEE`.
 */
export function operationsSimulationCheck(checked: CheckedOperation, account: string): SimulationCheck {
  return (sim) => {
    if (rpc.Api.isSimulationRestore(sim)) {
      throw new OperationsRefused(
        walletError(
          ErrorCode.UNSUPPORTED,
          'restore-unavailable',
          'This call needs archived contract data restored first, and this RPC server asks for a separate restore ' +
            'transaction, which Nido does not submit. Try again later, or restore the data yourself.',
        ),
      );
    }
    const auth = checkSimulatedAuth(sim.result?.auth ?? [], checked.call, account);
    if (auth) throw new OperationsRefused(auth);
    const fee = checkFee(BigInt(FEE_ACCOUNT_INCLUSION_FEE) + BigInt(sim.minResourceFee));
    if (fee) throw new OperationsRefused(fee);
  };
}

/** `checked`'s upper ledger bound, against the latest ledger `latest`:
 *  passed (`-3`), or too near for a signature to land before it (`-5`). */
export function ledgerBoundProblem(checked: CheckedOperation, latest: number): WalletError | undefined {
  if (checked.maxLedger === undefined) return undefined;
  if (checked.maxLedger <= latest + 1) {
    return walletError(ErrorCode.INVALID_REQUEST, 'preconditions-expired', "The request's ledger bound has already passed.");
  }
  if (checked.maxLedger - 1 - latest < MIN_BOUNDED_EXPIRATION_OFFSET) return tooNarrow();
  return undefined;
}

function tooNarrow(): WalletError {
  return walletError(
    ErrorCode.UNSUPPORTED,
    'preconditions-too-narrow',
    "The request's ledger bound is too near for the account's approval to land before it. Give a later bound.",
  );
}

/** Whether `e`, raised before anything left the window, ends the request:
 *  a refusal of the request itself, or a dApp that did not take the
 *  hand-over. Anything else (a dismissed passkey prompt, a network error)
 *  leaves it to approve again. */
export function endsRequest(e: unknown): boolean {
  return (
    e instanceof OperationsRefused ||
    e instanceof SimulationFailed ||
    e instanceof AuthTreeRefused ||
    e instanceof LedgerBoundTooNear ||
    e instanceof HandoverUnconfirmed
  );
}

/** The SEP-43 error for a refusal raised before anything left the window. */
export function operationsError(e: unknown): WalletError {
  if (e instanceof OperationsRefused) return e.error;
  if (e instanceof HandoverUnconfirmed) return walletError(ErrorCode.INTERNAL, 'dapp-unreachable', e.message);
  if (e instanceof SimulationFailed) {
    return walletError(ErrorCode.INVALID_REQUEST, 'simulation-failed', `The call fails in simulation. ${e.message}`);
  }
  // Nido refuses such a tree for every dApp: something it cannot do, not a malformed request.
  if (e instanceof AuthTreeRefused) return walletError(ErrorCode.UNSUPPORTED, 'forbidden-invocation', e.message);
  if (e instanceof LedgerBoundTooNear) return tooNarrow();
  return walletError(ErrorCode.INTERNAL, 'wallet-error', e instanceof Error ? e.message : String(e));
}

/** The SEP-43 error for a failed {@link previewOperations}. It only reads
 *  the chain, so a failure that is not one of the refusals is the RPC's
 *  (`-2`), not the wallet's. */
export function operationsPreviewError(e: unknown): WalletError {
  if (e instanceof OperationsRefused || e instanceof SimulationFailed || e instanceof AuthTreeRefused || e instanceof LedgerBoundTooNear) {
    return operationsError(e);
  }
  return walletError(
    ErrorCode.EXTERNAL_SERVICE,
    'rpc-unavailable',
    'Nido could not read the Stellar network to review this request. Try again in a moment.',
    [e instanceof Error ? e.message : String(e)],
  );
}

/** A request ready to approve. */
export interface OperationsPreview {
  requestId: string;
  checked: CheckedOperation;
  payer: EnrolledFeeAccount;
  /** F's transaction as simulated: the ceremony signs its authorization. */
  txXdr: string;
  invocationXdr: string;
  tree: AuthNode;
}

/** Check the request and simulate its transaction from F for review.
 *  Throws {@link OperationsRefused} (and walletSign's refusals, which
 *  {@link operationsError} reads). Every check that needs no network runs
 *  first; `nameRegistry` (which only sharpens how the tree reads) after. */
export async function previewOperations(args: {
  account: string;
  params: OperationsParams;
  nameRegistry?: () => Promise<string | undefined>;
  server?: rpc.Server;
}): Promise<OperationsPreview> {
  const checked = checkOperationsParams(args.params, args.account);
  if (!checked.ok) throw new OperationsRefused(checked.error);
  const payer = operationsPayer(args.account);
  const server = args.server ?? new rpc.Server(RPC_URL);
  const tx = operationsTransaction(await server.getAccount(payer.record.feeAccount), checked.checked);
  const preview = await previewTransactionAuth({
    account: args.account,
    txXdr: tx.toXDR(),
    nameRegistry: await args.nameRegistry?.().catch(() => undefined),
    checkSimulation: operationsSimulationCheck(checked.checked, args.account),
  });
  const bound = ledgerBoundProblem(checked.checked, preview.sim.latestLedger);
  if (bound) throw new OperationsRefused(bound);
  return {
    requestId: checked.requestId,
    checked: checked.checked,
    payer,
    txXdr: tx.toXDR(),
    invocationXdr: preview.invocationXdr,
    tree: preview.tree,
  };
}

/** How a request the user approved ended. */
export type OperationsResult =
  /** Confirmed on the ledger. */
  | { kind: 'success'; hash: string }
  /** Refused before anything left the window: when `final`, the dApp gets
   *  `error`; otherwise the user may approve again. */
  | { kind: 'refused'; error: WalletError; final: boolean; cause: unknown }
  /** The account has another approval pending (`EarlierAuthPending`). */
  | { kind: 'earlier-pending' }
  /** Handed over, then not confirmed: the dApp has the requestId and its
   *  status. The signed authorization may have left the window (the enforce
   *  simulation carries it), so its record stays until it is dead. */
  | { kind: 'handed-over'; auth: SignedAuth; hash: string | null; cause: unknown };

/** What {@link runSubmitOperations} needs from the page and the network. */
export interface OperationsDeps {
  /** Hand `h` to the dApp and wait for its ack (`confirmHandover`). */
  confirm(h: Handover): Promise<void>;
  /** The account's pending-authorization record (`authSettle.ts`): claimed
   *  before the signed authorization is first sent (`false` while another
   *  is recorded), given the transaction's hash, and released. */
  claim(auth: SignedAuth): Promise<boolean>;
  noteHash(auth: SignedAuth, hash: string): Promise<void>;
  release(auth: SignedAuth): Promise<void>;
  /** The network accepted the transaction: the dApp can be answered. */
  onSent?(hash: string): void;
  onStatus?(msg: string): void;
  onProgress?(p: { phase: string; detail?: string }): void;
  sign?: typeof signTransactionXdr;
  submit?: (tx: Transaction, kp: Keypair, payer: EnrolledFeeAccount, opts: SendHooks & { checkFee(fee: bigint): void }) => Promise<{ hash: string }>;
  keypairFor?: typeof feeKeypairFor;
}

/**
 * Sign and submit an approved request: sign the reviewed authorization with
 * the passkey (re-checking the simulation), claim the account's pending
 * record and hand the request over before the signed authorization leaves
 * the window, hand it over again before the transaction is sent, then submit
 * from F with the fee capped. Once handed over, a failure keeps the record
 * until the authorization is dead, as every sign request does.
 */
export async function runSubmitOperations(
  account: string,
  preview: OperationsPreview,
  deps: OperationsDeps,
): Promise<OperationsResult> {
  const sign = deps.sign ?? signTransactionXdr;
  const submit =
    deps.submit ?? ((tx, kp, payer, opts) => feeAccountSubmitAndPoll(tx, kp, payer, new rpc.Server(RPC_URL), opts));
  const keypairFor = deps.keypairFor ?? feeKeypairFor;
  let auth: SignedAuth | null = null;
  let handedOver = false;
  let sentHash: string | null = null;
  let feeKey: Keypair | null = null;
  const handover = (a: SignedAuth, txHash?: string): Handover => ({
    requestId: preview.requestId,
    account,
    networkPassphrase: NETWORK_PASSPHRASE,
    nonce: a.nonce.toString(),
    expirationLedger: a.expirationLedger,
    rpcUrl: RPC_URL,
    ...(txHash ? { txHash } : {}),
  });
  try {
    const signed = await sign({
      account,
      txXdr: preview.txXdr,
      networkPassphrase: NETWORK_PASSPHRASE,
      reviewedInvocationXdr: preview.invocationXdr,
      onStatus: deps.onStatus,
      signOnly: false,
      fee: { salt: feePrfSalt(preview.payer), use: (prf) => void (feeKey = keypairFor(preview.payer, prf)) },
      checkSimulation: operationsSimulationCheck(preview.checked, account),
      ...(preview.checked.maxLedger !== undefined ? { expiresBefore: preview.checked.maxLedger } : {}),
      onSigned: async (a) => {
        if (!(await deps.claim(a))) throw new EarlierAuthPending();
        try {
          await deps.confirm(handover(a));
        } catch (e) {
          // Nothing has carried the authorization yet (the enforce
          // simulation comes after this), so it is not pending.
          await deps.release(a);
          throw e;
        }
        auth = a;
        handedOver = true;
      },
    });
    const key = feeKey as Keypair | null;
    const signedAuth = auth as SignedAuth | null;
    if (!key || !signedAuth) throw new Error('unreachable: a signed request without its fee key or authorization');
    deps.onProgress?.({ phase: 'confirm' });
    const tx = feeAccountInvocation(
      TransactionBuilder.fromXDR(signed, NETWORK_PASSPHRASE) as Transaction,
      account,
      key.publicKey(),
      preview.checked.maxLedger !== undefined ? { maxLedger: preview.checked.maxLedger } : {},
    );
    const { hash } = await submit(tx, key, preview.payer, {
      checkFee: (fee) => {
        const over = checkFee(fee);
        if (over) throw new OperationsRefused(over);
      },
      beforeSend: async (h) => {
        await deps.confirm(handover(signedAuth, h));
        await deps.noteHash(signedAuth, h);
      },
      onSent: (h) => {
        sentHash = h;
        deps.onSent?.(h);
      },
    });
    await deps.release(signedAuth);
    return { kind: 'success', hash };
  } catch (e) {
    if (e instanceof EarlierAuthPending) return { kind: 'earlier-pending' };
    const signedAuth = auth as SignedAuth | null;
    if (!handedOver || !signedAuth) return { kind: 'refused', error: operationsError(e), final: endsRequest(e), cause: e };
    const hash = (e as { details?: { hash?: string } } | null)?.details?.hash ?? sentHash;
    if (hash) await deps.noteHash(signedAuth, hash);
    return { kind: 'handed-over', auth: signedAuth, hash, cause: e };
  }
}
