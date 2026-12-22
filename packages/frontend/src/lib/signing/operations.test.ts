// packages/frontend/src/lib/signing/operations.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  path: 'fee-account' as 'relayer' | 'classic' | 'fee-account',
  enrolled: true,
  /** Thrown by the ceremony before it signs (a dismissed prompt, a refusal). */
  signError: null as Error | null,
  /** What F's submit does, when not the default confirmed send. */
  submit: null as ((opts: any) => Promise<{ hash: string }>) | null,
  preview: null as any,
}));

vi.mock('../walletSign.js', () => {
  class SimulationFailed extends Error {}
  class AuthTreeRefused extends Error {}
  class LedgerBoundTooNear extends Error {}
  return {
    SimulationFailed,
    AuthTreeRefused,
    LedgerBoundTooNear,
    MIN_BOUNDED_EXPIRATION_OFFSET: 5,
    previewTransactionAuth: vi.fn(async () => h.preview),
    signTransactionXdr: vi.fn(async (args: any) => {
      if (h.signError) throw h.signError;
      args.fee?.use(new Uint8Array(32));
      await args.onSigned?.({ account: args.account, nonce: 7n, expirationLedger: 1_020 });
      return 'SIGNEDXDR';
    }),
  };
});
vi.mock('../submitPath', () => ({ submitPathFor: () => h.path }));
vi.mock('../feeAccount/account', () => ({
  enrolledFeeAccount: (account: string) =>
    h.enrolled ? { account, passkey: 'pk', record: { feeAccount: F, source: 'prf-v1', index: 0 } } : null,
  feePrfSalt: () => new Uint8Array([9]),
  feeKeypairFor: vi.fn(() => ({ publicKey: () => F })),
}));
vi.mock('../feeAccount/submit', () => ({
  feeAccountInvocation: vi.fn((_tx: unknown, account: string, f: string, opts: unknown) => ({ __fromF: f, account, opts })),
  feeAccountSubmitAndPoll: vi.fn(),
}));
vi.mock('@stellar/stellar-sdk', async (orig) => {
  const real = await orig<any>();
  class TransactionBuilder extends real.TransactionBuilder {
    static fromXDR(x: string, n: string) {
      return x === 'SIGNEDXDR' ? { __signed: true } : real.TransactionBuilder.fromXDR(x, n);
    }
  }
  return { ...real, TransactionBuilder };
});

import { Account, Address, Asset, Keypair, Operation, StrKey, nativeToScVal, rpc, xdr } from '@stellar/stellar-sdk';
import { ErrorCode, HandoverUnconfirmed, MAX_TRANSACTION_FEE, errorReason, type Handover } from '@nidohq/wallet-sdk';
import {
  OperationsRefused,
  checkOperationsParams,
  endsRequest,
  ledgerBoundProblem,
  operationsError,
  operationsPreviewError,
  operationsParams,
  operationsPayer,
  operationsSimulationCheck,
  operationsTransaction,
  previewOperations,
  runSubmitOperations,
  type OperationsDeps,
  type OperationsPreview,
} from './operations';
import { AuthTreeRefused, LedgerBoundTooNear, SimulationFailed, previewTransactionAuth } from '../walletSign.js';
import { feeAccountInvocation } from '../feeAccount/submit';
import { SubmitFailed } from './submit';
import { NETWORK_PASSPHRASE, RPC_URL } from '../network.js';
import { FEE_ACCOUNT_INCLUSION_FEE } from '../feeAccount/config';

const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 1));
const TARGET = StrKey.encodeContract(Buffer.alloc(32, 2));
const F = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 5)).publicKey();
const HASH = 'e'.repeat(64);

const call = new xdr.InvokeContractArgs({
  contractAddress: Address.fromString(TARGET).toScAddress(),
  functionName: 'update',
  args: [nativeToScVal('hi', { type: 'string' })],
});
const OP = Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(call), auth: [] }).toXdr('base64');

const params = (over: Record<string, string> = {}) =>
  operationsParams(new URLSearchParams({ kind: 'ops', op: OP, request: 'r1', network: NETWORK_PASSPHRASE, ...over }));

