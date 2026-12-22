import { describe, expect, it } from 'vitest';
import { Address, Asset, Keypair, Memo, Networks, Operation, StrKey, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import {
  MAX_TRANSACTION_FEE,
  checkFee,
  checkOperationsRequest,
  checkSimulatedAuth,
  formatStroops,
  requestIdProblem,
  type OperationsContext,
} from './operations.js';
import { ErrorCode, errorReason, type WalletError } from './errors.js';

const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 1));
const TARGET = StrKey.encodeContract(Buffer.alloc(32, 2));
const OTHER = StrKey.encodeContract(Buffer.alloc(32, 3));
const G = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4)).publicKey();
const NOW = 1_800_000_000;
const CTX: OperationsContext = { account: ACCOUNT, networkPassphrase: Networks.TESTNET, nowSeconds: NOW };

const call = (fn = 'update', contract = TARGET) =>
  new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(contract).toScAddress(),
    functionName: fn,
    args: [nativeToScVal('hello', { type: 'string' })],
  });

const b64 = (op: xdr.Operation) => op.toXdr('base64');
const invokeOp = (opts: { source?: string; auth?: xdr.SorobanAuthorizationEntry[] } = {}) =>
  Operation.invokeHostFunction({
    func: xdr.HostFunction.hostFunctionTypeInvokeContract(call()),
    auth: opts.auth ?? [],
    ...(opts.source ? { source: opts.source } : {}),
  });

function entry(
  credentials: xdr.SorobanCredentials,
  fn: xdr.InvokeContractArgs = call(),
): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials,
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(fn),
      subInvocations: [],
    }),
  });
}
const addressCreds = (address: string) =>
  xdr.SorobanCredentials.sorobanCredentialsAddress(
    new xdr.SorobanAddressCredentials({
      address: Address.fromString(address).toScAddress(),
      nonce: 7n,
      signatureExpirationLedger: 0,
      signature: xdr.ScVal.scvVoid(),
    }),
  );
const sourceCreds = () => xdr.SorobanCredentials.sorobanCredentialsSourceAccount();

function refused(result: ReturnType<typeof checkOperationsRequest>): WalletError {
  if (result.ok) throw new Error('expected a refusal');
  return result.error;
}
const expectRefusal = (error: WalletError | undefined, code: number, reason: string) => {
  expect(error?.code).toBe(code);
  expect(errorReason(error!)).toBe(reason);
  expect(error?.message.length).toBeGreaterThan(10);
};

