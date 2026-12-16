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
 * A tree's public summary.
 */
export interface TreeInfo {
  /**
 * The most leaves the tree holds, `2^TREE_DEPTH`.
 */
capacity: u64;
  /**
 * The latest root (the empty-tree root before any insertion).
 */
root: Buffer;
  /**
 * Full, and never written again.
 */
sealed: boolean;
  /**
 * Leaves inserted so far.
 */
size: u64;
  tree_id: u32;
}

/**
 * Everything the pool can refuse.
 */
export const PoolError = {
  /**
   * The commitment is not a canonical BN254 field element (`>= r`).
   */
  1: {message:"NonCanonicalCommitment"},
  /**
   * The inserting address is not a contract. Leaves bind a contract id.
   */
  2: {message:"AccountNotContract"},
  /**
   * This account already inserted a leaf under this enrollment id.
   */
  3: {message:"EnrollmentIdTaken"},
  /**
   * No tree with this id has been opened.
   */
  4: {message:"UnknownTree"},
  /**
   * A page request exceeds `MAX_PAGE`.
   */
  5: {message:"PageTooLarge"},
  /**
   * The tree id counter would overflow (2^32 full trees).
   */
  6: {message:"TreeIdOverflow"}
}


/**
 * A leaf's permanent position.
 */
export interface LeafPosition {
  /**
 * The leaf's index in that tree.
 */
index: u64;
  /**
 * The tree the leaf is in.
 */
tree_id: u32;
}


