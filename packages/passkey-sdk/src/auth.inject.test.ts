import { describe, expect, it } from 'vitest';
import {
  Account,
  Address,
  hash,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { Buffer } from 'buffer';
import { buildAuthHashAt, DEFAULT_EXPIRATION_OFFSET, injectAuthPayloadXdr } from './auth.js';

const TESTNET = 'Test SDF Network ; September 2015';
const ACCOUNT = StrKey.encodeContract(new Uint8Array(32).fill(0xab));
const SOURCE = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';

const call = new xdr.InvokeContractArgs({
  contractAddress: Address.fromString(ACCOUNT).toScAddress(),
  functionName: 'execute',
  args: [],
});

function unsignedEntry(v2 = false): xdr.SorobanAuthorizationEntry {
  const creds = new xdr.SorobanAddressCredentials({
    address: Address.fromString(ACCOUNT).toScAddress(),
    nonce: 7n,
    signatureExpirationLedger: 0,
    signature: xdr.ScVal.scvVoid(),
  });
  return new xdr.SorobanAuthorizationEntry({
    credentials: v2
      ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(creds)
      : xdr.SorobanCredentials.sorobanCredentialsAddress(creds),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call),
      subInvocations: [],
    }),
  });
}

function txWith(entry: xdr.SorobanAuthorizationEntry): Transaction {
  return new TransactionBuilder(new Account(SOURCE, '1'), { fee: '100', networkPassphrase: TESTNET })
    .addOperation(
      Operation.invokeHostFunction({
        func: xdr.HostFunction.hostFunctionTypeInvokeContract(call),
        auth: [entry],
      }),
    )
    .setTimeout(0)
    .build();
}

/** The first auth entry of `tx` as it SERIALIZES, not as its parsed operations show it. */
function wireEntry(tx: Transaction): xdr.SorobanAuthorizationEntry {
  const env = xdr.TransactionEnvelope.fromXdr(tx.toEnvelope().toXdr('base64'), 'base64');
  const op = xdr.expectUnionVariant(env, 'envelopeTypeTx').v1.tx.operations[0]!;
  return xdr.expectUnionVariant(op.body, 'invokeHostFunction').invokeHostFunctionOp.auth[0]!;
}

const payload = xdr.ScVal.scvSymbol('signed');

describe('injectAuthPayloadXdr (stellar-sdk 17: immutable transactions)', () => {
  it('puts the signature into the transaction that is serialized, and leaves the input unchanged', () => {
    const tx = txWith(unsignedEntry());
    const signed = injectAuthPayloadXdr(tx, payload.toXdr(), 1_000, 50);

    const creds = xdr.expectUnionVariant(wireEntry(signed).credentials, 'sorobanCredentialsAddress').address;
    expect(creds.signature.toXdr('base64')).toBe(payload.toXdr('base64'));
    expect(creds.signatureExpirationLedger).toBe(1_050);
    expect(creds.nonce).toBe(7n);
    // The root invocation is untouched.
    expect(wireEntry(signed).rootInvocation.toXdr('base64')).toBe(unsignedEntry().rootInvocation.toXdr('base64'));
    // The input still carries the unsigned entry.
    const before = xdr.expectUnionVariant(wireEntry(tx).credentials, 'sorobanCredentialsAddress').address;
    expect(before.signature.type).toBe('scvVoid');
  });

  it('keeps the signature through TransactionBuilder.cloneFrom, which re-reads the XDR', () => {
    const signed = injectAuthPayloadXdr(txWith(unsignedEntry()), payload.toXdr(), 1_000, undefined);
    const refitted = TransactionBuilder.cloneFrom(signed, { fee: '200', networkPassphrase: TESTNET }).build();
    const creds = xdr.expectUnionVariant(wireEntry(refitted).credentials, 'sorobanCredentialsAddress').address;
    expect(creds.signature.toXdr('base64')).toBe(payload.toXdr('base64'));
    expect(creds.signatureExpirationLedger).toBe(1_000 + DEFAULT_EXPIRATION_OFFSET);
  });

  it('signs addressV2 credentials (CAP-71) and keeps their type', () => {
    const signed = injectAuthPayloadXdr(txWith(unsignedEntry(true)), payload.toXdr(), 1_000, 50);
    const creds = xdr.expectUnionVariant(wireEntry(signed).credentials, 'sorobanCredentialsAddressV2').addressV2;
    expect(creds.signature.toXdr('base64')).toBe(payload.toXdr('base64'));
    expect(creds.signatureExpirationLedger).toBe(1_050);
  });
});

describe('buildAuthHashAt', () => {
  it('for address credentials, is the hash of the ENVELOPE_TYPE_SOROBAN_AUTHORIZATION preimage Nido built by hand before stellar-sdk 17', () => {
    const entry = unsignedEntry();
    const manual = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
      new xdr.HashIdPreimageSorobanAuthorization({
        networkId: hash(Buffer.from(TESTNET, 'utf-8')),
        nonce: 7n,
        signatureExpirationLedger: 6_000_000,
        invocation: entry.rootInvocation,
      }),
    );
    expect(buildAuthHashAt(entry, TESTNET, 6_000_000).toString('hex')).toBe(
      Buffer.from(hash(manual.toXdr())).toString('hex'),
    );
  });

  it('for addressV2 credentials, binds the address (a different payload from the same entry as address credentials)', () => {
    expect(buildAuthHashAt(unsignedEntry(true), TESTNET, 6_000_000).toString('hex')).not.toBe(
      buildAuthHashAt(unsignedEntry(), TESTNET, 6_000_000).toString('hex'),
    );
  });
});
