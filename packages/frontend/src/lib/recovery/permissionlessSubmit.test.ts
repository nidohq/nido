// `submitPermissionlessOp` (`../recoverySubmit.ts`): recovery's permissionless
// steps (opening an attempt, ZK evidence, completion) need someone to pay.
// Where the build has a relayer, as mainnet does, the relayer pays; a
// Friendbot-funded browser key only exists on testnet (nidohq/nido#456).
// (Beside the recovery pages so their CI step runs it.)
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Address, Operation, StrKey, xdr, type Transaction } from '@stellar/stellar-sdk';

const state = vi.hoisted(() => ({
  accountsRead: [] as string[],
  simulated: 0,
  sent: 0,
  relayed: [] as Transaction[],
}));

const SIM_SOURCE = vi.hoisted(() => 'GB62GN4DMXIPFGZMGITUP2XIGIVDV3IBK263LMEVQ7AEBHF6KWXLIM6V');

vi.mock('@stellar/stellar-sdk', async (orig) => {
  const sdk = await orig<typeof import('@stellar/stellar-sdk')>();
  class Server {
    async getAccount(id: string) {
      state.accountsRead.push(id);
      return new sdk.Account(id, '1');
    }
    async simulateTransaction() {
      state.simulated++;
      return sdk.rpc.parseRawSimulation({
        id: '1',
        latestLedger: 100,
        minResourceFee: '100',
        transactionData: new sdk.SorobanDataBuilder().build().toXDR('base64'),
        results: [{ auth: [], xdr: sdk.xdr.ScVal.scvU32(7).toXDR('base64') }],
      } as never);
    }
    async sendTransaction() {
      state.sent++;
      return { status: 'PENDING', hash: 'e'.repeat(64) };
    }
    async getTransaction() {
      return { status: 'SUCCESS', returnValue: sdk.xdr.ScVal.scvU32(7) };
    }
  }
  return { ...sdk, rpc: { ...sdk.rpc, Server } };
});
vi.mock('../network.js', () => ({
  RPC_URL: 'http://rpc.invalid',
  NETWORK_PASSPHRASE: 'Public Global Stellar Network ; September 2015',
  RELAYER_SIM_SOURCE: SIM_SOURCE,
}));
vi.mock('../primaryPasskeySigner.js', async () => {
  const { Keypair } = await import('@stellar/stellar-sdk');
  return { getSubmitter: vi.fn(async () => Keypair.random()) };
});
vi.mock('../relayerClient.js', () => ({ relayerEnabled: () => true }));
vi.mock('../walletConnect.js', () => ({ signTransaction: vi.fn() }));
vi.mock('../signing/submit.js', () => ({
  relayerSubmitAndConfirm: vi.fn(async (tx: Transaction) => {
    state.relayed.push(tx);
    return { hash: 'd'.repeat(64) };
  }),
}));

import { submitPermissionlessOp } from '../recoverySubmit.js';
import { getSubmitter } from '../primaryPasskeySigner.js';

const CONTROLLER = StrKey.encodeContract(Buffer.alloc(32, 7));
const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 8));
const openAttempt = () =>
  Operation.invokeContractFunction({
    contract: CONTROLLER,
    function: 'open_attempt',
    args: [Address.fromString(ACCOUNT).toScVal()],
  });

beforeEach(() => {
  state.accountsRead = [];
  state.simulated = 0;
  state.sent = 0;
  state.relayed = [];
  vi.mocked(getSubmitter).mockClear();
});

describe('a permissionless recovery step where the build has a relayer', () => {
  it('is paid by the relayer: no Friendbot key, nothing sent from this browser', async () => {
    const { hash, retval } = await submitPermissionlessOp(openAttempt());

    expect(getSubmitter).not.toHaveBeenCalled();
    expect(state.accountsRead).toEqual([SIM_SOURCE]);
    expect(state.simulated).toBe(1);
    expect(state.sent).toBe(0);
    expect(state.relayed).toHaveLength(1);
    expect(hash).toBe('d'.repeat(64));
    // Read from the applied transaction, as on the browser-key path.
    expect(retval?.toXDR('base64')).toBe(xdr.ScVal.scvU32(7).toXDR('base64'));
  });

  it('hands the relayer the same call the recovery page built', async () => {
    await submitPermissionlessOp(openAttempt());
    const op = state.relayed[0]!.operations[0] as Operation.InvokeHostFunction;
    const call = xdr.expectUnionVariant(op.func, 'hostFunctionTypeInvokeContract').invokeContract;
    expect(Address.fromScAddress(call.contractAddress).toString()).toBe(CONTROLLER);
    expect(call.functionName.toString()).toBe('open_attempt');
  });
});

describe('a permissionless recovery step without a relayer (testnet)', () => {
  it("is paid by this browser's Friendbot-funded key, as before", async () => {
    await submitPermissionlessOp(openAttempt(), undefined, { relayer: false });

    expect(getSubmitter).toHaveBeenCalledTimes(1);
    expect(state.relayed).toHaveLength(0);
    expect(state.sent).toBe(1);
  });
});
