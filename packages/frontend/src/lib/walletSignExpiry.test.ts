// How long the account authorization signed by signTransactionXdr stays
// valid, read from the signed transaction it returns. The windows are the
// recorded decisions for this signer: 20 ledgers when Nido submits, 12 more
// for each further passkey prompt, and 120 for a sign-only transaction the
// dApp submits itself. All count from the simulation's latest ledger.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Account,
  Address,
  Networks,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk';

const ACCOUNT = 'CBMBRGUZEDMOKBU7SWEHQPXQCWCC5C3NCG4HK7RDHP74YWVUPTLEYXNF';
const DAPP = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const VERIFIER = 'CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA';
const SOURCE = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
const KEY = '04' + 'ab'.repeat(64);
const OTHER_KEY = '04' + 'cd'.repeat(64);
const LATEST_LEDGER = 1_000;

const h = vi.hoisted(() => ({
  /** What the RPC server answers every simulation with. */
  simulation: null as unknown,
  /** The External signers of the rule the ceremony signs under. */
  signers: [] as { verifier: string; publicKey: Uint8Array }[],
}));

vi.mock('@stellar/stellar-sdk', async (orig) => {
  const sdk = await orig<typeof import('@stellar/stellar-sdk')>();
  class FakeServer {
    async getAccount(id: string) {
      return new sdk.Account(id, '1');
    }
    async simulateTransaction() {
      return h.simulation;
    }
  }
  return { ...sdk, rpc: { ...sdk.rpc, Server: FakeServer } };
});
vi.mock('@nidohq/passkey-sdk', async (orig) => {
  const sdk = await orig<typeof import('@nidohq/passkey-sdk')>();
  return {
    ...sdk,
    loadCredential: () => ({ credentialId: new Uint8Array(16), publicKey: KEY }),
    computeAuthDigest: () => new Uint8Array(32).fill(9),
    parseAssertionResponse: () => ({
      authenticatorData: new Uint8Array([1]),
      clientDataJson: new Uint8Array([2]),
      signature: new Uint8Array(64).fill(3),
    }),
    // A further prompt's assertion belongs to the first signer still waiting.
    identifyAssertionSigner: async () => 0,
    perch: { ...sdk.perch, authDigestScheme: async () => 'addr_oz_v1' },
  };
});
vi.mock('./policyChainFetch.js', async (orig) => ({
  ...(await orig<typeof import('./policyChainFetch.js')>()),
  readAccountConfiguration: async () => ({ revision: 1n, rules: [] }),
  selectContextRules: () => ({ ruleIds: [0], rules: [{ id: 0, signers: [] }], verifier: VERIFIER, revision: 1n }),
  ruleAuthInfo: async () => ({ contract: null, externalSigners: h.signers, delegatedCount: 0, policyCount: 0 }),
}));
vi.mock('./pqKey/cosign', () => ({
  mainKeyCosigner: async () => null,
  otherDeviceHint: () => undefined,
}));
vi.mock('./signing/authReview.js', async (orig) => ({
  ...(await orig<typeof import('./signing/authReview.js')>()),
  proofShapeProblem: () => undefined,
  describeAuthTree: () => ({}),
  authTreeProblem: () => undefined,
  authContexts: () => [{ contract: DAPP, function: 'set_status' }],
}));

import { signTransactionXdr } from './walletSign';

const call = new xdr.InvokeContractArgs({
  contractAddress: Address.fromString(DAPP).toScAddress(),
  functionName: 'set_status',
  args: [],
});
const invocation = new xdr.SorobanAuthorizedInvocation({
  function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call),
  subInvocations: [],
});

/** The account's entry as a recording simulation returns it: unsigned. */
function recordedEntry(): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(ACCOUNT).toScAddress(),
        nonce: 7n,
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: invocation,
  });
}

const dappTxXdr = new TransactionBuilder(new Account(SOURCE, '1'), { fee: '100', networkPassphrase: Networks.TESTNET })
  .addOperation(Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(call), auth: [] }))
  .setTimeout(0)
  .build()
  .toXDR();

const keyBytes = (hex: string) => Uint8Array.from(hex.match(/../g)!.map((b) => parseInt(b, 16)));

/** Sign the dApp transaction and return the expiration ledger of the
 *  account's authorization in the signed transaction. */
async function signedExpiration(signOnly: boolean): Promise<number> {
  const signed = await signTransactionXdr({
    account: ACCOUNT,
    txXdr: dappTxXdr,
    networkPassphrase: Networks.TESTNET,
    reviewedInvocationXdr: invocation.toXdr('base64'),
    signOnly,
  });
  const tx = TransactionBuilder.fromXDR(signed, Networks.TESTNET) as Transaction;
  const op = tx.operations[0] as Operation.InvokeHostFunction;
  const creds = xdr.expectUnionVariant(op.auth![0]!.credentials, 'sorobanCredentialsAddress').address;
  expect(Address.fromScAddress(creds.address).toString()).toBe(ACCOUNT);
  expect(creds.signature.type).not.toBe('scvVoid');
  return creds.signatureExpirationLedger;
}

let get: ReturnType<typeof vi.fn>;
beforeEach(() => {
  h.simulation = {
    _parsed: true,
    id: '1',
    latestLedger: LATEST_LEDGER,
    events: [],
    minResourceFee: '100',
    transactionData: new SorobanDataBuilder(),
    result: { auth: [recordedEntry()], retval: xdr.ScVal.scvVoid() },
  };
  h.signers = [{ verifier: VERIFIER, publicKey: keyBytes(KEY) }];
  get = vi.fn(async () => ({
    rawId: new ArrayBuffer(16),
    response: { authenticatorData: new ArrayBuffer(1), clientDataJSON: new ArrayBuffer(1), signature: new ArrayBuffer(1) },
    getClientExtensionResults: () => ({}),
  }));
  Object.defineProperty(navigator, 'credentials', { configurable: true, value: { get } });
});

describe('signTransactionXdr signature expiration', () => {
  it('is 20 ledgers after the simulation for a transaction Nido submits, with one prompt', async () => {
    expect(await signedExpiration(false)).toBe(LATEST_LEDGER + 20);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('is 32 ledgers after the simulation when the rule needs two passkeys', async () => {
    h.signers = [
      { verifier: VERIFIER, publicKey: keyBytes(KEY) },
      { verifier: VERIFIER, publicKey: keyBytes(OTHER_KEY) },
    ];
    expect(await signedExpiration(false)).toBe(LATEST_LEDGER + 32);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('is 120 ledgers after the simulation for a sign-only transaction', async () => {
    expect(await signedExpiration(true)).toBe(LATEST_LEDGER + 120);
    expect(get).toHaveBeenCalledTimes(1);
  });
});