export interface Client {
  /**
   * Construct and simulate a tree transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Tree `tree_id`'s summary. `UnknownTree` if it was never opened.
   */
  tree: ({tree_id}: {tree_id: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<TreeInfo>>>

  /**
   * Construct and simulate a depth transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * `MembershipPoolInterface::depth`: each tree's Merkle depth
   * ([`TREE_DEPTH`]), a build constant.
   */
  depth: (options?: MethodOptions) => Promise<AssembledTransaction<u32>>

  /**
   * Construct and simulate a leaves transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Leaves `start..start + count` of `tree_id`, clamped to its size, for
   * rebuilding witnesses from storage. `count` is at most
   * [`MAX_PAGE`](crate::MAX_PAGE) (`PageTooLarge`).
   */
  leaves: ({tree_id, start, count}: {tree_id: u32, start: u64, count: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Array<Buffer>>>>

  /**
   * Construct and simulate a version transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The pool's interface and semantics version ([`VERSION`]). A new
   * version is a new wasm and a new address.
   */
  version: (options?: MethodOptions) => Promise<AssembledTransaction<u32>>

  /**
   * Construct and simulate a enrollment transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Where `account`'s enrollment `enrollment_id` landed, if it exists.
   */
  enrollment: ({account, enrollment_id}: {account: string, enrollment_id: Buffer}, options?: MethodOptions) => Promise<AssembledTransaction<Option<LeafPosition>>>

  /**
   * Construct and simulate a rcv_insert transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Insert `commitment` (`H(DOM_LEAF, secret)`) for `account` under
   * `enrollment_id` (spec §14.2). Invoker-only: `account.require_auth()`
   * is satisfiable only by the account's own code calling, because the
   * account refuses to sign reserved `rcv_*` names (spec §15). The pool,
   * not the caller, derives the stored leaf from the account and the id,
   * and refuses a second insertion under the same id. Returns nothing:
   * the leaf's position is in the `LeafInserted` event and in
   * [`Self::enrollment`].
   */
  rcv_insert: ({account, enrollment_id, commitment}: {account: string, enrollment_id: Buffer, commitment: Buffer}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a renew_root transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Permissionless keep-alive for one historical root a prover relies on.
   */
  renew_root: ({tree_id, root}: {tree_id: u32, root: Buffer}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a renew_tree transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Permissionless keep-alive: extend `tree_id`'s state and latest root
   * (and the current-tree pointer) to the network's maximum TTL. Changes
   * nothing else.
   */
  renew_tree: ({tree_id}: {tree_id: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a current_tree transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The tree insertions currently go into.
   */
  current_tree: (options?: MethodOptions) => Promise<AssembledTransaction<u32>>

  /**
   * Construct and simulate a renew_leaves transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Permissionless keep-alive for leaves `start..start + count` of
   * `tree_id`, as [`Self::leaves`] pages them.
   */
  renew_leaves: ({tree_id, start, count}: {tree_id: u32, start: u64, count: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a is_known_root transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * `MembershipPoolInterface::is_known_root`: whether `root` is a root
   * tree `tree_id` of this pool has ever had.
   */
  is_known_root: ({tree_id, root}: {tree_id: u32, root: Buffer}, options?: MethodOptions) => Promise<AssembledTransaction<boolean>>

  /**
   * Construct and simulate a renew_enrollment transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Permissionless keep-alive for one enrollment's record and leaf.
   */
  renew_enrollment: ({account, enrollment_id}: {account: string, enrollment_id: Buffer}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

}
export class Client extends ContractClient {
  static async deploy<T = Client>(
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
    return ContractClient.deploy(null, options)
  }
  constructor(public readonly options: ContractClientOptions) {
    super(
      new ContractSpec([ "AAAAAQAAABhBIHRyZWUncyBwdWJsaWMgc3VtbWFyeS4AAAAAAAAACFRyZWVJbmZvAAAABQAAAC9UaGUgbW9zdCBsZWF2ZXMgdGhlIHRyZWUgaG9sZHMsIGAyXlRSRUVfREVQVEhgLgAAAAAIY2FwYWNpdHkAAAAGAAAAO1RoZSBsYXRlc3Qgcm9vdCAodGhlIGVtcHR5LXRyZWUgcm9vdCBiZWZvcmUgYW55IGluc2VydGlvbikuAAAAAARyb290AAAD7gAAACAAAAAeRnVsbCwgYW5kIG5ldmVyIHdyaXR0ZW4gYWdhaW4uAAAAAAAGc2VhbGVkAAAAAAABAAAAF0xlYXZlcyBpbnNlcnRlZCBzbyBmYXIuAAAAAARzaXplAAAABgAAAAAAAAAHdHJlZV9pZAAAAAAE",
        "AAAABAAAAB9FdmVyeXRoaW5nIHRoZSBwb29sIGNhbiByZWZ1c2UuAAAAAAAAAAAJUG9vbEVycm9yAAAAAAAABgAAAD9UaGUgY29tbWl0bWVudCBpcyBub3QgYSBjYW5vbmljYWwgQk4yNTQgZmllbGQgZWxlbWVudCAoYD49IHJgKS4AAAAAFk5vbkNhbm9uaWNhbENvbW1pdG1lbnQAAAAAAAEAAABDVGhlIGluc2VydGluZyBhZGRyZXNzIGlzIG5vdCBhIGNvbnRyYWN0LiBMZWF2ZXMgYmluZCBhIGNvbnRyYWN0IGlkLgAAAAASQWNjb3VudE5vdENvbnRyYWN0AAAAAAACAAAAPlRoaXMgYWNjb3VudCBhbHJlYWR5IGluc2VydGVkIGEgbGVhZiB1bmRlciB0aGlzIGVucm9sbG1lbnQgaWQuAAAAAAARRW5yb2xsbWVudElkVGFrZW4AAAAAAAADAAAAJU5vIHRyZWUgd2l0aCB0aGlzIGlkIGhhcyBiZWVuIG9wZW5lZC4AAAAAAAALVW5rbm93blRyZWUAAAAABAAAACJBIHBhZ2UgcmVxdWVzdCBleGNlZWRzIGBNQVhfUEFHRWAuAAAAAAAMUGFnZVRvb0xhcmdlAAAABQAAADVUaGUgdHJlZSBpZCBjb3VudGVyIHdvdWxkIG92ZXJmbG93ICgyXjMyIGZ1bGwgdHJlZXMpLgAAAAAAAA5UcmVlSWRPdmVyZmxvdwAAAAAABg==",
        "AAAAAQAAABxBIGxlYWYncyBwZXJtYW5lbnQgcG9zaXRpb24uAAAAAAAAAAxMZWFmUG9zaXRpb24AAAACAAAAHlRoZSBsZWFmJ3MgaW5kZXggaW4gdGhhdCB0cmVlLgAAAAAABWluZGV4AAAAAAAABgAAABhUaGUgdHJlZSB0aGUgbGVhZiBpcyBpbi4AAAAHdHJlZV9pZAAAAAAE",
        "AAAABQAAAI1FbWl0dGVkIGZvciBldmVyeSBpbnNlcnRpb24uIFRvZ2V0aGVyIHdpdGggdGhlIGBMZWFmYCBzdG9yYWdlIGVudHJpZXMsCnRoaXMgaXMgd2hhdCBhbiBpbmRleGVyIHJlcGxheXMgdG8gcmVidWlsZCBhIHRyZWUgYW5kIHNlcnZlIHdpdG5lc3Nlcy4AAAAAAAAAAAAADExlYWZJbnNlcnRlZAAAAAEAAAANbGVhZl9pbnNlcnRlZAAAAAAAAAYAAAAAAAAAB2FjY291bnQAAAAAEwAAAAEAAAAAAAAAB3RyZWVfaWQAAAAABAAAAAEAAAAAAAAADWVucm9sbG1lbnRfaWQAAAAAAAPuAAAAIAAAAAAAAAAAAAAABWluZGV4AAAAAAAABgAAAAAAAAAAAAAABGxlYWYAAAPuAAAAIAAAAAAAAAAAAAAABHJvb3QAAAPuAAAAIAAAAAAAAAAC",
        "AAAAAAAAAD9UcmVlIGB0cmVlX2lkYCdzIHN1bW1hcnkuIGBVbmtub3duVHJlZWAgaWYgaXQgd2FzIG5ldmVyIG9wZW5lZC4AAAAABHRyZWUAAAABAAAAAAAAAAd0cmVlX2lkAAAAAAQAAAABAAAD6QAAB9AAAAAIVHJlZUluZm8AAAfQAAAACVBvb2xFcnJvcgAAAA==",
        "AAAAAAAAAF5gTWVtYmVyc2hpcFBvb2xJbnRlcmZhY2U6OmRlcHRoYDogZWFjaCB0cmVlJ3MgTWVya2xlIGRlcHRoCihbYFRSRUVfREVQVEhgXSksIGEgYnVpbGQgY29uc3RhbnQuAAAAAAAFZGVwdGgAAAAAAAAAAAAAAQAAAAQ=",
        "AAAAAAAAAKpMZWF2ZXMgYHN0YXJ0Li5zdGFydCArIGNvdW50YCBvZiBgdHJlZV9pZGAsIGNsYW1wZWQgdG8gaXRzIHNpemUsIGZvcgpyZWJ1aWxkaW5nIHdpdG5lc3NlcyBmcm9tIHN0b3JhZ2UuIGBjb3VudGAgaXMgYXQgbW9zdApbYE1BWF9QQUdFYF0oY3JhdGU6Ok1BWF9QQUdFKSAoYFBhZ2VUb29MYXJnZWApLgAAAAAABmxlYXZlcwAAAAAAAwAAAAAAAAAHdHJlZV9pZAAAAAAEAAAAAAAAAAVzdGFydAAAAAAAAAYAAAAAAAAABWNvdW50AAAAAAAABAAAAAEAAAPpAAAD6gAAA+4AAAAgAAAH0AAAAAlQb29sRXJyb3IAAAA=",
        "AAAAAAAAAGhUaGUgcG9vbCdzIGludGVyZmFjZSBhbmQgc2VtYW50aWNzIHZlcnNpb24gKFtgVkVSU0lPTmBdKS4gQSBuZXcKdmVyc2lvbiBpcyBhIG5ldyB3YXNtIGFuZCBhIG5ldyBhZGRyZXNzLgAAAAd2ZXJzaW9uAAAAAAAAAAABAAAABA==",
        "AAAAAAAAAEJXaGVyZSBgYWNjb3VudGAncyBlbnJvbGxtZW50IGBlbnJvbGxtZW50X2lkYCBsYW5kZWQsIGlmIGl0IGV4aXN0cy4AAAAAAAplbnJvbGxtZW50AAAAAAACAAAAAAAAAAdhY2NvdW50AAAAABMAAAAAAAAADWVucm9sbG1lbnRfaWQAAAAAAAPuAAAAIAAAAAEAAAPoAAAH0AAAAAxMZWFmUG9zaXRpb24=",
        "AAAAAAAAAeZJbnNlcnQgYGNvbW1pdG1lbnRgIChgSChET01fTEVBRiwgc2VjcmV0KWApIGZvciBgYWNjb3VudGAgdW5kZXIKYGVucm9sbG1lbnRfaWRgIChzcGVjIMKnMTQuMikuIEludm9rZXItb25seTogYGFjY291bnQucmVxdWlyZV9hdXRoKClgCmlzIHNhdGlzZmlhYmxlIG9ubHkgYnkgdGhlIGFjY291bnQncyBvd24gY29kZSBjYWxsaW5nLCBiZWNhdXNlIHRoZQphY2NvdW50IHJlZnVzZXMgdG8gc2lnbiByZXNlcnZlZCBgcmN2XypgIG5hbWVzIChzcGVjIMKnMTUpLiBUaGUgcG9vbCwKbm90IHRoZSBjYWxsZXIsIGRlcml2ZXMgdGhlIHN0b3JlZCBsZWFmIGZyb20gdGhlIGFjY291bnQgYW5kIHRoZSBpZCwKYW5kIHJlZnVzZXMgYSBzZWNvbmQgaW5zZXJ0aW9uIHVuZGVyIHRoZSBzYW1lIGlkLiBSZXR1cm5zIG5vdGhpbmc6CnRoZSBsZWFmJ3MgcG9zaXRpb24gaXMgaW4gdGhlIGBMZWFmSW5zZXJ0ZWRgIGV2ZW50IGFuZCBpbgpbYFNlbGY6OmVucm9sbG1lbnRgXS4AAAAAAApyY3ZfaW5zZXJ0AAAAAAADAAAAAAAAAAdhY2NvdW50AAAAABMAAAAAAAAADWVucm9sbG1lbnRfaWQAAAAAAAPuAAAAIAAAAAAAAAAKY29tbWl0bWVudAAAAAAD7gAAACAAAAABAAAD6QAAAAIAAAfQAAAACVBvb2xFcnJvcgAAAA==",
        "AAAAAAAAAEVQZXJtaXNzaW9ubGVzcyBrZWVwLWFsaXZlIGZvciBvbmUgaGlzdG9yaWNhbCByb290IGEgcHJvdmVyIHJlbGllcyBvbi4AAAAAAAAKcmVuZXdfcm9vdAAAAAAAAgAAAAAAAAAHdHJlZV9pZAAAAAAEAAAAAAAAAARyb290AAAD7gAAACAAAAAA",
        "AAAAAAAAAJZQZXJtaXNzaW9ubGVzcyBrZWVwLWFsaXZlOiBleHRlbmQgYHRyZWVfaWRgJ3Mgc3RhdGUgYW5kIGxhdGVzdCByb290CihhbmQgdGhlIGN1cnJlbnQtdHJlZSBwb2ludGVyKSB0byB0aGUgbmV0d29yaydzIG1heGltdW0gVFRMLiBDaGFuZ2VzCm5vdGhpbmcgZWxzZS4AAAAAAApyZW5ld190cmVlAAAAAAABAAAAAAAAAAd0cmVlX2lkAAAAAAQAAAABAAAD6QAAAAIAAAfQAAAACVBvb2xFcnJvcgAAAA==",
        "AAAAAAAAACZUaGUgdHJlZSBpbnNlcnRpb25zIGN1cnJlbnRseSBnbyBpbnRvLgAAAAAADGN1cnJlbnRfdHJlZQAAAAAAAAABAAAABA==",
        "AAAAAAAAAGlQZXJtaXNzaW9ubGVzcyBrZWVwLWFsaXZlIGZvciBsZWF2ZXMgYHN0YXJ0Li5zdGFydCArIGNvdW50YCBvZgpgdHJlZV9pZGAsIGFzIFtgU2VsZjo6bGVhdmVzYF0gcGFnZXMgdGhlbS4AAAAAAAAMcmVuZXdfbGVhdmVzAAAAAwAAAAAAAAAHdHJlZV9pZAAAAAAEAAAAAAAAAAVzdGFydAAAAAAAAAYAAAAAAAAABWNvdW50AAAAAAAABAAAAAEAAAPpAAAAAgAAB9AAAAAJUG9vbEVycm9yAAAA",
        "AAAAAAAAAGxgTWVtYmVyc2hpcFBvb2xJbnRlcmZhY2U6OmlzX2tub3duX3Jvb3RgOiB3aGV0aGVyIGByb290YCBpcyBhIHJvb3QKdHJlZSBgdHJlZV9pZGAgb2YgdGhpcyBwb29sIGhhcyBldmVyIGhhZC4AAAANaXNfa25vd25fcm9vdAAAAAAAAAIAAAAAAAAAB3RyZWVfaWQAAAAABAAAAAAAAAAEcm9vdAAAA+4AAAAgAAAAAQAAAAE=",
        "AAAAAAAAAD9QZXJtaXNzaW9ubGVzcyBrZWVwLWFsaXZlIGZvciBvbmUgZW5yb2xsbWVudCdzIHJlY29yZCBhbmQgbGVhZi4AAAAAEHJlbmV3X2Vucm9sbG1lbnQAAAACAAAAAAAAAAdhY2NvdW50AAAAABMAAAAAAAAADWVucm9sbG1lbnRfaWQAAAAAAAPuAAAAIAAAAAA=" ]),
      options
    )
  }
  public readonly fromJSON = {
    tree: this.txFromJSON<Result<TreeInfo>>,
        depth: this.txFromJSON<u32>,
        leaves: this.txFromJSON<Result<Array<Buffer>>>,
        version: this.txFromJSON<u32>,
        enrollment: this.txFromJSON<Option<LeafPosition>>,
        rcv_insert: this.txFromJSON<Result<void>>,
        renew_root: this.txFromJSON<null>,
        renew_tree: this.txFromJSON<Result<void>>,
        current_tree: this.txFromJSON<u32>,
        renew_leaves: this.txFromJSON<Result<void>>,
        is_known_root: this.txFromJSON<boolean>,
        renew_enrollment: this.txFromJSON<null>
  }
}