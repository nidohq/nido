/**
 * What enrolling, renewing and closing a fee account read and write on
 * chain (`FeeChain`), F's own calls among them (`invokeAs`), and its
 * implementation over RPC (`rpcFeeChain`). `enroll.ts` and `create.ts` take
 * a `FeeChain`, so their rules run against a stub in tests.
 */

import {
  Account,
  Address,
  Keypair,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { feeAccount } from '@nidohq/passkey-sdk';
import { NATIVE_SAC_ID, NETWORK_PASSPHRASE, RPC_URL, latestLedgerSequence } from '../network';
import { DUMMY_SOURCE } from '../simulateRead';
import { FRIENDBOT_URL, signAndSubmit, type SubmitterOverride } from '../primaryPasskeySigner';
import { classicSubmitAndPoll } from '../signing/submit';
import { FEE_ACCOUNT_INCLUSION_FEE, FEE_BUDGET_CONTRACT } from './config';
import { read } from './submit';

/** Who pays for an account call: the account's own submit path (its
 *  enrolled fee account), or a `SubmitterOverride`. */
export type Payer = 'fee-account' | SubmitterOverride;

export interface Allowance {
  amount: bigint;
  expirationLedger: number;
}

export interface FeeChain {
  latestLedger(): Promise<number>;
  /** `address`'s native balance in stroops, its reserve included, or `null`
   *  when the account does not exist. */
  balance(address: string): Promise<bigint | null>;
  /** Have Friendbot create and fund `address` (testnet). */
  fund(address: string): Promise<void>;
  /** Every fee-budget entry of `account`, by index. */
  entries(account: string): Promise<feeAccount.BudgetStatus[]>;
  /** What `spender` (the fee-budget contract unless named) may still move
   *  out of `from`'s native balance, and the last ledger it may; zeros when
   *  `from` allows nothing. */
  allowance(from: string, spender?: string): Promise<Allowance>;
  /** `account.execute(call)` with one passkey approval, paid by `payer`:
   *  the call's return value once it has landed. Where the account's fee
   *  account pays, `onFeeKey` is given its key from that same approval. */
  execute(
    account: string,
    call: feeAccount.AccountCall,
    payer: Payer,
    onFeeKey?: (key: Keypair) => void,
  ): Promise<xdr.ScVal | undefined>;
  /** Submit `operation` from `fee`, sourced, authorized and paid by F, and
   *  wait for it to land: its hash. */
  invokeAs(fee: Keypair, operation: xdr.Operation): Promise<string>;
}

/** The native token's `transfer(from, to, amount)`. */
export function transferOperation(from: string, to: string, amount: bigint): xdr.Operation {
  return Operation.invokeContractFunction({
    contract: NATIVE_SAC_ID,
    function: 'transfer',
    args: [new Address(from).toScVal(), new Address(to).toScVal(), nativeToScVal(amount, { type: 'i128' })],
  });
}

/** The native token's `approve(from, spender, amount, expiration_ledger)`. */
export function approveOperation(from: string, spender: string, amount: bigint, expirationLedger: number): xdr.Operation {
  return Operation.invokeContractFunction({
    contract: NATIVE_SAC_ID,
    function: 'approve',
    args: [
      new Address(from).toScVal(),
      new Address(spender).toScVal(),
      nativeToScVal(amount, { type: 'i128' }),
      nativeToScVal(expirationLedger, { type: 'u32' }),
    ],
  });
}

/** `account` takes `amount` of `from`'s native balance through the
 *  allowance `from` gave it: the native token's
 *  `transfer_from(account, from, account, amount)`. */
export function reclaimCall(account: string, from: string, amount: bigint): feeAccount.AccountCall {
  return {
    target: NATIVE_SAC_ID,
    fn: 'transfer_from',
    fnArgs: [
      new Address(account).toScVal(),
      new Address(from).toScVal(),
      new Address(account).toScVal(),
      nativeToScVal(amount, { type: 'i128' }),
    ],
  };
}

/** What creating an account with a fee account uses: the `FeeChain`, whose
 *  `invokeAs` also submits the factory's `create_account` from F. */
export type NewAccountChain = FeeChain;

/** The ledger key of the native token's allowance from `account` to
 *  `spender` (the fee-budget contract unless named): the stellar-asset
 *  contract's temporary `DataKey::Allowance(AllowanceDataKey { from, spender })`. */
export function allowanceLedgerKey(account: string, spender: string = FEE_BUDGET_CONTRACT): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(NATIVE_SAC_ID).toScAddress(),
      key: xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol('Allowance'),
        xdr.ScVal.scvMap([
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('from'), val: new Address(account).toScVal() }),
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('spender'), val: new Address(spender).toScVal() }),
        ]),
      ]),
      durability: xdr.ContractDataDurability.temporary,
    }),
  );
}

