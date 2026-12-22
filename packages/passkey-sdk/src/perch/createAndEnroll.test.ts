import { Buffer } from 'buffer';
import { Address, nativeToScVal, Networks, StrKey, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { configToScVal } from '../feeAccount/config';
import {
  checkCreateAndEnrollAuth,
  createAndEnrollArgs,
  createAndEnrollOperation,
  enrollmentBudgetConfig,
  enrollmentToScVal,
  UnexpectedSetupAuth,
  type CreateAndEnrollExpectation,
  type Enrollment,
  type Grant,
} from './createAndEnroll';
import { setupPublicKey, signSetupEnrollBinding } from './setupKey';

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const FACTORY = contract(1);
const ACCOUNT = contract(2);
const BUDGET = contract(3);
const TOKEN = contract(4);
const FEE = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 5));
const SECRET = new Uint8Array(32).fill(1);
const KEY = new Uint8Array(65).fill(4);
const DOC = new TextEncoder().encode('{"version":1}');
const ENROLLMENT: Enrollment = { fee: FEE, cap: 500_000_000n, low: 20_000_000n, target: 70_000_000n, expires: 3_000_000 };

function args(doc: Uint8Array | null = DOC, enrollment = ENROLLMENT) {
  return createAndEnrollArgs({ factory: FACTORY, networkPassphrase: Networks.TESTNET, setupSecret: SECRET, key: KEY, doc, enrollment });
}

function expectation(doc: Uint8Array | null = DOC): CreateAndEnrollExpectation {
  return { factory: FACTORY, account: ACCOUNT, feeBudget: BUDGET, nativeToken: TOKEN, args: args(doc), doc, enrollment: ENROLLMENT };
}

function inv(contractId: string, fn: string, a: xdr.ScVal[], subs: xdr.SorobanAuthorizedInvocation[] = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contractId).toScAddress(), functionName: fn, args: a }),
    ),
    subInvocations: subs,
  });
}

const u32 = (n: number) => nativeToScVal(n, { type: 'u32' });

function subs(doc: Uint8Array | null = DOC) {
  const out: xdr.SorobanAuthorizedInvocation[] = [];
  if (doc) out.push(inv(ACCOUNT, 'apply_doc', [xdr.ScVal.scvBytes(Buffer.from(doc)), u32(0), nativeToScVal(0n, { type: 'u64' })]));
  out.push(inv(BUDGET, 'open', [configToScVal(enrollmentBudgetConfig(ACCOUNT, TOKEN, ENROLLMENT))]));
  out.push(
    inv(TOKEN, 'approve', [
      new Address(ACCOUNT).toScVal(),
      new Address(BUDGET).toScVal(),
      nativeToScVal(500_000_000n, { type: 'i128' }),
      u32(3_000_000),
    ]),
  );
  return out;
}

function entry(root: xdr.SorobanAuthorizedInvocation, address = ACCOUNT): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(address).toScAddress(),
        nonce: 1n,
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: root,
  });
}

const good = (doc: Uint8Array | null = DOC) => entry(inv(FACTORY, 'create_and_enroll', args(doc), subs(doc)));