function accountEntry(fn = call): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(ACCOUNT).toScAddress(),
        nonce: 7n,
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(fn),
      subInvocations: [],
    }),
  });
}

/** A simulation success as the RPC client parses it. */
const sim = (over: Record<string, unknown> = {}) =>
  ({ _parsed: true, transactionData: {}, latestLedger: 1_000, minResourceFee: '50000', result: { auth: [accountEntry()], retval: xdr.ScVal.scvVoid() }, ...over }) as any;

const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof OperationsRefused) return e.error;
    throw e;
  }
  throw new Error('expected a refusal');
};

beforeEach(() => {
  h.path = 'fee-account';
  h.enrolled = true;
  h.signError = null;
  h.submit = null;
  h.preview = { invocationXdr: 'INV', tree: { kind: 'call' }, sim: sim() };
  vi.clearAllMocks();
});

describe('reading and checking the request', () => {
  it('reads the request from the URL', () => {
    expect(params({ memo: 'M', preconditions: 'P' })).toEqual({
      operation: OP,
      requestId: 'r1',
      networkPassphrase: NETWORK_PASSPHRASE,
      memo: 'M',
      preconditions: 'P',
    });
  });

  it('accepts one contract call and keeps its ledger bound', () => {
    const r = checkOperationsParams(params(), ACCOUNT);
    expect(r.ok && r.requestId).toBe('r1');
  });

  it('refuses a request without a requestId, or one the SDK checks refuse', () => {
    const noId = checkOperationsParams({ ...params(), requestId: null }, ACCOUNT);
    expect(!noId.ok && errorReason(noId.error)).toBe('invalid-request-id');
    const payment = Operation.payment({ destination: F, asset: Asset.native(), amount: '1' }).toXdr('base64');
    const classic = checkOperationsParams(params({ op: payment }), ACCOUNT);
    expect(!classic.ok && classic.error.code).toBe(ErrorCode.UNSUPPORTED);
    const other = checkOperationsParams(params({ network: 'Other network' }), ACCOUNT);
    expect(!other.ok && errorReason(other.error)).toBe('network-mismatch');
  });

  it("needs the account's fee account to pay (-5 otherwise)", () => {
    expect(operationsPayer(ACCOUNT).record.feeAccount).toBe(F);
    h.path = 'relayer';
    expect(errorReason(refusal(() => operationsPayer(ACCOUNT)))).toBe('fee-account-required');
    h.path = 'fee-account';
    h.enrolled = false;
    expect(refusal(() => operationsPayer(ACCOUNT)).code).toBe(ErrorCode.UNSUPPORTED);
  });
});

describe('operationsTransaction', () => {
  it('is the call alone, from F at its next sequence, for the inclusion fee', () => {
    const tx = operationsTransaction(new Account(F, '41'), { call });
    expect(tx.source).toBe(F);
    expect(tx.sequence).toBe('42');
    expect(tx.fee).toBe(String(FEE_ACCOUNT_INCLUSION_FEE));
    expect(tx.operations).toHaveLength(1);
    const op = tx.operations[0] as Operation.InvokeHostFunction;
    expect(op.type).toBe('invokeHostFunction');
    expect(op.auth ?? []).toHaveLength(0);
    expect(op.source).toBeUndefined();
    expect(tx.ledgerBounds).toBeUndefined();
  });

  it("carries the request's upper ledger bound", () => {
    const tx = operationsTransaction(new Account(F, '41'), { call, maxLedger: 5_000 });
    expect(tx.ledgerBounds).toEqual({ minLedger: 0, maxLedger: 5_000 });
  });
});

