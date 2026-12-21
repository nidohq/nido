import { Buffer } from "buffer";
import { Address } from "@stellar/stellar-sdk";
import {
  AssembledTransaction,
  Client as ContractClient,
  ClientOptions as ContractClientOptions,
  MethodOptions,
  Result,
  Spec as ContractSpec,
} from "@stellar/stellar-sdk/contract";
import type {
  u32,
  i32,
  u64,
  i64,
  u128,
  i128,
  u256,
  i256,
  Option,
  Timepoint,
  Duration,
} from "@stellar/stellar-sdk/contract";
export * from "@stellar/stellar-sdk";
export * as contract from "@stellar/stellar-sdk/contract";
export * as rpc from "@stellar/stellar-sdk/rpc";

if (typeof window !== "undefined") {
  //@ts-ignore Buffer exists
  window.Buffer = window.Buffer || Buffer;
}





/**
 * The allowance `create_and_enroll` has the fee account (`Enrollment.fee`)
 * grant the new account over the native token: `approve(fee, account,
 * amount, expires)`. It lets the account take back what its fee account
 * holds, as after a recovery replaces the fee account (nido#469). The
 * wallet asks for more than the fee account will ever hold, until the
 * latest ledger the network lets an allowance live to.
 */
export interface Grant {
  amount: i128;
  expires: u32;
}



/**
 * The terms of the fee-budget entry `create_and_enroll` opens for the new
 * account: `fee` is both the entry's fee account and its executor. The
 * account is the treasury and the token is the native asset; the factory
 * fixes both.
 */
export interface Enrollment {
  cap: i128;
  expires: u32;
  fee: string;
  low: i128;
  target: i128;
}

export const FactoryError = {
  /**
   * `create_and_enroll` needs the admin to have pinned a fee budget.
   */
  1: {message:"NoFeeBudget"},
  /**
   * No verifier is pinned. The constructor requires one, so only a factory
   * upgraded from a release that allowed none can lack it; the admin pins
   * one with `pin_verifier`.
   */
  2: {message:"NoVerifier"}
}






export interface Client {
  /**
   * Construct and simulate a admin transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  admin: (options?: MethodOptions) => Promise<AssembledTransaction<string>>

  /**
   * Construct and simulate a manager transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The address that must authorize `create_account`, or `None` if anyone
   * may.
   */
  manager: (options?: MethodOptions) => Promise<AssembledTransaction<Option<string>>>

