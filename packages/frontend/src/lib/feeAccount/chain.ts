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
import { readBack } from './readBack';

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
  /** What the fee-budget contract may still move out of `account`, and the
   *  last ledger it may; zeros when the account allows nothing. */
  allowance(account: string): Promise<Allowance>;
  /** What `account` may still move out of its fee account `fee` (F's grant
   *  to the account, nido#469), and the last ledger it may; zeros when F
   *  allows nothing. */
  feeGrant(fee: string, account: string): Promise<Allowance>;
  /** `account.execute(call)` with one passkey approval, paid by `payer`:
   *  the call's return value once it has landed. */
  execute(account: string, call: feeAccount.AccountCall, payer: Payer): Promise<xdr.ScVal | undefined>;
  /** Submit `operation` from `fee`, sourced, authorized and paid by F, and
   *  wait for it to land: its hash. `checkFee` sees the final fee, in
   *  stroops, before F signs, and throws to refuse it. */
  invokeAs(fee: Keypair, operation: xdr.Operation, checkFee?: (fee: bigint) => void): Promise<string>;
}

/** What F's minimum balance is made of, as the ledger holds it, with F's
 *  balance from the same read: everything in stroops. */
export interface FeeAccountLedger {
  /** F's native balance, its reserve included. */
  balance: bigint;
  /** The network's base reserve, from the latest ledger header. */
  baseReserve: bigint;
  subentries: number;
  sponsoring: number;
  sponsored: number;
  sellingLiabilities: bigint;
}

/** The live reads a sweep plans from (`sweep.ts`). */
export interface SweepReads {
  /** `address`'s account entry and the network's base reserve, or `null`
   *  when the account does not exist. */
  feeAccountLedger(address: string): Promise<FeeAccountLedger | null>;
}

/** `entry`'s balance, subentries, sponsorships and selling liabilities, for
 *  a network whose base reserve is `baseReserve`. */
export function feeAccountLedgerOf(entry: xdr.AccountEntry, baseReserve: bigint): FeeAccountLedger {
  const v1 = entry.ext.type === 'v1' ? entry.ext.v1 : null;
  const v2 = v1?.ext.type === 'v2' ? v1.ext.v2 : null;
  return {
    balance: entry.balance,
    baseReserve,
    subentries: entry.numSubEntries,
    sponsoring: v2?.numSponsoring ?? 0,
    sponsored: v2?.numSponsored ?? 0,
    sellingLiabilities: v1?.liabilities.selling ?? 0n,
  };
}

/** The native token's `transfer(from, to, amount)`. */
export function transferOperation(from: string, to: string, amount: bigint): xdr.Operation {
  return Operation.invokeContractFunction({
    contract: NATIVE_SAC_ID,
    function: 'transfer',
    args: [new Address(from).toScVal(), new Address(to).toScVal(), nativeToScVal(amount, { type: 'i128' })],
  });
}

/** The native token's `approve(from, spender, amount, expiration_ledger)`,
 *  as `from` submits it itself: F's grant to the account (nido#469). */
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

/** `C.execute(token, transfer_from, [C, from, to, amount])`: the account
 *  spends F's grant to it, moving `amount` from F `from` to `to`. */
export function transferFromCall(account: string, from: string, to: string, amount: bigint): feeAccount.AccountCall {
  return {
    target: NATIVE_SAC_ID,
    fn: 'transfer_from',
    fnArgs: [
      new Address(account).toScVal(),
      new Address(from).toScVal(),
      new Address(to).toScVal(),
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

export function rpcFeeChain(server = new rpc.Server(RPC_URL)): NewAccountChain & SweepReads {
  const exists = async (address: string) => {
    try {
      await server.getAccount(address);
      return true;
    } catch {
      return false;
    }
  };
  const allowanceOf = async (from: string, spender: string): Promise<Allowance> => {
    const { entries } = await server.getLedgerEntries(allowanceLedgerKey(from, spender));
    const entry = entries[0];
    return entry ? decodeAllowance(xdr.expectUnionVariant(entry.val, 'contractData').contractData.val) : { amount: 0n, expirationLedger: 0 };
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

    async feeAccountLedger(address) {
      const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrPublicKey() }));
      // The raw answer: the SDK's decoded one also decodes the tip's close
      // meta, which can throw (`latestLedgerSequence`).
      const [{ entries }, latest] = await Promise.all([server.getLedgerEntries(key), server._getLatestLedger()]);
      const entry = entries[0];
      if (!entry) return null;
      const baseReserve = BigInt(xdr.LedgerHeader.fromXdr(latest.headerXdr, 'base64').baseReserve);
      return feeAccountLedgerOf(xdr.expectUnionVariant(entry.val, 'account').account, baseReserve);
    },

    allowance: (account) => allowanceOf(account, FEE_BUDGET_CONTRACT),
    feeGrant: (fee, account) => allowanceOf(fee, account),

    async execute(account, call, payer) {
      const sent = await signAndSubmit({
        account,
        operation: executeOperation(account, call),
        submitter: payer === 'fee-account' ? undefined : payer,
      });
      // signAndSubmit saw it land, but this read can reach an RPC node that
      // hasn't yet: wait for it rather than read "not found" as no result.
      let landed = await server.getTransaction(sent.hash);
      for (let i = 1; landed.status === rpc.Api.GetTransactionStatus.NOT_FOUND && i < readBack.attempts; i++) {
        await new Promise((r) => setTimeout(r, readBack.delayMs));
        landed = await server.getTransaction(sent.hash);
      }
      return landed.status === rpc.Api.GetTransactionStatus.SUCCESS ? landed.returnValue : undefined;
    },

    async invokeAs(fee, operation, checkFee) {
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
      return (await classicSubmitAndPoll(rpc.assembleTransaction(tx, sim).build(), fee, server, checkFee)).hash;
    },
  };
}