describe('operationsSimulationCheck', () => {
  const check = operationsSimulationCheck({ call }, ACCOUNT);

  it("passes the account's own authorization of the call, within the fee cap", () => {
    expect(() => check(sim())).not.toThrow();
  });

  it('refuses a separate restore step (-5)', () => {
    const restore = sim({ restorePreamble: { minResourceFee: '1', transactionData: {} } });
    expect(rpc.Api.isSimulationRestore(restore)).toBe(true);
    expect(errorReason(refusal(() => check(restore)))).toBe('restore-unavailable');
  });

  it('refuses authorization that is not exactly the account rooted at the call', () => {
    expect(errorReason(refusal(() => check(sim({ result: { auth: [] } }))))).toBe('no-account-authorization');
    const other = new xdr.InvokeContractArgs({ contractAddress: call.contractAddress, functionName: 'other', args: [] });
    expect(errorReason(refusal(() => check(sim({ result: { auth: [accountEntry(other)] } }))))).toBe('non-root-authorization');
    const source = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: accountEntry().rootInvocation,
    });
    expect(errorReason(refusal(() => check(sim({ result: { auth: [accountEntry(), source] } }))))).toBe(
      'source-account-authorization',
    );
  });

  it('refuses a fee above the cap, counting the inclusion fee (-5)', () => {
    const atCap = (MAX_TRANSACTION_FEE - BigInt(FEE_ACCOUNT_INCLUSION_FEE)).toString();
    expect(() => check(sim({ minResourceFee: atCap }))).not.toThrow();
    const over = (MAX_TRANSACTION_FEE - BigInt(FEE_ACCOUNT_INCLUSION_FEE) + 1n).toString();
    expect(errorReason(refusal(() => check(sim({ minResourceFee: over }))))).toBe('fee-limit');
  });
});

describe('ledgerBoundProblem', () => {
  it('passes no bound and a bound far enough away', () => {
    expect(ledgerBoundProblem({ call }, 1_000)).toBeUndefined();
    expect(ledgerBoundProblem({ call, maxLedger: 1_100 }, 1_000)).toBeUndefined();
  });

  it('refuses a bound that passed (-3) or is too near to land before (-5)', () => {
    expect(errorReason(ledgerBoundProblem({ call, maxLedger: 1_001 }, 1_000)!)).toBe('preconditions-expired');
    const near = ledgerBoundProblem({ call, maxLedger: 1_005 }, 1_000)!;
    expect(near.code).toBe(ErrorCode.UNSUPPORTED);
    expect(errorReason(near)).toBe('preconditions-too-narrow');
  });
});

describe('operationsError', () => {
  it("maps each refusal to the dApp's error, and tells which end the request", () => {
    expect(errorReason(operationsError(new SimulationFailed('trap')))).toBe('simulation-failed');
    expect(errorReason(operationsError(new AuthTreeRefused('no')))).toBe('forbidden-invocation');
    expect(operationsError(new AuthTreeRefused('no')).code).toBe(ErrorCode.UNSUPPORTED);
    expect(operationsError(new SimulationFailed('trap')).code).toBe(ErrorCode.INVALID_REQUEST);
    expect(errorReason(operationsError(new LedgerBoundTooNear()))).toBe('preconditions-too-narrow');
    expect(errorReason(operationsError(new HandoverUnconfirmed()))).toBe('dapp-unreachable');
    const other = operationsError(new Error('NotAllowedError'));
    expect(other.code).toBe(ErrorCode.INTERNAL);
    expect(endsRequest(new HandoverUnconfirmed())).toBe(true);
    expect(endsRequest(new SimulationFailed('x'))).toBe(true);
    expect(endsRequest(new Error('NotAllowedError'))).toBe(false);
  });
});

describe('operationsPreviewError', () => {
  it('keeps the refusals, and answers any other preview failure as the RPC\'s (-2)', () => {
    expect(operationsPreviewError(new SimulationFailed('trap')).code).toBe(ErrorCode.INVALID_REQUEST);
    expect(operationsPreviewError(new AuthTreeRefused('no')).code).toBe(ErrorCode.UNSUPPORTED);
    expect(errorReason(operationsPreviewError(new LedgerBoundTooNear()))).toBe('preconditions-too-narrow');
    const refused = new OperationsRefused({ code: -5, message: 'fee', ext: ['nido:fee-limit'] });
    expect(operationsPreviewError(refused)).toBe(refused.error);
    const down = operationsPreviewError(new TypeError('Failed to fetch'));
    expect(down.code).toBe(ErrorCode.EXTERNAL_SERVICE);
    expect(errorReason(down)).toBe('rpc-unavailable');
    expect(down.ext).toContain('Failed to fetch');
  });
});