/** The stellar-asset contract's `AllowanceValue { amount, live_until_ledger }`. */
export function decodeAllowance(val: xdr.ScVal): Allowance {
  const v = scValToNative(val) as { amount: bigint; live_until_ledger: number };
  return { amount: BigInt(v.amount), expirationLedger: Number(v.live_until_ledger) };
}

/** `account.execute(call.target, call.fn, call.fnArgs)`. */
export function executeOperation(account: string, call: feeAccount.AccountCall): xdr.Operation {
  return Operation.invokeContractFunction({
    contract: account,
    function: 'execute',
    args: [
      Address.fromString(call.target).toScVal(),
      nativeToScVal(call.fn, { type: 'symbol' }),
      xdr.ScVal.scvVec(call.fnArgs),
    ],
  });
}

export function rpcFeeChain(server = new rpc.Server(RPC_URL)): NewAccountChain {
  const exists = async (address: string) => {
    try {
      await server.getAccount(address);
      return true;
    } catch {
      return false;
    }
  };
  return {
    latestLedger: () => latestLedgerSequence(server),

    async balance(address) {
      if (!(await exists(address))) return null;
      const v = await read(server, DUMMY_SOURCE, NATIVE_SAC_ID, 'balance', [new Address(address).toScVal()]);
      return BigInt(scValToNative(v) as bigint);
    },

    async fund(address) {
      const resp = await fetch(`${FRIENDBOT_URL}?addr=${address}`);
      // Friendbot refuses an account it already funded; that one exists.
      if (!resp.ok && !(await exists(address))) {
        throw new Error(`Friendbot could not fund the fee account: ${resp.status} ${resp.statusText}`);
      }
    },

    async entries(account) {
      const n = feeAccount.decodeCount(await read(server, DUMMY_SOURCE, FEE_BUDGET_CONTRACT, 'count', feeAccount.countArgs(account)));
      const out: feeAccount.BudgetStatus[] = [];
      for (let i = 0; i < n; i++) {
        out.push(feeAccount.decodeStatus(await read(server, DUMMY_SOURCE, FEE_BUDGET_CONTRACT, 'status', feeAccount.statusArgs(account, i))));
      }
      return out;
    },

    async allowance(from, spender) {
      const { entries } = await server.getLedgerEntries(allowanceLedgerKey(from, spender));
      const entry = entries[0];
      return entry ? decodeAllowance(xdr.expectUnionVariant(entry.val, 'contractData').contractData.val) : { amount: 0n, expirationLedger: 0 };
    },

    async execute(account, call, payer, onFeeKey) {
      const sent = await signAndSubmit({
        account,
        operation: executeOperation(account, call),
        submitter: payer === 'fee-account' ? undefined : payer,
        onFeeKey,
      });
      const landed = await server.getTransaction(sent.hash);
      return landed.status === rpc.Api.GetTransactionStatus.SUCCESS ? landed.returnValue : undefined;
    },

    async invokeAs(fee, operation) {
      const source = await server.getAccount(fee.publicKey());
      const tx = new TransactionBuilder(new Account(source.accountId(), source.sequenceNumber()), {
        fee: String(FEE_ACCOUNT_INCLUSION_FEE),
        networkPassphrase: NETWORK_PASSPHRASE,
      })
        .addOperation(operation)
        .setTimeout(300)
        .build();
      const sim = await server.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(sim)) throw new Error(`Simulation failed: ${sim.error}`);
      if (rpc.Api.isSimulationRestore(sim)) throw new Error('Simulation failed: a ledger entry needs restoring first.');
      return (await classicSubmitAndPoll(rpc.assembleTransaction(tx, sim).build(), fee, server)).hash;
    },
  };
}