describe('checkOperationsRequest', () => {
  it('accepts one contract call with no source and no authorization entries', () => {
    const r = checkOperationsRequest({ operations: [b64(invokeOp())] }, CTX);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.checked.call.toXdr('base64')).toBe(call().toXdr('base64'));
      expect(r.checked.maxLedger).toBeUndefined();
    }
  });

  it('accepts the connected address, the wallet network, MEMO_NONE and a requestId', () => {
    const r = checkOperationsRequest(
      {
        operations: [b64(invokeOp())],
        address: ACCOUNT,
        networkPassphrase: Networks.TESTNET,
        memo: Memo.none().toXDRObject().toXdr('base64'),
        requestId: 'order-17',
      },
      CTX,
    );
    expect(r.ok).toBe(true);
  });

  it.each([
    ['not a list', 'op'],
    ['an empty list', []],
  ])('refuses operations that are %s (-3)', (_, operations) => {
    expectRefusal(refused(checkOperationsRequest({ operations }, CTX)), ErrorCode.INVALID_REQUEST, 'no-operations');
  });

  it('refuses malformed operation XDR (-3)', () => {
    expectRefusal(refused(checkOperationsRequest({ operations: ['bm90IHhkcg=='] }, CTX)), -3, 'malformed-operation');
    expectRefusal(refused(checkOperationsRequest({ operations: [42] }, CTX)), -3, 'malformed-operation');
  });

  it('refuses more than one operation (-5)', () => {
    expectRefusal(
      refused(checkOperationsRequest({ operations: [b64(invokeOp()), b64(invokeOp())] }, CTX)),
      ErrorCode.UNSUPPORTED,
      'multiple-operations',
    );
  });

  it('refuses an operation with its own source account (-3)', () => {
    expectRefusal(refused(checkOperationsRequest({ operations: [b64(invokeOp({ source: G }))] }, CTX)), -3, 'operation-source');
  });

  it('refuses classic operations with a not-supported error (-5)', () => {
    const payment = Operation.payment({ destination: G, asset: Asset.native(), amount: '1' });
    expectRefusal(refused(checkOperationsRequest({ operations: [b64(payment)] }, CTX)), -5, 'classic-operation');
    const trust = Operation.changeTrust({ asset: new Asset('USD', G) });
    expectRefusal(refused(checkOperationsRequest({ operations: [b64(trust)] }, CTX)), -5, 'classic-operation');
  });

  it('refuses standalone ExtendFootprintTTL and RestoreFootprint (-5)', () => {
    const extend = Operation.extendFootprintTtl({ extendTo: 1_000 });
    const restore = Operation.restoreFootprint({});
    expectRefusal(refused(checkOperationsRequest({ operations: [b64(extend)] }, CTX)), -5, 'footprint-operation');
    expectRefusal(refused(checkOperationsRequest({ operations: [b64(restore)] }, CTX)), -5, 'footprint-operation');
  });

  it('refuses a Wasm upload or a contract deployment (-5)', () => {
    const upload = Operation.uploadContractWasm({ wasm: Buffer.from([0, 97, 115, 109]) });
    expectRefusal(refused(checkOperationsRequest({ operations: [b64(upload)] }, CTX)), -5, 'unsupported-host-function');
  });

  it('refuses an operation carrying source-account credentials (-3)', () => {
    const op = invokeOp({ auth: [entry(sourceCreds())] });
    expectRefusal(refused(checkOperationsRequest({ operations: [b64(op)] }, CTX)), -3, 'source-account-credentials');
  });

  it('refuses an operation carrying any authorization entry (-3)', () => {
    const op = invokeOp({ auth: [entry(addressCreds(ACCOUNT))] });
    expectRefusal(refused(checkOperationsRequest({ operations: [b64(op)] }, CTX)), -3, 'operation-auth');
  });

  it('refuses another address than the connected account (-3)', () => {
    expectRefusal(
      refused(checkOperationsRequest({ operations: [b64(invokeOp())], address: OTHER }, CTX)),
      -3,
      'address-mismatch',
    );
  });

  it('refuses another network (-3)', () => {
    expectRefusal(
      refused(checkOperationsRequest({ operations: [b64(invokeOp())], networkPassphrase: Networks.PUBLIC }, CTX)),
      -3,
      'network-mismatch',
    );
  });

  it('refuses a malformed memo and any memo but MEMO_NONE (-3)', () => {
    const ops = [b64(invokeOp())];
    expectRefusal(refused(checkOperationsRequest({ operations: ops, memo: '!!' }, CTX)), -3, 'malformed-memo');
    const text = Memo.text('hi').toXDRObject().toXdr('base64');
    expectRefusal(refused(checkOperationsRequest({ operations: ops, memo: text }, CTX)), -3, 'memo-not-allowed');
  });

  describe('preconditions', () => {
    const ops = [b64(invokeOp())];
    const time = (minTime: bigint, maxTime: bigint) =>
      xdr.Preconditions.precondTime(new xdr.TimeBounds({ minTime, maxTime })).toXdr('base64');
    const v2 = (over: Partial<ConstructorParameters<typeof xdr.PreconditionsV2>[0]>) =>
      xdr.Preconditions.precondV2(
        new xdr.PreconditionsV2({
          timeBounds: null,
          ledgerBounds: null,
          minSeqNum: null,
          minSeqAge: 0n,
          minSeqLedgerGap: 0,
          extraSigners: [],
          ...over,
        }),
      ).toXdr('base64');
    const ledgers = (minLedger: number, maxLedger: number) => new xdr.LedgerBounds({ minLedger, maxLedger });

    it('keeps an upper ledger bound', () => {
      const r = checkOperationsRequest({ operations: ops, preconditions: v2({ ledgerBounds: ledgers(0, 5_000) }) }, CTX);
      expect(r.ok && r.checked.maxLedger).toBe(5_000);
    });

    it('accepts none, and bounds that ask nothing Nido cannot keep', () => {
      expect(checkOperationsRequest({ operations: ops, preconditions: xdr.Preconditions.precondNone().toXdr('base64') }, CTX).ok).toBe(true);
      expect(checkOperationsRequest({ operations: ops, preconditions: time(0n, 0n) }, CTX).ok).toBe(true);
      expect(checkOperationsRequest({ operations: ops, preconditions: time(BigInt(NOW - 10), 0n) }, CTX).ok).toBe(true);
    });

    it('refuses malformed preconditions (-3)', () => {
      expectRefusal(refused(checkOperationsRequest({ operations: ops, preconditions: 'AAAA' }, CTX)), -3, 'malformed-preconditions');
    });

    it('refuses time bounds that have passed (-3)', () => {
      expectRefusal(
        refused(checkOperationsRequest({ operations: ops, preconditions: time(0n, BigInt(NOW - 1)) }, CTX)),
        -3,
        'preconditions-expired',
      );
    });

    it('refuses an upper time bound, which cannot bind a signed authorization (-5)', () => {
      expectRefusal(
        refused(checkOperationsRequest({ operations: ops, preconditions: time(0n, BigInt(NOW + 600)) }, CTX)),
        -5,
        'precondition-unsupported',
      );
    });

    it('refuses bounds that start later, and sequence or extra-signer conditions (-5)', () => {
      for (const preconditions of [
        time(BigInt(NOW + 60), 0n),
        v2({ ledgerBounds: ledgers(10, 0) }),
        v2({ minSeqNum: 5n }),
        v2({ minSeqAge: 5n }),
        v2({ minSeqLedgerGap: 5 }),
      ]) {
        expectRefusal(refused(checkOperationsRequest({ operations: ops, preconditions }, CTX)), -5, 'precondition-unsupported');
      }
    });
  });

  it('refuses a requestId that is empty or over 128 characters (-3)', () => {
    const ops = [b64(invokeOp())];
    expectRefusal(refused(checkOperationsRequest({ operations: ops, requestId: '' }, CTX)), -3, 'invalid-request-id');
    expectRefusal(refused(checkOperationsRequest({ operations: ops, requestId: 'x'.repeat(129) }, CTX)), -3, 'invalid-request-id');
    expect(checkOperationsRequest({ operations: ops, requestId: 'x'.repeat(128) }, CTX).ok).toBe(true);
  });
});

