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
import {
  buildAuthHash,
  buildAuthHashAt,
  ceremonyExpirationOffset,
  DEFAULT_EXPIRATION_OFFSET,
  expirationOffset,
  injectAuthPayloadXdr,
  MAX_EXPIRATION_OFFSET,
} from './auth.js';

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

describe('signature expiration offset', () => {
  it('defaults to 20 ledgers', () => {
    expect(DEFAULT_EXPIRATION_OFFSET).toBe(20);
    expect(expirationOffset()).toBe(20);
    const signed = injectAuthPayloadXdr(txWith(unsignedEntry()), payload.toXdr(), 1_000, undefined);
    const creds = xdr.expectUnionVariant(wireEntry(signed).credentials, 'sorobanCredentialsAddress').address;
    expect(creds.signatureExpirationLedger).toBe(1_020);
  });

  it('clamps a longer offset to 120 ledgers, in the hash and the injector alike', () => {
    expect(MAX_EXPIRATION_OFFSET).toBe(120);
    expect(expirationOffset(10_000)).toBe(120);
    expect(expirationOffset(120)).toBe(120);
    expect(expirationOffset(21)).toBe(21);
    const signed = injectAuthPayloadXdr(txWith(unsignedEntry()), payload.toXdr(), 1_000, 10_000);
    const creds = xdr.expectUnionVariant(wireEntry(signed).credentials, 'sorobanCredentialsAddress').address;
    expect(creds.signatureExpirationLedger).toBe(1_120);
    // The digest the signer signs binds the same clamped expiration.
    expect(buildAuthHash(unsignedEntry(), TESTNET, 1_000, 10_000).toString('hex')).toBe(
      buildAuthHashAt(unsignedEntry(), TESTNET, 1_120).toString('hex'),
    );
    expect(buildAuthHash(unsignedEntry(), TESTNET, 1_000).toString('hex')).toBe(
      buildAuthHashAt(unsignedEntry(), TESTNET, 1_020).toString('hex'),
    );
  });

  it('uses the 20-ledger default for an offset that is not a positive whole number', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(expirationOffset(bad)).toBe(20);
    }
    const signed = injectAuthPayloadXdr(txWith(unsignedEntry()), payload.toXdr(), 1_000, 0);
    const creds = xdr.expectUnionVariant(wireEntry(signed).credentials, 'sorobanCredentialsAddress').address;
    expect(creds.signatureExpirationLedger).toBe(1_020);
  });

  // One prompt keeps the 20-ledger default; each further prompt adds its
  // 60 s WebAuthn timeout, 12 ledgers at about 5 s per ledger.
  it('allows 12 more ledgers for each further passkey prompt, up to 120', () => {
    expect(ceremonyExpirationOffset(1)).toBe(20);
    expect(ceremonyExpirationOffset(2)).toBe(32);
    expect(ceremonyExpirationOffset(3)).toBe(44);
    expect(ceremonyExpirationOffset(10)).toBe(120);
    for (const bad of [0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(ceremonyExpirationOffset(bad)).toBe(20);
    }
    // The hash and the injector bind the same expiration for that offset.
    const offset = ceremonyExpirationOffset(2);
    const signed = injectAuthPayloadXdr(txWith(unsignedEntry()), payload.toXdr(), 1_000, offset);
    const creds = xdr.expectUnionVariant(wireEntry(signed).credentials, 'sorobanCredentialsAddress').address;
    expect(creds.signatureExpirationLedger).toBe(1_032);
    expect(buildAuthHash(unsignedEntry(), TESTNET, 1_000, offset).toString('hex')).toBe(
      buildAuthHashAt(unsignedEntry(), TESTNET, 1_032).toString('hex'),
    );
  });
});