  /**
   * Construct and simulate a upgrade transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Replace the factory's wasm with the installed wasm `wasm_hash`, and
   * with it the account wasm hash new accounts are deployed from. Admin
   * only.
   */
  upgrade: ({wasm_hash}: {wasm_hash: Buffer}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a set_admin transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * admin-sep's default, plus an `AdminChanged` event so watchers see who
   * can change the factory.
   */
  set_admin: ({new_admin}: {new_admin: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a fee_budget transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The fee budget `create_and_enroll` enrolls new accounts in, or `None`
   * if none is pinned (`create_and_enroll` then refuses).
   */
  fee_budget: (options?: MethodOptions) => Promise<AssembledTransaction<Option<string>>>

  /**
   * Construct and simulate a set_manager transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Require `manager`'s authorization on every `create_account` from now
   * on, or nobody's with `None`. Admin only.
   */
  set_manager: ({manager}: {manager: Option<string>}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a pin_verifier transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Pin `verifier` for every account created afterwards. Admin only.
   */
  pin_verifier: ({verifier}: {verifier: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a get_c_address transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The address `create_account` deploys to for `setup_pk`.
   */
  get_c_address: ({setup_pk}: {setup_pk: Buffer}, options?: MethodOptions) => Promise<AssembledTransaction<string>>

  /**
   * Construct and simulate a create_account transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Deploy a Perch smart account at `get_c_address(setup_pk)` whose
   * constructor rule ("admin", scoped to the account itself) is the passkey
   * `key`, checked by the `WebAuthn` verifier. Everything else — further
   * signers, rules, and recovery — arrives through the account's first
   * `apply_doc`.
   * 
   * `setup_sig` is the setup key's Ed25519 signature over
   * `sha256("nido/bind/v1" || network_id || factory_id || key)`, so only
   * the holder of the setup key chooses the passkey at its address; the
   * manager, if one is set, decides only whether the account is created.
   * Refused with `NoVerifier` while no verifier is pinned.
   */
  create_account: ({setup_pk, key, setup_sig}: {setup_pk: Buffer, key: Buffer, setup_sig: Buffer}, options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a pin_fee_budget transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Have `create_and_enroll` open entries in `fee_budget`, a deployed
   * `perch-fee-budget`, and approve it as spender, for every account
   * created afterwards. Admin only.
   */
  pin_fee_budget: ({fee_budget}: {fee_budget: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a pinned_verifier transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The pinned `verifier` address (`None` only on a factory upgraded from a
   * release that allowed none).
   */
  pinned_verifier: (options?: MethodOptions) => Promise<AssembledTransaction<Option<string>>>

  /**
   * Construct and simulate a account_wasm_hash transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The installed `perch-account` wasm hash `create_account` deploys,
   * pinned when this wasm was built.
   */
  account_wasm_hash: (options?: MethodOptions) => Promise<AssembledTransaction<Buffer>>

  /**
   * Construct and simulate a create_and_enroll transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * `create_account`, then the new account's whole setup in one call:
   * its first document `doc` (none for a passkey-only account), an entry
   * on `enrollment`'s terms in the pinned fee budget, its allowance to
   * that budget for the entry's cap until it expires, and the fee
   * account's allowance to it on `grant`'s terms. All or nothing.
   * 
   * The account authorizes this call, with every argument, right after
   * it is deployed; that covers `apply_doc`, `open` and its `approve`,
   * so its passkey signs once. The fee account authorizes it too, at the
   * root, which covers its own `approve`: as the transaction's source it
   * needs no signature. Only the fee account can have the factory approve
   * from it, only for the account created here, on the terms it signed.
   * 
   * `setup_sig` is the setup key's signature over
   * `sha256("nido/bind-enroll/v1" || network_id || factory_id || key)`.
   * Refused with `NoFeeBudget` while no fee budget is pinned.
   */
  create_and_enroll: ({setup_pk, key, setup_sig, doc, enrollment, grant}: {setup_pk: Buffer, key: Buffer, setup_sig: Buffer, doc: Option<Buffer>, enrollment: Enrollment, grant: Grant}, options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a create_and_enroll_version transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Which `create_and_enroll` this factory has: 2, the one that also
   * makes the fee account's `Grant`. A factory without this view has the
   * first, and the wallet then has the fee account grant it separately.
   */
  create_and_enroll_version: (options?: MethodOptions) => Promise<AssembledTransaction<u32>>

}
export class Client extends ContractClient {
  static async deploy<T = Client>(
        /** Constructor/Initialization Args for the contract's `__constructor` method */
        {admin, verifier, manager}: {admin: string, verifier: string, manager: Option<string>},
    /** Options for initializing a Client as well as for calling a method, with extras specific to deploying. */
    options: MethodOptions &
      Omit<ContractClientOptions, "contractId"> & {
        /** The hash of the Wasm blob, which must already be installed on-chain. */
        wasmHash: Buffer | string;
        /** Salt used to generate the contract's ID. Passed through to {@link Operation.createCustomContract}. Default: random. */
        salt?: Buffer | Uint8Array;
        /** The format used to decode `wasmHash`, if it's provided as a string. */
        format?: "hex" | "base64";
      }
  ): Promise<AssembledTransaction<T>> {
    return ContractClient.deploy({admin, verifier, manager}, options)
  }
  constructor(public readonly options: ContractClientOptions) {
    super(
      new ContractSpec([ "AAAAAQAAAY9UaGUgYWxsb3dhbmNlIGBjcmVhdGVfYW5kX2Vucm9sbGAgaGFzIHRoZSBmZWUgYWNjb3VudCAoYEVucm9sbG1lbnQuZmVlYCkKZ3JhbnQgdGhlIG5ldyBhY2NvdW50IG92ZXIgdGhlIG5hdGl2ZSB0b2tlbjogYGFwcHJvdmUoZmVlLCBhY2NvdW50LAphbW91bnQsIGV4cGlyZXMpYC4gSXQgbGV0cyB0aGUgYWNjb3VudCB0YWtlIGJhY2sgd2hhdCBpdHMgZmVlIGFjY291bnQKaG9sZHMsIGFzIGFmdGVyIGEgcmVjb3ZlcnkgcmVwbGFjZXMgdGhlIGZlZSBhY2NvdW50IChuaWRvIzQ2OSkuIFRoZQp3YWxsZXQgYXNrcyBmb3IgbW9yZSB0aGFuIHRoZSBmZWUgYWNjb3VudCB3aWxsIGV2ZXIgaG9sZCwgdW50aWwgdGhlCmxhdGVzdCBsZWRnZXIgdGhlIG5ldHdvcmsgbGV0cyBhbiBhbGxvd2FuY2UgbGl2ZSB0by4AAAAAAAAAAAVHcmFudAAAAAAAAAIAAAAAAAAABmFtb3VudAAAAAAACwAAAAAAAAAHZXhwaXJlcwAAAAAE",
        "AAAAAAAAAAAAAAAFYWRtaW4AAAAAAAAAAAAAAQAAABM=",
        "AAAAAAAAAEpUaGUgYWRkcmVzcyB0aGF0IG11c3QgYXV0aG9yaXplIGBjcmVhdGVfYWNjb3VudGAsIG9yIGBOb25lYCBpZiBhbnlvbmUKbWF5LgAAAAAAB21hbmFnZXIAAAAAAAAAAAEAAAPoAAAAEw==",
        "AAAAAAAAAI1SZXBsYWNlIHRoZSBmYWN0b3J5J3Mgd2FzbSB3aXRoIHRoZSBpbnN0YWxsZWQgd2FzbSBgd2FzbV9oYXNoYCwgYW5kCndpdGggaXQgdGhlIGFjY291bnQgd2FzbSBoYXNoIG5ldyBhY2NvdW50cyBhcmUgZGVwbG95ZWQgZnJvbS4gQWRtaW4Kb25seS4AAAAAAAAHdXBncmFkZQAAAAABAAAAAAAAAAl3YXNtX2hhc2gAAAAAAAPuAAAAIAAAAAA=",
        "AAAABQAAAH5UaGUgZmFjdG9yeSdzIHdhc20gd2FzIHJlcGxhY2VkOyB0aGUgbmV3IHdhc20gcnVucyBmcm9tIHRoZSBuZXh0Cmludm9jYXRpb24sIGFuZCB3aXRoIGl0IHRoZSBhY2NvdW50IHdhc20gaGFzaCB0aGF0IHdhc20gcGlucy4AAAAAAAAAAAAIVXBncmFkZWQAAAABAAAACHVwZ3JhZGVkAAAAAQAAAAAAAAAJd2FzbV9oYXNoAAAAAAAD7gAAACAAAAAAAAAAAg==",
        "AAAAAQAAAN9UaGUgdGVybXMgb2YgdGhlIGZlZS1idWRnZXQgZW50cnkgYGNyZWF0ZV9hbmRfZW5yb2xsYCBvcGVucyBmb3IgdGhlIG5ldwphY2NvdW50OiBgZmVlYCBpcyBib3RoIHRoZSBlbnRyeSdzIGZlZSBhY2NvdW50IGFuZCBpdHMgZXhlY3V0b3IuIFRoZQphY2NvdW50IGlzIHRoZSB0cmVhc3VyeSBhbmQgdGhlIHRva2VuIGlzIHRoZSBuYXRpdmUgYXNzZXQ7IHRoZSBmYWN0b3J5CmZpeGVzIGJvdGguAAAAAAAAAAAKRW5yb2xsbWVudAAAAAAABQAAAAAAAAADY2FwAAAAAAsAAAAAAAAAB2V4cGlyZXMAAAAABAAAAAAAAAADZmVlAAAAABMAAAAAAAAAA2xvdwAAAAALAAAAAAAAAAZ0YXJnZXQAAAAAAAs=",
        "AAAAAAAAAF1hZG1pbi1zZXAncyBkZWZhdWx0LCBwbHVzIGFuIGBBZG1pbkNoYW5nZWRgIGV2ZW50IHNvIHdhdGNoZXJzIHNlZSB3aG8KY2FuIGNoYW5nZSB0aGUgZmFjdG9yeS4AAAAAAAAJc2V0X2FkbWluAAAAAAAAAQAAAAAAAAAJbmV3X2FkbWluAAAAAAAAEwAAAAA=",
        "AAAAAAAAAHtUaGUgZmVlIGJ1ZGdldCBgY3JlYXRlX2FuZF9lbnJvbGxgIGVucm9sbHMgbmV3IGFjY291bnRzIGluLCBvciBgTm9uZWAKaWYgbm9uZSBpcyBwaW5uZWQgKGBjcmVhdGVfYW5kX2Vucm9sbGAgdGhlbiByZWZ1c2VzKS4AAAAACmZlZV9idWRnZXQAAAAAAAAAAAABAAAD6AAAABM=",
        "AAAABAAAAAAAAAAAAAAADEZhY3RvcnlFcnJvcgAAAAIAAABAYGNyZWF0ZV9hbmRfZW5yb2xsYCBuZWVkcyB0aGUgYWRtaW4gdG8gaGF2ZSBwaW5uZWQgYSBmZWUgYnVkZ2V0LgAAAAtOb0ZlZUJ1ZGdldAAAAAABAAAApU5vIHZlcmlmaWVyIGlzIHBpbm5lZC4gVGhlIGNvbnN0cnVjdG9yIHJlcXVpcmVzIG9uZSwgc28gb25seSBhIGZhY3RvcnkKdXBncmFkZWQgZnJvbSBhIHJlbGVhc2UgdGhhdCBhbGxvd2VkIG5vbmUgY2FuIGxhY2sgaXQ7IHRoZSBhZG1pbiBwaW5zCm9uZSB3aXRoIGBwaW5fdmVyaWZpZXJgLgAAAAAAAApOb1ZlcmlmaWVyAAAAAAAC",
        "AAAAAAAAAG1SZXF1aXJlIGBtYW5hZ2VyYCdzIGF1dGhvcml6YXRpb24gb24gZXZlcnkgYGNyZWF0ZV9hY2NvdW50YCBmcm9tIG5vdwpvbiwgb3Igbm9ib2R5J3Mgd2l0aCBgTm9uZWAuIEFkbWluIG9ubHkuAAAAAAAAC3NldF9tYW5hZ2VyAAAAAAEAAAAAAAAAB21hbmFnZXIAAAAD6AAAABMAAAAA",
        "AAAABQAAADVUaGUgYWRtaW4gd2FzIHNldCwgYXQgY29uc3RydWN0aW9uIG9yIGJ5IGBzZXRfYWRtaW5gLgAAAAAAAAAAAAAMQWRtaW5DaGFuZ2VkAAAAAQAAAA1hZG1pbl9jaGFuZ2VkAAAAAAAAAQAAAAAAAAAFYWRtaW4AAAAAAAATAAAAAAAAAAI=",
        "AAAAAAAAAEBQaW4gYHZlcmlmaWVyYCBmb3IgZXZlcnkgYWNjb3VudCBjcmVhdGVkIGFmdGVyd2FyZHMuIEFkbWluIG9ubHkuAAAADHBpbl92ZXJpZmllcgAAAAEAAAAAAAAACHZlcmlmaWVyAAAAEwAAAAA=",
        "AAAAAAAAAIhgdmVyaWZpZXJgIHBpbnMgdGhlIGBXZWJBdXRobmAgdmVyaWZpZXIgZnJvbSB0aGUgZmlyc3QgYWNjb3VudCBvbi4KYG1hbmFnZXJgIG11c3QgYXV0aG9yaXplIGV2ZXJ5IGBjcmVhdGVfYWNjb3VudGAgKGBOb25lYCBsZXRzIGFueW9uZSkuAAAADV9fY29uc3RydWN0b3IAAAAAAAADAAAAAAAAAAVhZG1pbgAAAAAAABMAAAAAAAAACHZlcmlmaWVyAAAAEwAAAAAAAAAHbWFuYWdlcgAAAAPoAAAAEwAAAAA=",
        "AAAAAAAAADdUaGUgYWRkcmVzcyBgY3JlYXRlX2FjY291bnRgIGRlcGxveXMgdG8gZm9yIGBzZXR1cF9wa2AuAAAAAA1nZXRfY19hZGRyZXNzAAAAAAAAAQAAAAAAAAAIc2V0dXBfcGsAAAPuAAAAIAAAAAEAAAAT",
        "AAAABQAAAF1BbiBhY2NvdW50IHdhcyBjcmVhdGVkIGF0IGBhY2NvdW50YCBmb3IgdGhlIHBhc3NrZXkgYGtleWAsIGJvdW5kIGJ5IHRoZQpzZXR1cCBrZXkgYHNldHVwX3BrYC4AAAAAAAAAAAAADkFjY291bnRDcmVhdGVkAAAAAAABAAAAD2FjY291bnRfY3JlYXRlZAAAAAADAAAAAAAAAAdhY2NvdW50AAAAABMAAAABAAAAAAAAAAhzZXR1cF9wawAAA+4AAAAgAAAAAAAAAAAAAAADa2V5AAAAA+4AAABBAAAAAAAAAAI=",
        "AAAABQAAAERXaG8gbXVzdCBhdXRob3JpemUgYGNyZWF0ZV9hY2NvdW50YCBmcm9tIG5vdyBvbjsgYE5vbmVgIGxldHMgYW55b25lLgAAAAAAAAAOTWFuYWdlckNoYW5nZWQAAAAAAAEAAAAPbWFuYWdlcl9jaGFuZ2VkAAAAAAEAAAAAAAAAB21hbmFnZXIAAAAD6AAAABMAAAAAAAAAAg==",
        "AAAABQAAADtBY2NvdW50cyBjcmVhdGVkIGZyb20gbm93IG9uIG5hbWUgdGhpcyBgV2ViQXV0aG5gIHZlcmlmaWVyLgAAAAAAAAAADlZlcmlmaWVyUGlubmVkAAAAAAABAAAAD3ZlcmlmaWVyX3Bpbm5lZAAAAAABAAAAAAAAAAh2ZXJpZmllcgAAABMAAAAAAAAAAg==",
        "AAAAAAAAAlxEZXBsb3kgYSBQZXJjaCBzbWFydCBhY2NvdW50IGF0IGBnZXRfY19hZGRyZXNzKHNldHVwX3BrKWAgd2hvc2UKY29uc3RydWN0b3IgcnVsZSAoImFkbWluIiwgc2NvcGVkIHRvIHRoZSBhY2NvdW50IGl0c2VsZikgaXMgdGhlIHBhc3NrZXkKYGtleWAsIGNoZWNrZWQgYnkgdGhlIGBXZWJBdXRobmAgdmVyaWZpZXIuIEV2ZXJ5dGhpbmcgZWxzZSDigJQgZnVydGhlcgpzaWduZXJzLCBydWxlcywgYW5kIHJlY292ZXJ5IOKAlCBhcnJpdmVzIHRocm91Z2ggdGhlIGFjY291bnQncyBmaXJzdApgYXBwbHlfZG9jYC4KCmBzZXR1cF9zaWdgIGlzIHRoZSBzZXR1cCBrZXkncyBFZDI1NTE5IHNpZ25hdHVyZSBvdmVyCmBzaGEyNTYoIm5pZG8vYmluZC92MSIgfHwgbmV0d29ya19pZCB8fCBmYWN0b3J5X2lkIHx8IGtleSlgLCBzbyBvbmx5CnRoZSBob2xkZXIgb2YgdGhlIHNldHVwIGtleSBjaG9vc2VzIHRoZSBwYXNza2V5IGF0IGl0cyBhZGRyZXNzOyB0aGUKbWFuYWdlciwgaWYgb25lIGlzIHNldCwgZGVjaWRlcyBvbmx5IHdoZXRoZXIgdGhlIGFjY291bnQgaXMgY3JlYXRlZC4KUmVmdXNlZCB3aXRoIGBOb1ZlcmlmaWVyYCB3aGlsZSBubyB2ZXJpZmllciBpcyBwaW5uZWQuAAAADmNyZWF0ZV9hY2NvdW50AAAAAAADAAAAAAAAAAhzZXR1cF9wawAAA+4AAAAgAAAAAAAAAANrZXkAAAAD7gAAAEEAAAAAAAAACXNldHVwX3NpZwAAAAAAA+4AAABAAAAAAQAAA+kAAAATAAAH0AAAAAxGYWN0b3J5RXJyb3I=",
        "AAAAAAAAAKJIYXZlIGBjcmVhdGVfYW5kX2Vucm9sbGAgb3BlbiBlbnRyaWVzIGluIGBmZWVfYnVkZ2V0YCwgYSBkZXBsb3llZApgcGVyY2gtZmVlLWJ1ZGdldGAsIGFuZCBhcHByb3ZlIGl0IGFzIHNwZW5kZXIsIGZvciBldmVyeSBhY2NvdW50CmNyZWF0ZWQgYWZ0ZXJ3YXJkcy4gQWRtaW4gb25seS4AAAAAAA5waW5fZmVlX2J1ZGdldAAAAAAAAQAAAAAAAAAKZmVlX2J1ZGdldAAAAAAAEwAAAAA=",
        "AAAABQAAAEpgY3JlYXRlX2FuZF9lbnJvbGxgIG9wZW5zIGVudHJpZXMgaW4gdGhpcyBmZWUtYnVkZ2V0IGNvbnRyYWN0IGZyb20gbm93IG9uLgAAAAAAAAAAAA9GZWVCdWRnZXRQaW5uZWQAAAAAAQAAABFmZWVfYnVkZ2V0X3Bpbm5lZAAAAAAAAAEAAAAAAAAACmZlZV9idWRnZXQAAAAAABMAAAAAAAAAAg==",
        "AAAAAAAAAGNUaGUgcGlubmVkIGB2ZXJpZmllcmAgYWRkcmVzcyAoYE5vbmVgIG9ubHkgb24gYSBmYWN0b3J5IHVwZ3JhZGVkIGZyb20gYQpyZWxlYXNlIHRoYXQgYWxsb3dlZCBub25lKS4AAAAAD3Bpbm5lZF92ZXJpZmllcgAAAAAAAAAAAQAAA+gAAAAT",
        "AAAAAAAAAGJUaGUgaW5zdGFsbGVkIGBwZXJjaC1hY2NvdW50YCB3YXNtIGhhc2ggYGNyZWF0ZV9hY2NvdW50YCBkZXBsb3lzLApwaW5uZWQgd2hlbiB0aGlzIHdhc20gd2FzIGJ1aWx0LgAAAAAAEWFjY291bnRfd2FzbV9oYXNoAAAAAAAAAAAAAAEAAAPuAAAAIA==",
        "AAAAAAAAA41gY3JlYXRlX2FjY291bnRgLCB0aGVuIHRoZSBuZXcgYWNjb3VudCdzIHdob2xlIHNldHVwIGluIG9uZSBjYWxsOgppdHMgZmlyc3QgZG9jdW1lbnQgYGRvY2AgKG5vbmUgZm9yIGEgcGFzc2tleS1vbmx5IGFjY291bnQpLCBhbiBlbnRyeQpvbiBgZW5yb2xsbWVudGAncyB0ZXJtcyBpbiB0aGUgcGlubmVkIGZlZSBidWRnZXQsIGl0cyBhbGxvd2FuY2UgdG8KdGhhdCBidWRnZXQgZm9yIHRoZSBlbnRyeSdzIGNhcCB1bnRpbCBpdCBleHBpcmVzLCBhbmQgdGhlIGZlZQphY2NvdW50J3MgYWxsb3dhbmNlIHRvIGl0IG9uIGBncmFudGAncyB0ZXJtcy4gQWxsIG9yIG5vdGhpbmcuCgpUaGUgYWNjb3VudCBhdXRob3JpemVzIHRoaXMgY2FsbCwgd2l0aCBldmVyeSBhcmd1bWVudCwgcmlnaHQgYWZ0ZXIKaXQgaXMgZGVwbG95ZWQ7IHRoYXQgY292ZXJzIGBhcHBseV9kb2NgLCBgb3BlbmAgYW5kIGl0cyBgYXBwcm92ZWAsCnNvIGl0cyBwYXNza2V5IHNpZ25zIG9uY2UuIFRoZSBmZWUgYWNjb3VudCBhdXRob3JpemVzIGl0IHRvbywgYXQgdGhlCnJvb3QsIHdoaWNoIGNvdmVycyBpdHMgb3duIGBhcHByb3ZlYDogYXMgdGhlIHRyYW5zYWN0aW9uJ3Mgc291cmNlIGl0Cm5lZWRzIG5vIHNpZ25hdHVyZS4gT25seSB0aGUgZmVlIGFjY291bnQgY2FuIGhhdmUgdGhlIGZhY3RvcnkgYXBwcm92ZQpmcm9tIGl0LCBvbmx5IGZvciB0aGUgYWNjb3VudCBjcmVhdGVkIGhlcmUsIG9uIHRoZSB0ZXJtcyBpdCBzaWduZWQuCgpgc2V0dXBfc2lnYCBpcyB0aGUgc2V0dXAga2V5J3Mgc2lnbmF0dXJlIG92ZXIKYHNoYTI1Nigibmlkby9iaW5kLWVucm9sbC92MSIgfHwgbmV0d29ya19pZCB8fCBmYWN0b3J5X2lkIHx8IGtleSlgLgpSZWZ1c2VkIHdpdGggYE5vRmVlQnVkZ2V0YCB3aGlsZSBubyBmZWUgYnVkZ2V0IGlzIHBpbm5lZC4AAAAAAAARY3JlYXRlX2FuZF9lbnJvbGwAAAAAAAAGAAAAAAAAAAhzZXR1cF9wawAAA+4AAAAgAAAAAAAAAANrZXkAAAAD7gAAAEEAAAAAAAAACXNldHVwX3NpZwAAAAAAA+4AAABAAAAAAAAAAANkb2MAAAAD6AAAAA4AAAAAAAAACmVucm9sbG1lbnQAAAAAB9AAAAAKRW5yb2xsbWVudAAAAAAAAAAAAAVncmFudAAAAAAAB9AAAAAFR3JhbnQAAAAAAAABAAAD6QAAABMAAAfQAAAADEZhY3RvcnlFcnJvcg==",
        "AAAAAAAAAMlXaGljaCBgY3JlYXRlX2FuZF9lbnJvbGxgIHRoaXMgZmFjdG9yeSBoYXM6IDIsIHRoZSBvbmUgdGhhdCBhbHNvCm1ha2VzIHRoZSBmZWUgYWNjb3VudCdzIGBHcmFudGAuIEEgZmFjdG9yeSB3aXRob3V0IHRoaXMgdmlldyBoYXMgdGhlCmZpcnN0LCBhbmQgdGhlIHdhbGxldCB0aGVuIGhhcyB0aGUgZmVlIGFjY291bnQgZ3JhbnQgaXQgc2VwYXJhdGVseS4AAAAAAAAZY3JlYXRlX2FuZF9lbnJvbGxfdmVyc2lvbgAAAAAAAAAAAAABAAAABA==" ]),
      options
    )
  }
  public readonly fromJSON = {
    admin: this.txFromJSON<string>,
        manager: this.txFromJSON<Option<string>>,
        upgrade: this.txFromJSON<null>,
        set_admin: this.txFromJSON<null>,
        fee_budget: this.txFromJSON<Option<string>>,
        set_manager: this.txFromJSON<null>,
        pin_verifier: this.txFromJSON<null>,
        get_c_address: this.txFromJSON<string>,
        create_account: this.txFromJSON<Result<string>>,
        pin_fee_budget: this.txFromJSON<null>,
        pinned_verifier: this.txFromJSON<Option<string>>,
        account_wasm_hash: this.txFromJSON<Buffer>,
        create_and_enroll: this.txFromJSON<Result<string>>,
        create_and_enroll_version: this.txFromJSON<u32>
  }
}