describe('previewOperations', () => {
  const server = { getAccount: vi.fn(async () => new Account(F, '41')) } as unknown as rpc.Server;

  it("simulates the call from F with the request's checks, for review", async () => {
    const p = await previewOperations({ account: ACCOUNT, params: params(), server });
    expect(p).toMatchObject({ requestId: 'r1', invocationXdr: 'INV' });
    expect(server.getAccount).toHaveBeenCalledWith(F);
    const args = vi.mocked(previewTransactionAuth).mock.calls[0]![0] as any;
    expect(args.account).toBe(ACCOUNT);
    expect(typeof args.checkSimulation).toBe('function');
    expect(args.txXdr).toBe(p.txXdr);
  });

  it('refuses before simulating when the request or the payer is refused', async () => {
    await expect(previewOperations({ account: ACCOUNT, params: params({ op: '' }), server })).rejects.toBeInstanceOf(OperationsRefused);
    h.path = 'relayer';
    await expect(previewOperations({ account: ACCOUNT, params: params(), server })).rejects.toBeInstanceOf(OperationsRefused);
    expect(previewTransactionAuth).not.toHaveBeenCalled();
  });

  it('refuses a ledger bound the simulation shows has passed', async () => {
    const bounded = xdr.Preconditions.precondV2(
      new xdr.PreconditionsV2({
        timeBounds: null,
        ledgerBounds: new xdr.LedgerBounds({ minLedger: 0, maxLedger: 1_000 }),
        minSeqNum: null,
        minSeqAge: 0n,
        minSeqLedgerGap: 0,
        extraSigners: [],
      }),
    ).toXdr('base64');
    const e = await previewOperations({ account: ACCOUNT, params: params({ preconditions: bounded }), server }).catch((x) => x);
    expect(errorReason((e as OperationsRefused).error)).toBe('preconditions-expired');
  });
});