describe('create_and_enroll', () => {
  it('calls the factory with the setup key, the passkey, its enroll binding, the document and the terms', () => {
    const op = createAndEnrollOperation({ factory: FACTORY, networkPassphrase: Networks.TESTNET, setupSecret: SECRET, key: KEY, doc: DOC, enrollment: ENROLLMENT });
    const invoke = xdr.expectUnionVariant(op.body, 'invokeHostFunction').invokeHostFunctionOp;
    const host = xdr.expectUnionVariant(invoke.hostFunction, 'hostFunctionTypeInvokeContract').invokeContract;
    expect(Address.fromScAddress(host.contractAddress).toString()).toBe(FACTORY);
    expect(host.functionName.toString()).toBe('create_and_enroll');
    const bytes = (v: xdr.ScVal) => Buffer.from(xdr.expectUnionVariant(v, 'scvBytes').bytes.toBytes());
    const a = host.args;
    expect(bytes(a[0]!)).toEqual(setupPublicKey(SECRET));
    expect(bytes(a[1]!)).toEqual(Buffer.from(KEY));
    expect(bytes(a[2]!)).toEqual(signSetupEnrollBinding(SECRET, Networks.TESTNET, FACTORY, KEY));
    expect(bytes(a[3]!)).toEqual(Buffer.from(DOC));
    expect(a[4]!.toXdr('base64')).toBe(enrollmentToScVal(ENROLLMENT).toXdr('base64'));
    expect(args(null)[3]!.type).toBe('scvVoid');
  });

  it("encodes the terms as the factory's Enrollment struct, keys sorted", () => {
    const map = xdr.expectUnionVariant(enrollmentToScVal(ENROLLMENT), 'scvMap').map ?? [];
    const keys = map.map((e) => xdr.expectUnionVariant(e.key, 'scvSymbol').sym.toString());
    expect(keys).toEqual(['cap', 'expires', 'fee', 'low', 'target']);
  });

  it('accepts exactly the setup the wallet asked for, and counts its contexts', () => {
    expect(checkCreateAndEnrollAuth([good()], expectation())).toEqual({ contexts: 4 });
    expect(checkCreateAndEnrollAuth([good(null)], expectation(null))).toEqual({ contexts: 3 });
  });

  it('refuses any other authorization before the passkey is asked', () => {
    const want = expectation();
    const refused = (auth: xdr.SorobanAuthorizationEntry[]) =>
      expect(() => checkCreateAndEnrollAuth(auth, want)).toThrow(UnexpectedSetupAuth);
    refused([]);
    refused([good(), good()]);
    refused([entry(inv(FACTORY, 'create_and_enroll', args(), subs()), contract(9))]);
    refused([entry(inv(contract(9), 'create_and_enroll', args(), subs()))]);
    refused([entry(inv(FACTORY, 'create_and_enroll', args(DOC, { ...ENROLLMENT, cap: 1n }), subs()))]);
    // Another budget, a call left out, an extra call, a call that calls on.
    const s = subs();
    refused([entry(inv(FACTORY, 'create_and_enroll', args(), [s[0]!, inv(contract(9), 'open', s[1]!.function.contractFn.args), s[2]!]))]);
    refused([entry(inv(FACTORY, 'create_and_enroll', args(), [s[0]!, s[2]!]))]);
    refused([entry(inv(FACTORY, 'create_and_enroll', args(), [...s, inv(TOKEN, 'transfer', [])]))]);
    refused([entry(inv(FACTORY, 'create_and_enroll', args(), [s[0]!, s[1]!, inv(TOKEN, 'approve', s[2]!.function.contractFn.args, [s[0]!])]))]);
    // The source account's own authorization is no account's.
    refused([
      new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
        rootInvocation: good().rootInvocation,
      }),
    ]);
  });

  describe('with the fee account grant (create_and_enroll_version 2)', () => {
    const GRANT: Grant = { amount: 2n ** 62n, expires: 3_110_400 };
    const gargs = (grant: Grant = GRANT) =>
      createAndEnrollArgs({ factory: FACTORY, networkPassphrase: Networks.TESTNET, setupSecret: SECRET, key: KEY, doc: DOC, enrollment: ENROLLMENT, grant });
    const gwant: CreateAndEnrollExpectation = { ...expectation(), args: gargs(), grant: GRANT };
    const approve = (grant: Grant = GRANT, from = FEE) =>
      inv(TOKEN, 'approve', [
        new Address(from).toScVal(),
        new Address(ACCOUNT).toScVal(),
        nativeToScVal(grant.amount, { type: 'i128' }),
        u32(grant.expires),
      ]);
    const account = () => entry(inv(FACTORY, 'create_and_enroll', gargs(), subs()));
    const sourced = (root = inv(FACTORY, 'create_and_enroll', gargs(), [approve()])) =>
      new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: root });

    it('appends the grant as the sixth argument, a map keyed amount then expires', () => {
      const a = gargs();
      expect(a).toHaveLength(6);
      const want = xdr.ScVal.scvMap([
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol('amount'),
          val: xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: xdr.Int64.fromString('0'), lo: xdr.Uint64.fromString('4611686018427387904') })),
        }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('expires'), val: xdr.ScVal.scvU32(3_110_400) }),
      ]);
      expect(a[5]!.toXdr('base64')).toBe(want.toXdr('base64'));
      expect(args()).toHaveLength(5);
    });

    it("accepts the account's entry and then the fee account's, sourced or by address", () => {
      expect(checkCreateAndEnrollAuth([account(), sourced()], gwant)).toEqual({ contexts: 4 });
      const byAddress = entry(inv(FACTORY, 'create_and_enroll', gargs(), [approve()]), FEE);
      expect(checkCreateAndEnrollAuth([account(), byAddress], gwant)).toEqual({ contexts: 4 });
    });

    it("refuses a missing, moved or different fee-account authorization", () => {
      const refused = (auth: xdr.SorobanAuthorizationEntry[]) =>
        expect(() => checkCreateAndEnrollAuth(auth, gwant)).toThrow(UnexpectedSetupAuth);
      refused([account()]);
      refused([sourced(), account()]);
      refused([account(), sourced(), sourced()]);
      refused([account(), entry(inv(FACTORY, 'create_and_enroll', gargs(), [approve()]), contract(9))]);
      refused([account(), sourced(inv(FACTORY, 'create_and_enroll', gargs(), [approve({ ...GRANT, amount: GRANT.amount + 1n })]))]);
      refused([account(), sourced(inv(FACTORY, 'create_and_enroll', gargs(), [approve(GRANT, contract(9))]))]);
      refused([account(), sourced(inv(FACTORY, 'create_and_enroll', gargs(), []))]);
      refused([account(), sourced(inv(FACTORY, 'create_and_enroll', gargs(), [approve(), approve()]))]);
      refused([account(), sourced(inv(FACTORY, 'create_and_enroll', gargs(), [inv(TOKEN, 'approve', approve().function.contractFn.args, [approve()])]))]);
      refused([account(), sourced(inv(FACTORY, 'create_and_enroll', gargs({ ...GRANT, expires: 1 }), [approve()]))]);
      // The account's entry over a call without the grant is another call.
      refused([entry(inv(FACTORY, 'create_and_enroll', args(), subs())), sourced()]);
    });
  });
});
