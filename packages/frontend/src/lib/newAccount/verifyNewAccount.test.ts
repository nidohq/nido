// verifyNewNidoAccount: what the apex's hand-off and the account list accept as a finished
// setup: a fresh account, or one whose post-quantum first document landed,
// read from the chain alone (they hold no record of the setup's key).
import { describe, expect, it, vi } from 'vitest';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { docHash, perch } from '@nidohq/passkey-sdk';
import { deriveMainKey, DERIVATION_V1 } from '../pqKey/derive';
import { hybridFirstDoc, hybridRecordOnChain } from './hybridSetup';
import { verifyNewNidoAccount } from './verifyNewAccount';

const T = perch.TESTNET;
const ACCOUNT = 'CBMBRGUZEDMOKBU7SWEHQPXQCWCC5C3NCG4HK7RDHP74YWVUPTLEYXNF';
const PASSKEY = '04' + 'ab'.repeat(64);
const VERIFIER = { verifier: T.mldsaVerifier!, verifierName: T.mldsaVerifierName! };
const key = deriveMainKey(Uint8Array.from({ length: 32 }, (_, i) => i), DERIVATION_V1);

const passkeySigner = { kind: 'external' as const, verifier: T.webauthnVerifier, key: hexToBytes(PASSKEY) };
const pqSigner = { kind: 'external' as const, verifier: T.mldsaVerifier!, key: key.commitment };

function configuration(over: Partial<perch.AccountConfiguration> = {}): perch.AccountConfiguration {
  return {
    revision: 0n,
    docHash: null,
    rules: [
      { id: 0, recovery: false, name: 'admin', contract: ACCOUNT, validUntil: null, signers: [passkeySigner], policies: [] },
    ],
    recoveryController: null,
    recoveryRule: null,
    gate: null,
    recoveryGeneration: 0n,
    infra: { docCompiler: T.docCompiler, interpreter: T.interpreter, spendingLimit: T.spendingLimit },
    ...over,
  } as perch.AccountConfiguration;
}

function hybrid(commitment = key.commitment, over: Partial<perch.AccountConfiguration> = {}): perch.AccountConfiguration {
  const doc = hybridFirstDoc({
    network: T.network,
    webauthnVerifier: T.webauthnVerifier,
    passkeyHex: PASSKEY,
    adminScope: 'self-admin',
    verifier: VERIFIER,
    commitment,
  });
  const base = configuration();
  return configuration({
    revision: 1n,
    docHash: hexToBytes(docHash(doc)),
    rules: [{ ...base.rules[0]!, signers: [passkeySigner, { ...pqSigner, key: commitment }] }],
    ...over,
  });
}

const reads = (c: perch.AccountConfiguration): perch.NewAccountReads => ({
  code: vi.fn(async () => ({ wasmHash: T.accountWasmHash })),
  configuration: vi.fn(async () => c),
});

const verify = (c: perch.AccountConfiguration) =>
  verifyNewNidoAccount(ACCOUNT, hexToBytes(PASSKEY), { reads: reads(c) });

describe('verifyNewNidoAccount', () => {
  it('accepts a fresh account for this passkey', async () => {
    await expect(verify(configuration())).resolves.toBeUndefined();
  });

  it('accepts the account with its post-quantum first document, the key read from the account', async () => {
    await expect(verify(hybrid())).resolves.toBeUndefined();
  });

  it('refuses a document other than the first one for the key the account names', async () => {
    const other = deriveMainKey(new Uint8Array(32).fill(7), DERIVATION_V1).commitment;
    // The rule names one key, the document hash is for another.
    const c = hybrid(other);
    await expect(verify({ ...c, rules: hybrid().rules })).rejects.toThrow(perch.NewAccountRefused);
    await expect(verify(hybrid(key.commitment, { revision: 2n }))).rejects.toThrow(perch.NewAccountRefused);
    await expect(verify(hybrid(key.commitment, { recoveryController: 'C' }))).rejects.toThrow(perch.NewAccountRefused);
  });

  it('refuses a configured account with no ML-DSA signer under the deployment verifier', async () => {
    const c = hybrid();
    const foreign = { ...pqSigner, verifier: T.webauthnVerifier };
    await expect(verify({ ...c, rules: [{ ...c.rules[0]!, signers: [passkeySigner, foreign] }] })).rejects.toThrow(
      perch.NewAccountRefused,
    );
  });

  it('with onlyFresh, refuses the hybrid account as configured (the setup page reads its own record)', async () => {
    const err = await verifyNewNidoAccount(ACCOUNT, hexToBytes(PASSKEY), { reads: reads(hybrid()), onlyFresh: true }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(perch.NewAccountRefused);
    expect((err as perch.NewAccountRefused).problem).toBe('configured');
  });

  it("refuses another passkey's hybrid account", async () => {
    await expect(
      verifyNewNidoAccount(ACCOUNT, hexToBytes('04' + 'cd'.repeat(64)), { reads: reads(hybrid()) }),
    ).rejects.toThrow(perch.NewAccountRefused);
  });
});

describe('hybridRecordOnChain', () => {
  it("is the admin rule's ML-DSA signer, under the deployment's verifier", () => {
    expect(hybridRecordOnChain(hybrid(), T)).toEqual({ commitment: bytesToHex(key.commitment), ...VERIFIER });
  });

  it('is nothing for a passkey-only account, or a deployment without the verifier', () => {
    expect(hybridRecordOnChain(configuration(), T)).toBeNull();
    expect(hybridRecordOnChain(hybrid(), { ...T, mldsaVerifier: undefined, mldsaVerifierName: undefined })).toBeNull();
  });
});