describe('runSubmitOperations', () => {
  const preview: OperationsPreview = {
    requestId: 'r1',
    checked: { call },
    payer: { account: ACCOUNT, passkey: 'pk', record: { feeAccount: F, source: 'prf-v1', index: 0 } as any },
    txXdr: 'TXXDR',
    invocationXdr: 'INV',
    tree: { kind: 'call' } as any,
  };

  function deps(over: Partial<OperationsDeps> = {}) {
    const events: string[] = [];
    const handovers: Handover[] = [];
    const d: OperationsDeps = {
      confirm: vi.fn(async (ho: Handover) => {
        events.push(`confirm:${ho.txHash ?? '-'}`);
        handovers.push(ho);
      }),
      claim: vi.fn(async () => (events.push('claim'), true)),
      noteHash: vi.fn(async (_a, hash) => void events.push(`note:${hash}`)),
      release: vi.fn(async () => void events.push('release')),
      onSent: vi.fn((hash: string) => void events.push(`sent:${hash}`)),
      submit: vi.fn(async (_tx, _kp, _payer, opts) => {
        if (h.submit) return h.submit(opts);
        opts.checkFee(1_000n);
        await opts.beforeSend?.(HASH);
        events.push('send');
        opts.onSent?.(HASH);
        return { hash: HASH };
      }),
      ...over,
    };
    return { d, events, handovers };
  }

  it('claims and hands over before the authorization leaves, and again before the send, then succeeds', async () => {
    const { d, events, handovers } = deps();
    expect(await runSubmitOperations(ACCOUNT, preview, d)).toEqual({ kind: 'success', hash: HASH });
    expect(events).toEqual(['claim', 'confirm:-', `confirm:${HASH}`, `note:${HASH}`, 'send', `sent:${HASH}`, 'release']);
    expect(handovers[0]).toEqual({
      requestId: 'r1',
      account: ACCOUNT,
      networkPassphrase: NETWORK_PASSPHRASE,
      nonce: '7',
      expirationLedger: 1_020,
      rpcUrl: RPC_URL,
    });
    expect(handovers[1]).toEqual({ ...handovers[0], txHash: HASH });
    expect(feeAccountInvocation).toHaveBeenCalledWith({ __signed: true }, ACCOUNT, F, {});
  });

  it('passes the ledger bound to the signature and the transaction', async () => {
    const { d } = deps();
    const bounded = { ...preview, checked: { call, maxLedger: 5_000 } };
    const { signTransactionXdr } = await import('../walletSign.js');
    await runSubmitOperations(ACCOUNT, bounded, d);
    expect((vi.mocked(signTransactionXdr).mock.calls[0]![0] as any).expiresBefore).toBe(5_000);
    expect(feeAccountInvocation).toHaveBeenCalledWith({ __signed: true }, ACCOUNT, F, { maxLedger: 5_000 });
  });

  it('sends nothing and ends the request when the dApp does not take the hand-over', async () => {
    const { d, events } = deps({ confirm: vi.fn(async () => Promise.reject(new HandoverUnconfirmed())) });
    const r = await runSubmitOperations(ACCOUNT, preview, d);
    expect(r.kind === 'refused' && r.final && errorReason(r.error)).toBe('dapp-unreachable');
    // Released: the enforce simulation, the first request carrying the
    // authorization, comes after the hand-over.
    expect(events).toEqual(['claim', 'release']);
    expect(d.submit).not.toHaveBeenCalled();
  });

  it('waits, handing nothing over, when the account has another approval pending', async () => {
    const { d } = deps({ claim: vi.fn(async () => false) });
    expect(await runSubmitOperations(ACCOUNT, preview, d)).toEqual({ kind: 'earlier-pending' });
    expect(d.confirm).not.toHaveBeenCalled();
  });

  it('lets the user approve again after a dismissed prompt, and ends it on a refusal', async () => {
    h.signError = new Error('NotAllowedError');
    const dismissed = await runSubmitOperations(ACCOUNT, preview, deps().d);
    expect(dismissed).toMatchObject({ kind: 'refused', final: false });
    expect(dismissed.kind === 'refused' && dismissed.error.code).toBe(ErrorCode.INTERNAL);
    expect(dismissed.kind === 'refused' && errorReason(dismissed.error)).toBe('wallet-error');
    h.signError = new OperationsRefused({ code: -5, message: 'fee', ext: ['nido:fee-limit'] });
    const refused = await runSubmitOperations(ACCOUNT, preview, deps().d);
    expect(refused.kind === 'refused' && refused.final && errorReason(refused.error)).toBe('fee-limit');
  });

  it('keeps the pending approval when the sent transaction failed on the ledger', async () => {
    h.submit = async (opts) => {
      await opts.beforeSend(HASH);
      opts.onSent(HASH);
      throw new SubmitFailed(HASH, 'FAILED');
    };
    const { d, events } = deps();
    const r = await runSubmitOperations(ACCOUNT, preview, d);
    expect(r).toMatchObject({ kind: 'handed-over', hash: HASH, auth: { nonce: 7n } });
    expect(events.at(-1)).toBe(`note:${HASH}`);
    expect(d.release).not.toHaveBeenCalled();
    expect(d.onSent).toHaveBeenCalledWith(HASH);
  });

  it('refuses a fee above the cap at the send, after the hand-over, and keeps the approval pending', async () => {
    h.submit = async (opts) => {
      opts.checkFee(MAX_TRANSACTION_FEE + 1n);
      throw new Error('unreachable');
    };
    const { d, events } = deps();
    const r = await runSubmitOperations(ACCOUNT, preview, d);
    expect(r).toMatchObject({ kind: 'handed-over', hash: null });
    expect(r.kind === 'handed-over' && errorReason((r.cause as OperationsRefused).error)).toBe('fee-limit');
    // Nothing was sent, but the enforce simulation carried the authorization.
    expect(events).not.toContain('send');
    expect(d.release).not.toHaveBeenCalled();
  });

  it('sends nothing when the dApp does not take the hand-over of the transaction', async () => {
    let n = 0;
    const { d, events } = deps({
      confirm: vi.fn(async () => {
        if (n++ > 0) throw new HandoverUnconfirmed();
      }),
    });
    const r = await runSubmitOperations(ACCOUNT, preview, d);
    expect(r).toMatchObject({ kind: 'handed-over', hash: null });
    expect(events).not.toContain('send');
    expect(d.release).not.toHaveBeenCalled();
  });
});