describe('requestIdProblem', () => {
  it('accepts 1 to 128 characters only', () => {
    expect(requestIdProblem('a')).toBeUndefined();
    expect(requestIdProblem(7)).toBeDefined();
    expect(requestIdProblem(undefined)).toBeDefined();
  });
});

describe('checkSimulatedAuth', () => {
  it("accepts exactly the account's address credential rooted at the call", () => {
    expect(checkSimulatedAuth([entry(addressCreds(ACCOUNT))], call(), ACCOUNT)).toBeUndefined();
  });

  it('accepts CAP-71 address-bound credentials too', () => {
    const v2 = xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(ACCOUNT).toScAddress(),
        nonce: 1n,
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    );
    expect(checkSimulatedAuth([entry(v2)], call(), ACCOUNT)).toBeUndefined();
  });

  it("refuses a source-account entry, which would act as the fee account (-5)", () => {
    expectRefusal(
      checkSimulatedAuth([entry(addressCreds(ACCOUNT)), entry(sourceCreds())], call(), ACCOUNT),
      -5,
      'source-account-authorization',
    );
  });

  it('refuses a call that needs no authorization from the account (-5)', () => {
    expectRefusal(checkSimulatedAuth([], call(), ACCOUNT), -5, 'no-account-authorization');
  });

  it("refuses another account's authorization, alone or beside the account's (-5)", () => {
    expectRefusal(checkSimulatedAuth([entry(addressCreds(OTHER))], call(), ACCOUNT), -5, 'foreign-authorization');
    expectRefusal(
      checkSimulatedAuth([entry(addressCreds(ACCOUNT)), entry(addressCreds(OTHER))], call(), ACCOUNT),
      -5,
      'foreign-authorization',
    );
  });

  it('refuses an entry whose root is not the call itself (-5)', () => {
    expectRefusal(
      checkSimulatedAuth([entry(addressCreds(ACCOUNT), call('transfer', OTHER))], call(), ACCOUNT),
      -5,
      'non-root-authorization',
    );
    expectRefusal(
      checkSimulatedAuth([entry(addressCreds(ACCOUNT), call('other_fn'))], call(), ACCOUNT),
      -5,
      'non-root-authorization',
    );
  });
});

describe('checkFee', () => {
  it('passes a fee up to the cap and refuses one above it (-5)', () => {
    expect(checkFee(MAX_TRANSACTION_FEE)).toBeUndefined();
    expect(checkFee(1n, 1n)).toBeUndefined();
    const over = checkFee(MAX_TRANSACTION_FEE + 1n);
    expectRefusal(over, -5, 'fee-limit');
    expect(over?.message).toContain('1.0000001 XLM');
    expect(over?.message).toContain('(1 XLM)');
  });

  it('formats stroops as XLM', () => {
    expect(formatStroops(10_000_000n)).toBe('1');
    expect(formatStroops(1_234_500n)).toBe('0.12345');
    expect(formatStroops(0n)).toBe('0');
  });
});
