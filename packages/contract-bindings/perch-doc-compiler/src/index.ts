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
 * The document caps a compiler enforces, as [`PerchDocCompiler::limits`]
 * returns them. Versioned: a later budget (a complexity-weighted one, say)
 * is a new variant, which a consumer that does not know it refuses rather
 * than misreads.
 */
export type DocLimits = {tag: "V1", values: readonly [FlatDocLimits]};

/**
 * Where a compiled rule applies. `SelfAdmin` and `AnyContract` are
 * account-agnostic: the applying account resolves them against its own
 * address.
 */
export type RuleScope = {tag: "SelfAdmin", values: void} | {tag: "Contract", values: readonly [string]} | {tag: "AnyContract", values: void};


/**
 * A compiled document: its canonical identity and the rules it becomes.
 */
export interface CompiledDoc {
  /**
 * The canonical bytes `doc_hash` is the hash of. The account stores
 * them so anyone, including the recovery controller, can read back the
 * full applied document.
 */
canonical: Buffer;
  /**
 * `sha256(canonical bytes)` — the hash the reviewer approved. Formatting
 * of the submitted JSON is irrelevant: a pretty-printed file and its
 * minified twin compile to the same hash.
 */
doc_hash: Buffer;
  /**
 * The fingerprint (`perch_recovery_interface::credential::Credential::
 * fingerprint`) of every declared signer's credential, with external
 * keys canonicalized by their verifier. What revocation compares
 * (spec §8).
 */
fingerprints: Array<Buffer>;
  /**
 * The document as rule-core's lowering reads it (`rule_eval::Doc`, in
 * host types): one entry. A `Vec` for the same reason as `recovery`.
 * The applying account lowers it with `rule_eval::lower` and stores the
 * result as its installed rules; `model.rules[i]` is `rules[i]`'s
 * document rule.
 */
model: Array<CompiledModel>;
  /**
 * Whether the document is in normal form as far as its text shows
 * (`perch_ir::normal_form`): then the rules an account stores for it,
 * with its signer ids and [`Self::verifier_names`], give back its
 * canonical text. An account refuses a scoped document that is not.
 */
normal_form: boolean;
  /**
 * The compiled `recovery` member: zero or one entries (a `Vec` because
 * `#[contracttype]` has no conversion for an `Option` of a custom struct;
 * `Option<u32>` on [`CompiledRule::valid_until`] works because `u32` is
 * a host type). Present ⇒ the document enrolls account recovery, and the
 * applier syncs this configuration to the controller instance it names
 * (`docs/recovery/`).
 */
recovery: Array<CompiledRecoveryConfig>;
  /**
 * One compiled rule per document rule, in the submitted order.
 */
rules: Array<CompiledRule>;
  /**
 * Every verifier the document names by contract id alone, once each, in
 * declaration order: what a wallet warns about ("it can approve anything
 * this rule allows"). Always empty for an admin document, which may name
 * none.
 */
unverified: Array<string>;
  /**
 * One entry per declared signer, in declaration order: the
 * `verifier-name` its verifier was resolved from, or empty for a
 * delegated signer and a verifier named by contract id alone.
 */
verifier_names: Array<string>;
}


/**
 * One rule, compiled to the shapes OZ's `add_context_rule` takes: its
 * name, resolved scope, its principals' OZ `Signer`s in the order the
 * document names them, and its last ledger. OZ's context rule is the
 * registry of the rule's id and signers; what the rule allows is its
 * document rule in [`CompiledDoc::model`], at the same index, as rule-eval
 * lowers it.
 */
export interface CompiledRule {
  auth_root: Option<Array<StoredAuthRoot>>;
  /**
 * The rule's name in the document. The account matches installed rules
 * by name and scope.
 */
name: string;
  scope: RuleScope;
  /**
 * The rule's signers, with external keys as declared (already
 * verifier-canonical).
 */
signers: Array<Signer>;
  /**
 * The last ledger the rule authorizes, if bounded: OZ's inclusive
 * `valid_until`, one below the document's `not-after-ledger`.
 */
valid_until: Option<u32>;
}


/**
 * What `derive_target` returns: the recovery target the controller binds
 * into an attempt's statement (spec §7.1).
 */
export interface DerivedTarget {
  /**
 * The target's canonical bytes: exactly what the completing `apply_doc`
 * must submit.
 */
canonical: Buffer;
  /**
 * The target's recovery `config_hash` (the current one, or the current
 * one with the declared ZK rotation).
 */
config_hash: Buffer;
  /**
 * `sha256` of `canonical`: the target's `doc_hash`.
 */
doc_hash: Buffer;
  /**
 * Fingerprints of every credential in the target (spec §7.3 rule 7).
 */
fingerprints: Array<Buffer>;
  /**
 * The credentials occupying the replaced signer slots in the source:
 * the applied document's for lost-key, the baseline's for compromise.
 * External keys are canonicalized by their verifier, so a credential's
 * `fingerprint` is the one revocation compares. The controller records
 * them at T1 and the completion revokes them (spec §8).
 */
replaced: Array<Credential>;
}


/**
 * Flat per-document caps: [`MAX_DOC_SIGNERS`], [`MAX_DOC_RULES`],
 * [`MAX_DOC_CANONICAL_BYTES`], [`MAX_RULE_NAME_BYTES`] for an account
 * document, and the `MAX_GRANT_*` ones with the same name cap for a grant
 * document.
 */
export interface FlatDocLimits {
  max_canonical_bytes: u32;
  max_rule_name_bytes: u32;
  max_rules: u32;
  max_signers: u32;
}

/**
 * Everything `compile_doc` can refuse. (`#[scerr]` assigns sequential codes
 * from 1, in variant order.)
 */
export const DocCompilerError = {
  /**
   * The submitted document bytes are not UTF-8.
   */
  1: {message:"DocNotUtf8"},
  /**
   * The document failed fail-closed parsing (unknown field, bad shape, unsupported version, duplicate key, …).
   */
  2: {message:"DocParse"},
  /**
   * The document failed semantic validation (dangling signer ref, malformed address or key, ambiguous empty list, …) or names its verifiers as the compiler does not take.
   */
  3: {message:"DocInvalid"},
  /**
   * The document names no network, or a network that is not this chain.
   */
  4: {message:"WrongNetwork"},
  /**
   * The document cannot be lowered to rules: a rule with self-authenticating principals, or too many constraints.
   */
  5: {message:"DocCompile"},
  /**
   * The document exceeds a cap on signers, rules, bytes, or name length.
   */
  6: {message:"DocTooLarge"},
  /**
   * A signer's external `key` is not its verifier-canonical form.
   */
  7: {message:"KeyNotCanonicalizable"},
  /**
   * `derive_target`: the current document enrolls no recovery.
   */
  8: {message:"NotEnrolled"},
  /**
   * `derive_target`: the replacement set breaks spec §7.3 rules 1-3, or the action is not a recovery attempt.
   */
  9: {message:"ReplacementRefused"},
  /**
   * `derive_target`: the ZK enrollment is missing, unexpected, or reuses the enrolled id.
   */
  10: {message:"ZkEnrollmentMismatch"},
  /**
   * `derive_target`: the target has no constraint-free admin rule with a signer (the anti-brick check).
   */
  11: {message:"AdminLockout"}
}


/**
 * The canonical form and fragment hashes a compiler produces, as
 * [`PerchDocCompiler::capabilities`] returns them.
 */
export interface CompilerCapabilities {
  /**
 * The CANON version `doc_hash` is `sha256` of (`CANONICAL.md`).
 */
canon_version: u32;
  /**
 * The domain tag of a recovery member's `config_hash` (spec §3.2).
 */
config_hash_tag: string;
  /**
 * The domain tag of a rule's `rule_hash` (spec §3.2).
 */
rule_hash_tag: string;
}

/**
 * Represents different types of signers in the smart account system.
 */
export type Signer = {tag: "Delegated", values: readonly [string]} | {tag: "External", values: readonly [string, Buffer]};

/**
 * A signer credential, shaped like OZ `stellar_accounts::smart_account::Signer`.
 */
export type Credential = {tag: "Delegated", values: readonly [string]} | {tag: "External", values: readonly [string, Buffer]};


/**
 * One designated signer slot and the credential that replaces whatever
 * that slot holds in the source document.
 */
export interface Replacement {
  /**
 * The credential the target document gives that signer id.
 */
credential: Credential;
  /**
 * A document signer id listed in the enrolled `recovery.replaceable`.
 */
signer_id: string;
}


/**
 * A ZK enrollment a recovery completion installs.
 * 
 * The commitment is bound here, not only the id: completion runs under the
 * zero-signer recovery rule, so nothing signs its arguments, and a
 * commitment supplied only at completion could be swapped by whoever
 * submits the completing transaction first — handing them the account's
 * next ZK factor.
 */
export interface ZkEnrollment {
  /**
 * The new leaf's inner commitment, `Poseidon2(DOM_LEAF, secret)`.
 * Derivation writes `id` and `commitment` into the target document's
 * recovery section, so the target hash binds them, and the completing
 * `apply_doc` inserts the leaf from the compiled target, never from a
 * call argument.
 */
commitment: Buffer;
  /**
 * The new enrollment id. Must never have been enrolled for this
 * account before.
 */
id: Buffer;
}


/**
 * Everything a `LostKey`/`Compromise` attempt changes about the source
 * document. See `docs/recovery/spec.md` §7.
 */
export interface ReplacementSet {
  /**
 * Signer replacements in strictly ascending `signer_id` byte order
 * (sorted, no duplicates) — the one canonical order.
 */
signers: Array<Replacement>;
  /**
 * The fresh ZK enrollment the completion installs, required exactly
 * when the enrolled mode has a ZK factor (a ZK-evidenced completion
 * consumes the enrolled credential, so it must install a fresh one).
 * Empty or one entry — a `Vec` because `#[contracttype]` cannot derive
 * `Option<CustomStruct>`.
 */
zk_enrollment: Array<ZkEnrollment>;
}

/**
 * Who may change the recovery configuration, and whether an authorized
 * attempt freezes ordinary activity (spec §2, §9).
 */
export type RecoveryProfile = {tag: "Loss", values: void} | {tag: "Protected", values: void};


/**
 * The ZK factor (spec §3.1, §3.4).
 */
export interface CompiledZkFactor {
  /**
 * The constructorless ZK adapter the controller calls.
 */
adapter: string;
  /**
 * `sha256` of the adapter's verification key; must equal the adapter's
 * `circuit_id()`.
 */
circuit_id: Buffer;
  /**
 * The current credential's inner commitment, `Poseidon2(DOM_LEAF,
 * secret)`, from which the account inserts the leaf.
 */
commitment: Buffer;
  /**
 * The current credential's id, bound into its leaf and nullifier.
 */
enrollment_id: Buffer;
  /**
 * The membership pool roots are accepted from.
 */
pool: string;
}


/**
 * The guardian factor.
 */
export interface CompiledGuardianSet {
  /**
 * Guardian addresses (`G...` or `C...`), never the account itself.
 */
guardians: Array<string>;
  /**
 * `1 <= quorum <= guardians.len()`.
 */
quorum: u32;
}

/**
 * Which factors a statement needs.
 */
export type CompiledRecoveryMode = {tag: "GuardianOnly", values: readonly [CompiledGuardianSet]} | {tag: "ZkOnly", values: readonly [CompiledZkFactor]} | {tag: "Combined", values: readonly [CompiledGuardianSet, CompiledZkFactor]};


/**
 * A compiled `recovery` member.
 */
export interface CompiledRecoveryConfig {
  /**
 * The enrolled baseline's canonical document hash, if compromise
 * recovery is enrolled.
 */
baseline: Option<Buffer>;
  /**
 * [`config_hash`] of the canonical JSON of the recovery member, computed
 * by the doc compiler (spec §3.2). Configuration
 * identity: two compiled configurations with the same `config_hash` are
 * the same configuration.
 */
config_hash: Buffer;
  /**
 * The adopted controller instance.
 */
controller: string;
  /**
 * Ledgers from an attempt's authorization until it can complete.
 */
delay_ledgers: u32;
  /**
 * The evidence window of a collecting attempt and the completion
 * window of an authorized one, in ledgers.
 */
expiry_ledgers: u32;
  /**
 * Lifetime cap on evidence-based cancellations of authorized attempts.
 */
max_cancels: u32;
  /**
 * The factors evidence must satisfy.
 */
mode: CompiledRecoveryMode;
  /**
 * Who may change the configuration, and whether an authorized attempt
 * freezes the account.
 */
profile: RecoveryProfile;
  /**
 * Signer ids (not credential fingerprints) a recovery may replace, so
 * rotating a key does not change the configuration (#92).
 */
replaceable: Array<string>;
}

/**
 * The action domain a statement authorizes. Evidence for one action never
 * satisfies another: the action code is the encoding's 26th byte and selects
 * the subject layout, so two statements that differ only in action have
 * different digests (and different encoded lengths for most pairs).
 * 
 * The numeric codes are part of the wire format.
 */
export enum RecoveryAction {
  LostKey = 1,
  Compromise = 2,
  Cancel = 3,
  Reconfigure = 4,
  Upgrade = 5,
}


/**
 * `rule_eval::ZkFactor`.
 */
export interface ModelZk {
  adapter: string;
  pool: string;
}


/**
 * `rule_eval::ArgConstraint`.
 */
export interface ModelArg {
  index: u32;
  pred: ModelPred;
}


/**
 * `rule_eval::DocCap`.
 */
export interface ModelCap {
  limit: i128;
  period_ledgers: u32;
}

/**
 * `rule_eval::Pred`.
 */
export type ModelPred = {tag: "IsSelf", values: void} | {tag: "AddressEq", values: readonly [string]} | {tag: "StringIn", values: readonly [Array<string>]} | {tag: "StringPrefix", values: readonly [string]} | {tag: "U32Eq", values: readonly [u32]};


/**
 * `rule_eval::DocRule`.
 */
export interface ModelRule {
  args: Option<Array<ModelArg>>;
  /**
 * Exact authorization-entry root (contract, function), or unrestricted.
 */
auth_root: Option<Array<StoredAuthRoot>>;
  /**
 * Zero or one entries: `#[contracttype]` has no `Option` of a
 * `#[contracttype]` struct.
 */
cap: Array<ModelCap>;
  functions: Option<Array<string>>;
  not_after_ledger: Option<u32>;
  principals: ModelPrincipals;
  scope: ModelScope;
}

/**
 * `rule_eval::Scope`.
 */
export type ModelScope = {tag: "Contract", values: readonly [string]} | {tag: "SelfAdmin", values: void} | {tag: "AnyContract", values: void};


/**
 * `rule_eval::SignerDecl`.
 */
export interface ModelSigner {
  id: string;
  signer: Signer;
}


/**
 * `rule_eval::Doc`.
 */
export interface CompiledModel {
  /**
 * Zero or one entries.
 */
recovery: Array<ModelRecovery>;
  rules: Array<ModelRule>;
  signers: Array<ModelSigner>;
}


/**
 * `rule_eval::Recovery`.
 */
export interface ModelRecovery {
  controller: string;
  /**
 * Zero or one entries.
 */
zk: Array<ModelZk>;
}

/**
 * `rule_eval::Principals`: signer ids.
 */
export type ModelPrincipals = {tag: "All", values: readonly [Array<string>]} | {tag: "Threshold", values: readonly [Array<string>, u32]};


/**
 * Exact authorization-entry root in host form.
 */
export interface StoredAuthRoot {
  contract: string;
  function: string;
}

export interface Client {
  /**
   * Construct and simulate a limits transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The caps every `compile_doc` and `derive_target` enforces on an
   * account document: one with an admin rule (self-admin or any-contract)
   * or a recovery member,
   * which is every document `apply_doc` applies and every recovery
   * target.
   */
  limits: (options?: MethodOptions) => Promise<AssembledTransaction<DocLimits>>

  /**
   * Construct and simulate a compile_doc transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * JSON bytes in → compiled rules + canonical `doc_hash` out. Pure:
   * no auth, no storage. The document must name THIS network (its
   * `network` string must hash to the chain's network id), so a testnet
   * document can never compile on mainnet or vice versa. It must also fit
   * its caps ([`Self::limits`] for an account document,
   * [`Self::grant_limits`] for a grant document), and every external signer key
   * must already be its verifier-canonical form: the compiler calls each
   * named verifier's `batch_canonicalize_key` to check.
   */
  compile_doc: ({doc_json}: {doc_json: Buffer}, options?: MethodOptions) => Promise<AssembledTransaction<Result<CompiledDoc>>>

  /**
   * Construct and simulate a capabilities transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The CANON version and the fragment hash domain tags this compiler
   * produces.
   */
  capabilities: (options?: MethodOptions) => Promise<AssembledTransaction<CompilerCapabilities>>

  /**
   * Construct and simulate a grant_limits transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The caps `compile_doc` enforces on a grant document: one with no
   * admin rule (self-admin or any-contract) and no recovery member, which is every document
   * `apply_grant` applies.
   */
  grant_limits: (options?: MethodOptions) => Promise<AssembledTransaction<DocLimits>>

  /**
   * Construct and simulate a derive_target transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Derive a recovery target (`docs/recovery/spec.md` §7): `source_json`
   * is the account's applied document (lost-key) or the published
   * baseline (compromise); `current_json` is the applied document, whose
   * recovery member the target keeps. The target is the source with
   * exactly the declared replacements and ZK rotation, then validated,
   * network-bound, capped, compiled, and anti-brick-checked like any
   * applied document. Pure: no auth, no storage. The controller calls it
   * when an attempt begins, and completers simulate it to obtain the
   * canonical bytes.
   */
  derive_target: ({source_json, current_json, action, replacements}: {source_json: Buffer, current_json: Buffer, action: RecoveryAction, replacements: ReplacementSet}, options?: MethodOptions) => Promise<AssembledTransaction<Result<DerivedTarget>>>

  /**
   * Construct and simulate a verifier_registry transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The `perch/verifiers` registry a `verifier-name` resolves in, on this
   * network.
   */
  verifier_registry: (options?: MethodOptions) => Promise<AssembledTransaction<string>>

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
      new ContractSpec([ "AAAAAgAAAOZUaGUgZG9jdW1lbnQgY2FwcyBhIGNvbXBpbGVyIGVuZm9yY2VzLCBhcyBbYFBlcmNoRG9jQ29tcGlsZXI6OmxpbWl0c2BdCnJldHVybnMgdGhlbS4gVmVyc2lvbmVkOiBhIGxhdGVyIGJ1ZGdldCAoYSBjb21wbGV4aXR5LXdlaWdodGVkIG9uZSwgc2F5KQppcyBhIG5ldyB2YXJpYW50LCB3aGljaCBhIGNvbnN1bWVyIHRoYXQgZG9lcyBub3Qga25vdyBpdCByZWZ1c2VzIHJhdGhlcgp0aGFuIG1pc3JlYWRzLgAAAAAAAAAAAAlEb2NMaW1pdHMAAAAAAAABAAAAAQAAAAAAAAACVjEAAAAAAAEAAAfQAAAADUZsYXREb2NMaW1pdHMAAAA=",
        "AAAAAgAAAI5XaGVyZSBhIGNvbXBpbGVkIHJ1bGUgYXBwbGllcy4gYFNlbGZBZG1pbmAgYW5kIGBBbnlDb250cmFjdGAgYXJlCmFjY291bnQtYWdub3N0aWM6IHRoZSBhcHBseWluZyBhY2NvdW50IHJlc29sdmVzIHRoZW0gYWdhaW5zdCBpdHMgb3duCmFkZHJlc3MuAAAAAAAAAAAACVJ1bGVTY29wZQAAAAAAAAMAAAAAAAAAPENhbGxzIHRvIHRoZSBhcHBseWluZyBhY2NvdW50IGl0c2VsZiAoYENhbGxDb250cmFjdChzZWxmKWApLgAAAAlTZWxmQWRtaW4AAAAAAAABAAAAF0NhbGxzIHRvIHRoaXMgY29udHJhY3QuAAAAAAhDb250cmFjdAAAAAEAAAATAAAAAAAAAJlDYWxscyB0byBldmVyeSBjb250cmFjdCBleGNlcHQgdGhlIGRvY3VtZW50J3MgcmVjb3ZlcnkgY29udHJhY3RzLAp0aGUgYWNjb3VudCBpdHNlbGYgaW5jbHVkZWQgKE9aJ3MgYERlZmF1bHRgKTogdGhlIGFueS1jb250cmFjdCBzaGFwZQpvZiB0aGUgYWRtaW4gcnVsZS4AAAAAAAALQW55Q29udHJhY3QA",
        "AAAAAQAAAEVBIGNvbXBpbGVkIGRvY3VtZW50OiBpdHMgY2Fub25pY2FsIGlkZW50aXR5IGFuZCB0aGUgcnVsZXMgaXQgYmVjb21lcy4AAAAAAAAAAAAAC0NvbXBpbGVkRG9jAAAAAAkAAACdVGhlIGNhbm9uaWNhbCBieXRlcyBgZG9jX2hhc2hgIGlzIHRoZSBoYXNoIG9mLiBUaGUgYWNjb3VudCBzdG9yZXMKdGhlbSBzbyBhbnlvbmUsIGluY2x1ZGluZyB0aGUgcmVjb3ZlcnkgY29udHJvbGxlciwgY2FuIHJlYWQgYmFjayB0aGUKZnVsbCBhcHBsaWVkIGRvY3VtZW50LgAAAAAAAAljYW5vbmljYWwAAAAAAAAOAAAAs2BzaGEyNTYoY2Fub25pY2FsIGJ5dGVzKWAg4oCUIHRoZSBoYXNoIHRoZSByZXZpZXdlciBhcHByb3ZlZC4gRm9ybWF0dGluZwpvZiB0aGUgc3VibWl0dGVkIEpTT04gaXMgaXJyZWxldmFudDogYSBwcmV0dHktcHJpbnRlZCBmaWxlIGFuZCBpdHMKbWluaWZpZWQgdHdpbiBjb21waWxlIHRvIHRoZSBzYW1lIGhhc2guAAAAAAhkb2NfaGFzaAAAA+4AAAAgAAAA0lRoZSBmaW5nZXJwcmludCAoYHBlcmNoX3JlY292ZXJ5X2ludGVyZmFjZTo6Y3JlZGVudGlhbDo6Q3JlZGVudGlhbDo6CmZpbmdlcnByaW50YCkgb2YgZXZlcnkgZGVjbGFyZWQgc2lnbmVyJ3MgY3JlZGVudGlhbCwgd2l0aCBleHRlcm5hbAprZXlzIGNhbm9uaWNhbGl6ZWQgYnkgdGhlaXIgdmVyaWZpZXIuIFdoYXQgcmV2b2NhdGlvbiBjb21wYXJlcwooc3BlYyDCpzgpLgAAAAAADGZpbmdlcnByaW50cwAAA+oAAAPuAAAAIAAAARtUaGUgZG9jdW1lbnQgYXMgcnVsZS1jb3JlJ3MgbG93ZXJpbmcgcmVhZHMgaXQgKGBydWxlX2V2YWw6OkRvY2AsIGluCmhvc3QgdHlwZXMpOiBvbmUgZW50cnkuIEEgYFZlY2AgZm9yIHRoZSBzYW1lIHJlYXNvbiBhcyBgcmVjb3ZlcnlgLgpUaGUgYXBwbHlpbmcgYWNjb3VudCBsb3dlcnMgaXQgd2l0aCBgcnVsZV9ldmFsOjpsb3dlcmAgYW5kIHN0b3JlcyB0aGUKcmVzdWx0IGFzIGl0cyBpbnN0YWxsZWQgcnVsZXM7IGBtb2RlbC5ydWxlc1tpXWAgaXMgYHJ1bGVzW2ldYCdzCmRvY3VtZW50IHJ1bGUuAAAAAAVtb2RlbAAAAAAAA+oAAAfQAAAADUNvbXBpbGVkTW9kZWwAAAAAAAEFV2hldGhlciB0aGUgZG9jdW1lbnQgaXMgaW4gbm9ybWFsIGZvcm0gYXMgZmFyIGFzIGl0cyB0ZXh0IHNob3dzCihgcGVyY2hfaXI6Om5vcm1hbF9mb3JtYCk6IHRoZW4gdGhlIHJ1bGVzIGFuIGFjY291bnQgc3RvcmVzIGZvciBpdCwKd2l0aCBpdHMgc2lnbmVyIGlkcyBhbmQgW2BTZWxmOjp2ZXJpZmllcl9uYW1lc2BdLCBnaXZlIGJhY2sgaXRzCmNhbm9uaWNhbCB0ZXh0LiBBbiBhY2NvdW50IHJlZnVzZXMgYSBzY29wZWQgZG9jdW1lbnQgdGhhdCBpcyBub3QuAAAAAAAAC25vcm1hbF9mb3JtAAAAAAEAAAF0VGhlIGNvbXBpbGVkIGByZWNvdmVyeWAgbWVtYmVyOiB6ZXJvIG9yIG9uZSBlbnRyaWVzIChhIGBWZWNgIGJlY2F1c2UKYCNbY29udHJhY3R0eXBlXWAgaGFzIG5vIGNvbnZlcnNpb24gZm9yIGFuIGBPcHRpb25gIG9mIGEgY3VzdG9tIHN0cnVjdDsKYE9wdGlvbjx1MzI+YCBvbiBbYENvbXBpbGVkUnVsZTo6dmFsaWRfdW50aWxgXSB3b3JrcyBiZWNhdXNlIGB1MzJgIGlzCmEgaG9zdCB0eXBlKS4gUHJlc2VudCDih5IgdGhlIGRvY3VtZW50IGVucm9sbHMgYWNjb3VudCByZWNvdmVyeSwgYW5kIHRoZQphcHBsaWVyIHN5bmNzIHRoaXMgY29uZmlndXJhdGlvbiB0byB0aGUgY29udHJvbGxlciBpbnN0YW5jZSBpdCBuYW1lcwooYGRvY3MvcmVjb3ZlcnkvYCkuAAAACHJlY292ZXJ5AAAD6gAAB9AAAAAWQ29tcGlsZWRSZWNvdmVyeUNvbmZpZwAAAAAAPE9uZSBjb21waWxlZCBydWxlIHBlciBkb2N1bWVudCBydWxlLCBpbiB0aGUgc3VibWl0dGVkIG9yZGVyLgAAAAVydWxlcwAAAAAAA+oAAAfQAAAADENvbXBpbGVkUnVsZQAAANlFdmVyeSB2ZXJpZmllciB0aGUgZG9jdW1lbnQgbmFtZXMgYnkgY29udHJhY3QgaWQgYWxvbmUsIG9uY2UgZWFjaCwgaW4KZGVjbGFyYXRpb24gb3JkZXI6IHdoYXQgYSB3YWxsZXQgd2FybnMgYWJvdXQgKCJpdCBjYW4gYXBwcm92ZSBhbnl0aGluZwp0aGlzIHJ1bGUgYWxsb3dzIikuIEFsd2F5cyBlbXB0eSBmb3IgYW4gYWRtaW4gZG9jdW1lbnQsIHdoaWNoIG1heSBuYW1lCm5vbmUuAAAAAAAACnVudmVyaWZpZWQAAAAAA+oAAAATAAAAs09uZSBlbnRyeSBwZXIgZGVjbGFyZWQgc2lnbmVyLCBpbiBkZWNsYXJhdGlvbiBvcmRlcjogdGhlCmB2ZXJpZmllci1uYW1lYCBpdHMgdmVyaWZpZXIgd2FzIHJlc29sdmVkIGZyb20sIG9yIGVtcHR5IGZvciBhCmRlbGVnYXRlZCBzaWduZXIgYW5kIGEgdmVyaWZpZXIgbmFtZWQgYnkgY29udHJhY3QgaWQgYWxvbmUuAAAAAA52ZXJpZmllcl9uYW1lcwAAAAAD6gAAABA=",
        "AAAAAQAAAWFPbmUgcnVsZSwgY29tcGlsZWQgdG8gdGhlIHNoYXBlcyBPWidzIGBhZGRfY29udGV4dF9ydWxlYCB0YWtlczogaXRzCm5hbWUsIHJlc29sdmVkIHNjb3BlLCBpdHMgcHJpbmNpcGFscycgT1ogYFNpZ25lcmBzIGluIHRoZSBvcmRlciB0aGUKZG9jdW1lbnQgbmFtZXMgdGhlbSwgYW5kIGl0cyBsYXN0IGxlZGdlci4gT1oncyBjb250ZXh0IHJ1bGUgaXMgdGhlCnJlZ2lzdHJ5IG9mIHRoZSBydWxlJ3MgaWQgYW5kIHNpZ25lcnM7IHdoYXQgdGhlIHJ1bGUgYWxsb3dzIGlzIGl0cwpkb2N1bWVudCBydWxlIGluIFtgQ29tcGlsZWREb2M6Om1vZGVsYF0sIGF0IHRoZSBzYW1lIGluZGV4LCBhcyBydWxlLWV2YWwKbG93ZXJzIGl0LgAAAAAAAAAAAAAMQ29tcGlsZWRSdWxlAAAABQAAAAAAAAAJYXV0aF9yb290AAAAAAAD6AAAA+oAAAfQAAAADlN0b3JlZEF1dGhSb290AAAAAABXVGhlIHJ1bGUncyBuYW1lIGluIHRoZSBkb2N1bWVudC4gVGhlIGFjY291bnQgbWF0Y2hlcyBpbnN0YWxsZWQgcnVsZXMKYnkgbmFtZSBhbmQgc2NvcGUuAAAAAARuYW1lAAAAEAAAAAAAAAAFc2NvcGUAAAAAAAfQAAAACVJ1bGVTY29wZQAAAAAAAFBUaGUgcnVsZSdzIHNpZ25lcnMsIHdpdGggZXh0ZXJuYWwga2V5cyBhcyBkZWNsYXJlZCAoYWxyZWFkeQp2ZXJpZmllci1jYW5vbmljYWwpLgAAAAdzaWduZXJzAAAAA+oAAAfQAAAABlNpZ25lcgAAAAAAe1RoZSBsYXN0IGxlZGdlciB0aGUgcnVsZSBhdXRob3JpemVzLCBpZiBib3VuZGVkOiBPWidzIGluY2x1c2l2ZQpgdmFsaWRfdW50aWxgLCBvbmUgYmVsb3cgdGhlIGRvY3VtZW50J3MgYG5vdC1hZnRlci1sZWRnZXJgLgAAAAALdmFsaWRfdW50aWwAAAAD6AAAAAQ=",
        "AAAAAQAAAHBXaGF0IGBkZXJpdmVfdGFyZ2V0YCByZXR1cm5zOiB0aGUgcmVjb3ZlcnkgdGFyZ2V0IHRoZSBjb250cm9sbGVyIGJpbmRzCmludG8gYW4gYXR0ZW1wdCdzIHN0YXRlbWVudCAoc3BlYyDCpzcuMSkuAAAAAAAAAA1EZXJpdmVkVGFyZ2V0AAAAAAAABQAAAFJUaGUgdGFyZ2V0J3MgY2Fub25pY2FsIGJ5dGVzOiBleGFjdGx5IHdoYXQgdGhlIGNvbXBsZXRpbmcgYGFwcGx5X2RvY2AKbXVzdCBzdWJtaXQuAAAAAAAJY2Fub25pY2FsAAAAAAAADgAAAGhUaGUgdGFyZ2V0J3MgcmVjb3ZlcnkgYGNvbmZpZ19oYXNoYCAodGhlIGN1cnJlbnQgb25lLCBvciB0aGUgY3VycmVudApvbmUgd2l0aCB0aGUgZGVjbGFyZWQgWksgcm90YXRpb24pLgAAAAtjb25maWdfaGFzaAAAAAPuAAAAIAAAADFgc2hhMjU2YCBvZiBgY2Fub25pY2FsYDogdGhlIHRhcmdldCdzIGBkb2NfaGFzaGAuAAAAAAAACGRvY19oYXNoAAAD7gAAACAAAABDRmluZ2VycHJpbnRzIG9mIGV2ZXJ5IGNyZWRlbnRpYWwgaW4gdGhlIHRhcmdldCAoc3BlYyDCpzcuMyBydWxlIDcpLgAAAAAMZmluZ2VycHJpbnRzAAAD6gAAA+4AAAAgAAABR1RoZSBjcmVkZW50aWFscyBvY2N1cHlpbmcgdGhlIHJlcGxhY2VkIHNpZ25lciBzbG90cyBpbiB0aGUgc291cmNlOgp0aGUgYXBwbGllZCBkb2N1bWVudCdzIGZvciBsb3N0LWtleSwgdGhlIGJhc2VsaW5lJ3MgZm9yIGNvbXByb21pc2UuCkV4dGVybmFsIGtleXMgYXJlIGNhbm9uaWNhbGl6ZWQgYnkgdGhlaXIgdmVyaWZpZXIsIHNvIGEgY3JlZGVudGlhbCdzCmBmaW5nZXJwcmludGAgaXMgdGhlIG9uZSByZXZvY2F0aW9uIGNvbXBhcmVzLiBUaGUgY29udHJvbGxlciByZWNvcmRzCnRoZW0gYXQgVDEgYW5kIHRoZSBjb21wbGV0aW9uIHJldm9rZXMgdGhlbSAoc3BlYyDCpzgpLgAAAAAIcmVwbGFjZWQAAAPqAAAH0AAAAApDcmVkZW50aWFsAAA=",
        "AAAAAQAAANVGbGF0IHBlci1kb2N1bWVudCBjYXBzOiBbYE1BWF9ET0NfU0lHTkVSU2BdLCBbYE1BWF9ET0NfUlVMRVNgXSwKW2BNQVhfRE9DX0NBTk9OSUNBTF9CWVRFU2BdLCBbYE1BWF9SVUxFX05BTUVfQllURVNgXSBmb3IgYW4gYWNjb3VudApkb2N1bWVudCwgYW5kIHRoZSBgTUFYX0dSQU5UXypgIG9uZXMgd2l0aCB0aGUgc2FtZSBuYW1lIGNhcCBmb3IgYSBncmFudApkb2N1bWVudC4AAAAAAAAAAAAADUZsYXREb2NMaW1pdHMAAAAAAAAEAAAAAAAAABNtYXhfY2Fub25pY2FsX2J5dGVzAAAAAAQAAAAAAAAAE21heF9ydWxlX25hbWVfYnl0ZXMAAAAABAAAAAAAAAAJbWF4X3J1bGVzAAAAAAAABAAAAAAAAAALbWF4X3NpZ25lcnMAAAAABA==",
        "AAAABAAAAGRFdmVyeXRoaW5nIGBjb21waWxlX2RvY2AgY2FuIHJlZnVzZS4gKGAjW3NjZXJyXWAgYXNzaWducyBzZXF1ZW50aWFsIGNvZGVzCmZyb20gMSwgaW4gdmFyaWFudCBvcmRlci4pAAAAAAAAABBEb2NDb21waWxlckVycm9yAAAACwAAACtUaGUgc3VibWl0dGVkIGRvY3VtZW50IGJ5dGVzIGFyZSBub3QgVVRGLTguAAAAAApEb2NOb3RVdGY4AAAAAAABAAAAbFRoZSBkb2N1bWVudCBmYWlsZWQgZmFpbC1jbG9zZWQgcGFyc2luZyAodW5rbm93biBmaWVsZCwgYmFkIHNoYXBlLCB1bnN1cHBvcnRlZCB2ZXJzaW9uLCBkdXBsaWNhdGUga2V5LCDigKYpLgAAAAhEb2NQYXJzZQAAAAIAAACoVGhlIGRvY3VtZW50IGZhaWxlZCBzZW1hbnRpYyB2YWxpZGF0aW9uIChkYW5nbGluZyBzaWduZXIgcmVmLCBtYWxmb3JtZWQgYWRkcmVzcyBvciBrZXksIGFtYmlndW91cyBlbXB0eSBsaXN0LCDigKYpIG9yIG5hbWVzIGl0cyB2ZXJpZmllcnMgYXMgdGhlIGNvbXBpbGVyIGRvZXMgbm90IHRha2UuAAAACkRvY0ludmFsaWQAAAAAAAMAAABDVGhlIGRvY3VtZW50IG5hbWVzIG5vIG5ldHdvcmssIG9yIGEgbmV0d29yayB0aGF0IGlzIG5vdCB0aGlzIGNoYWluLgAAAAAMV3JvbmdOZXR3b3JrAAAABAAAAG1UaGUgZG9jdW1lbnQgY2Fubm90IGJlIGxvd2VyZWQgdG8gcnVsZXM6IGEgcnVsZSB3aXRoIHNlbGYtYXV0aGVudGljYXRpbmcgcHJpbmNpcGFscywgb3IgdG9vIG1hbnkgY29uc3RyYWludHMuAAAAAAAACkRvY0NvbXBpbGUAAAAAAAUAAABEVGhlIGRvY3VtZW50IGV4Y2VlZHMgYSBjYXAgb24gc2lnbmVycywgcnVsZXMsIGJ5dGVzLCBvciBuYW1lIGxlbmd0aC4AAAALRG9jVG9vTGFyZ2UAAAAABgAAAD1BIHNpZ25lcidzIGV4dGVybmFsIGBrZXlgIGlzIG5vdCBpdHMgdmVyaWZpZXItY2Fub25pY2FsIGZvcm0uAAAAAAAAFUtleU5vdENhbm9uaWNhbGl6YWJsZQAAAAAAAAcAAAA6YGRlcml2ZV90YXJnZXRgOiB0aGUgY3VycmVudCBkb2N1bWVudCBlbnJvbGxzIG5vIHJlY292ZXJ5LgAAAAAAC05vdEVucm9sbGVkAAAAAAgAAABqYGRlcml2ZV90YXJnZXRgOiB0aGUgcmVwbGFjZW1lbnQgc2V0IGJyZWFrcyBzcGVjIMKnNy4zIHJ1bGVzIDEtMywgb3IgdGhlIGFjdGlvbiBpcyBub3QgYSByZWNvdmVyeSBhdHRlbXB0LgAAAAAAElJlcGxhY2VtZW50UmVmdXNlZAAAAAAACQAAAFVgZGVyaXZlX3RhcmdldGA6IHRoZSBaSyBlbnJvbGxtZW50IGlzIG1pc3NpbmcsIHVuZXhwZWN0ZWQsIG9yIHJldXNlcyB0aGUgZW5yb2xsZWQgaWQuAAAAAAAAFFprRW5yb2xsbWVudE1pc21hdGNoAAAACgAAAGNgZGVyaXZlX3RhcmdldGA6IHRoZSB0YXJnZXQgaGFzIG5vIGNvbnN0cmFpbnQtZnJlZSBhZG1pbiBydWxlIHdpdGggYSBzaWduZXIgKHRoZSBhbnRpLWJyaWNrIGNoZWNrKS4AAAAADEFkbWluTG9ja291dAAAAAs=",
        "AAAAAQAAAG9UaGUgY2Fub25pY2FsIGZvcm0gYW5kIGZyYWdtZW50IGhhc2hlcyBhIGNvbXBpbGVyIHByb2R1Y2VzLCBhcwpbYFBlcmNoRG9jQ29tcGlsZXI6OmNhcGFiaWxpdGllc2BdIHJldHVybnMgdGhlbS4AAAAAAAAAABRDb21waWxlckNhcGFiaWxpdGllcwAAAAMAAAA9VGhlIENBTk9OIHZlcnNpb24gYGRvY19oYXNoYCBpcyBgc2hhMjU2YCBvZiAoYENBTk9OSUNBTC5tZGApLgAAAAAAAA1jYW5vbl92ZXJzaW9uAAAAAAAABAAAAEFUaGUgZG9tYWluIHRhZyBvZiBhIHJlY292ZXJ5IG1lbWJlcidzIGBjb25maWdfaGFzaGAgKHNwZWMgwqczLjIpLgAAAAAAAA9jb25maWdfaGFzaF90YWcAAAAAEAAAADRUaGUgZG9tYWluIHRhZyBvZiBhIHJ1bGUncyBgcnVsZV9oYXNoYCAoc3BlYyDCpzMuMikuAAAADXJ1bGVfaGFzaF90YWcAAAAAAAAQ",
        "AAAAAAAAAOJUaGUgY2FwcyBldmVyeSBgY29tcGlsZV9kb2NgIGFuZCBgZGVyaXZlX3RhcmdldGAgZW5mb3JjZXMgb24gYW4KYWNjb3VudCBkb2N1bWVudDogb25lIHdpdGggYW4gYWRtaW4gcnVsZSAoc2VsZi1hZG1pbiBvciBhbnktY29udHJhY3QpCm9yIGEgcmVjb3ZlcnkgbWVtYmVyLAp3aGljaCBpcyBldmVyeSBkb2N1bWVudCBgYXBwbHlfZG9jYCBhcHBsaWVzIGFuZCBldmVyeSByZWNvdmVyeQp0YXJnZXQuAAAAAAAGbGltaXRzAAAAAAAAAAAAAQAAB9AAAAAJRG9jTGltaXRzAAAA",
        "AAAAAAAAAgNKU09OIGJ5dGVzIGluIOKGkiBjb21waWxlZCBydWxlcyArIGNhbm9uaWNhbCBgZG9jX2hhc2hgIG91dC4gUHVyZToKbm8gYXV0aCwgbm8gc3RvcmFnZS4gVGhlIGRvY3VtZW50IG11c3QgbmFtZSBUSElTIG5ldHdvcmsgKGl0cwpgbmV0d29ya2Agc3RyaW5nIG11c3QgaGFzaCB0byB0aGUgY2hhaW4ncyBuZXR3b3JrIGlkKSwgc28gYSB0ZXN0bmV0CmRvY3VtZW50IGNhbiBuZXZlciBjb21waWxlIG9uIG1haW5uZXQgb3IgdmljZSB2ZXJzYS4gSXQgbXVzdCBhbHNvIGZpdAppdHMgY2FwcyAoW2BTZWxmOjpsaW1pdHNgXSBmb3IgYW4gYWNjb3VudCBkb2N1bWVudCwKW2BTZWxmOjpncmFudF9saW1pdHNgXSBmb3IgYSBncmFudCBkb2N1bWVudCksIGFuZCBldmVyeSBleHRlcm5hbCBzaWduZXIga2V5Cm11c3QgYWxyZWFkeSBiZSBpdHMgdmVyaWZpZXItY2Fub25pY2FsIGZvcm06IHRoZSBjb21waWxlciBjYWxscyBlYWNoCm5hbWVkIHZlcmlmaWVyJ3MgYGJhdGNoX2Nhbm9uaWNhbGl6ZV9rZXlgIHRvIGNoZWNrLgAAAAALY29tcGlsZV9kb2MAAAAAAQAAAAAAAAAIZG9jX2pzb24AAAAOAAAAAQAAA+kAAAfQAAAAC0NvbXBpbGVkRG9jAAAAB9AAAAAQRG9jQ29tcGlsZXJFcnJvcg==",
        "AAAAAAAAAEtUaGUgQ0FOT04gdmVyc2lvbiBhbmQgdGhlIGZyYWdtZW50IGhhc2ggZG9tYWluIHRhZ3MgdGhpcyBjb21waWxlcgpwcm9kdWNlcy4AAAAADGNhcGFiaWxpdGllcwAAAAAAAAABAAAH0AAAABRDb21waWxlckNhcGFiaWxpdGllcw==",
        "AAAAAAAAAK9UaGUgY2FwcyBgY29tcGlsZV9kb2NgIGVuZm9yY2VzIG9uIGEgZ3JhbnQgZG9jdW1lbnQ6IG9uZSB3aXRoIG5vCmFkbWluIHJ1bGUgKHNlbGYtYWRtaW4gb3IgYW55LWNvbnRyYWN0KSBhbmQgbm8gcmVjb3ZlcnkgbWVtYmVyLCB3aGljaCBpcyBldmVyeSBkb2N1bWVudApgYXBwbHlfZ3JhbnRgIGFwcGxpZXMuAAAAAAxncmFudF9saW1pdHMAAAAAAAAAAQAAB9AAAAAJRG9jTGltaXRzAAAA",
        "AAAAAAAAAiNEZXJpdmUgYSByZWNvdmVyeSB0YXJnZXQgKGBkb2NzL3JlY292ZXJ5L3NwZWMubWRgIMKnNyk6IGBzb3VyY2VfanNvbmAKaXMgdGhlIGFjY291bnQncyBhcHBsaWVkIGRvY3VtZW50IChsb3N0LWtleSkgb3IgdGhlIHB1Ymxpc2hlZApiYXNlbGluZSAoY29tcHJvbWlzZSk7IGBjdXJyZW50X2pzb25gIGlzIHRoZSBhcHBsaWVkIGRvY3VtZW50LCB3aG9zZQpyZWNvdmVyeSBtZW1iZXIgdGhlIHRhcmdldCBrZWVwcy4gVGhlIHRhcmdldCBpcyB0aGUgc291cmNlIHdpdGgKZXhhY3RseSB0aGUgZGVjbGFyZWQgcmVwbGFjZW1lbnRzIGFuZCBaSyByb3RhdGlvbiwgdGhlbiB2YWxpZGF0ZWQsCm5ldHdvcmstYm91bmQsIGNhcHBlZCwgY29tcGlsZWQsIGFuZCBhbnRpLWJyaWNrLWNoZWNrZWQgbGlrZSBhbnkKYXBwbGllZCBkb2N1bWVudC4gUHVyZTogbm8gYXV0aCwgbm8gc3RvcmFnZS4gVGhlIGNvbnRyb2xsZXIgY2FsbHMgaXQKd2hlbiBhbiBhdHRlbXB0IGJlZ2lucywgYW5kIGNvbXBsZXRlcnMgc2ltdWxhdGUgaXQgdG8gb2J0YWluIHRoZQpjYW5vbmljYWwgYnl0ZXMuAAAAAA1kZXJpdmVfdGFyZ2V0AAAAAAAABAAAAAAAAAALc291cmNlX2pzb24AAAAADgAAAAAAAAAMY3VycmVudF9qc29uAAAADgAAAAAAAAAGYWN0aW9uAAAAAAfQAAAADlJlY292ZXJ5QWN0aW9uAAAAAAAAAAAADHJlcGxhY2VtZW50cwAAB9AAAAAOUmVwbGFjZW1lbnRTZXQAAAAAAAEAAAPpAAAH0AAAAA1EZXJpdmVkVGFyZ2V0AAAAAAAH0AAAABBEb2NDb21waWxlckVycm9y",
        "AAAAAAAAAE5UaGUgYHBlcmNoL3ZlcmlmaWVyc2AgcmVnaXN0cnkgYSBgdmVyaWZpZXItbmFtZWAgcmVzb2x2ZXMgaW4sIG9uIHRoaXMKbmV0d29yay4AAAAAABF2ZXJpZmllcl9yZWdpc3RyeQAAAAAAAAAAAAABAAAAEw==",
        "AAAAAgAAAEJSZXByZXNlbnRzIGRpZmZlcmVudCB0eXBlcyBvZiBzaWduZXJzIGluIHRoZSBzbWFydCBhY2NvdW50IHN5c3RlbS4AAAAAAAAAAAAGU2lnbmVyAAAAAAACAAAAAQAAAD1BIGRlbGVnYXRlZCBzaWduZXIgdGhhdCB1c2VzIGJ1aWx0LWluIHNpZ25hdHVyZSB2ZXJpZmljYXRpb24uAAAAAAAACURlbGVnYXRlZAAAAAAAAAEAAAATAAAAAQAAAHJBbiBleHRlcm5hbCBzaWduZXIgd2l0aCBjdXN0b20gdmVyaWZpY2F0aW9uIGxvZ2ljLgpDb250YWlucyB0aGUgdmVyaWZpZXIgY29udHJhY3QgYWRkcmVzcyBhbmQgdGhlIHB1YmxpYyBrZXkgZGF0YS4AAAAAAAhFeHRlcm5hbAAAAAIAAAATAAAADg==",
        "AAAAAgAAAE5BIHNpZ25lciBjcmVkZW50aWFsLCBzaGFwZWQgbGlrZSBPWiBgc3RlbGxhcl9hY2NvdW50czo6c21hcnRfYWNjb3VudDo6U2lnbmVyYC4AAAAAAAAAAAAKQ3JlZGVudGlhbAAAAAAAAgAAAAEAAABsYFNpZ25lcjo6RGVsZWdhdGVkKGFkZHJlc3MpYDogYSBgRy4uLmAgb3IgYEMuLi5gIGFkZHJlc3MgdGhhdAphdXRoZW50aWNhdGVzIHRocm91Z2ggQ0FQLTAwNzEgZGVsZWdhdGVkIGF1dGguAAAACURlbGVnYXRlZAAAAAAAAAEAAAATAAAAAQAAAEhgU2lnbmVyOjpFeHRlcm5hbCh2ZXJpZmllciwga2V5KWA6IGEga2V5IGNoZWNrZWQgYnkgYSB2ZXJpZmllcgpjb250cmFjdC4AAAAIRXh0ZXJuYWwAAAACAAAAEwAAAA4=",
        "AAAAAQAAAGxPbmUgZGVzaWduYXRlZCBzaWduZXIgc2xvdCBhbmQgdGhlIGNyZWRlbnRpYWwgdGhhdCByZXBsYWNlcyB3aGF0ZXZlcgp0aGF0IHNsb3QgaG9sZHMgaW4gdGhlIHNvdXJjZSBkb2N1bWVudC4AAAAAAAAAC1JlcGxhY2VtZW50AAAAAAIAAAA4VGhlIGNyZWRlbnRpYWwgdGhlIHRhcmdldCBkb2N1bWVudCBnaXZlcyB0aGF0IHNpZ25lciBpZC4AAAAKY3JlZGVudGlhbAAAAAAH0AAAAApDcmVkZW50aWFsAAAAAABDQSBkb2N1bWVudCBzaWduZXIgaWQgbGlzdGVkIGluIHRoZSBlbnJvbGxlZCBgcmVjb3ZlcnkucmVwbGFjZWFibGVgLgAAAAAJc2lnbmVyX2lkAAAAAAAAEA==",
        "AAAAAQAAAVVBIFpLIGVucm9sbG1lbnQgYSByZWNvdmVyeSBjb21wbGV0aW9uIGluc3RhbGxzLgoKVGhlIGNvbW1pdG1lbnQgaXMgYm91bmQgaGVyZSwgbm90IG9ubHkgdGhlIGlkOiBjb21wbGV0aW9uIHJ1bnMgdW5kZXIgdGhlCnplcm8tc2lnbmVyIHJlY292ZXJ5IHJ1bGUsIHNvIG5vdGhpbmcgc2lnbnMgaXRzIGFyZ3VtZW50cywgYW5kIGEKY29tbWl0bWVudCBzdXBwbGllZCBvbmx5IGF0IGNvbXBsZXRpb24gY291bGQgYmUgc3dhcHBlZCBieSB3aG9ldmVyCnN1Ym1pdHMgdGhlIGNvbXBsZXRpbmcgdHJhbnNhY3Rpb24gZmlyc3Qg4oCUIGhhbmRpbmcgdGhlbSB0aGUgYWNjb3VudCdzCm5leHQgWksgZmFjdG9yLgAAAAAAAAAAAAAMWmtFbnJvbGxtZW50AAAAAgAAARlUaGUgbmV3IGxlYWYncyBpbm5lciBjb21taXRtZW50LCBgUG9zZWlkb24yKERPTV9MRUFGLCBzZWNyZXQpYC4KRGVyaXZhdGlvbiB3cml0ZXMgYGlkYCBhbmQgYGNvbW1pdG1lbnRgIGludG8gdGhlIHRhcmdldCBkb2N1bWVudCdzCnJlY292ZXJ5IHNlY3Rpb24sIHNvIHRoZSB0YXJnZXQgaGFzaCBiaW5kcyB0aGVtLCBhbmQgdGhlIGNvbXBsZXRpbmcKYGFwcGx5X2RvY2AgaW5zZXJ0cyB0aGUgbGVhZiBmcm9tIHRoZSBjb21waWxlZCB0YXJnZXQsIG5ldmVyIGZyb20gYQpjYWxsIGFyZ3VtZW50LgAAAAAAAApjb21taXRtZW50AAAAAAPuAAAAIAAAAE1UaGUgbmV3IGVucm9sbG1lbnQgaWQuIE11c3QgbmV2ZXIgaGF2ZSBiZWVuIGVucm9sbGVkIGZvciB0aGlzCmFjY291bnQgYmVmb3JlLgAAAAAAAAJpZAAAAAAD7gAAACA=",
        "AAAAAQAAAG9FdmVyeXRoaW5nIGEgYExvc3RLZXlgL2BDb21wcm9taXNlYCBhdHRlbXB0IGNoYW5nZXMgYWJvdXQgdGhlIHNvdXJjZQpkb2N1bWVudC4gU2VlIGBkb2NzL3JlY292ZXJ5L3NwZWMubWRgIMKnNy4AAAAAAAAAAA5SZXBsYWNlbWVudFNldAAAAAAAAgAAAHVTaWduZXIgcmVwbGFjZW1lbnRzIGluIHN0cmljdGx5IGFzY2VuZGluZyBgc2lnbmVyX2lkYCBieXRlIG9yZGVyCihzb3J0ZWQsIG5vIGR1cGxpY2F0ZXMpIOKAlCB0aGUgb25lIGNhbm9uaWNhbCBvcmRlci4AAAAAAAAHc2lnbmVycwAAAAPqAAAH0AAAAAtSZXBsYWNlbWVudAAAAAElVGhlIGZyZXNoIFpLIGVucm9sbG1lbnQgdGhlIGNvbXBsZXRpb24gaW5zdGFsbHMsIHJlcXVpcmVkIGV4YWN0bHkKd2hlbiB0aGUgZW5yb2xsZWQgbW9kZSBoYXMgYSBaSyBmYWN0b3IgKGEgWkstZXZpZGVuY2VkIGNvbXBsZXRpb24KY29uc3VtZXMgdGhlIGVucm9sbGVkIGNyZWRlbnRpYWwsIHNvIGl0IG11c3QgaW5zdGFsbCBhIGZyZXNoIG9uZSkuCkVtcHR5IG9yIG9uZSBlbnRyeSDigJQgYSBgVmVjYCBiZWNhdXNlIGAjW2NvbnRyYWN0dHlwZV1gIGNhbm5vdCBkZXJpdmUKYE9wdGlvbjxDdXN0b21TdHJ1Y3Q+YC4AAAAAAAANemtfZW5yb2xsbWVudAAAAAAAA+oAAAfQAAAADFprRW5yb2xsbWVudA==",
        "AAAAAgAAAHdXaG8gbWF5IGNoYW5nZSB0aGUgcmVjb3ZlcnkgY29uZmlndXJhdGlvbiwgYW5kIHdoZXRoZXIgYW4gYXV0aG9yaXplZAphdHRlbXB0IGZyZWV6ZXMgb3JkaW5hcnkgYWN0aXZpdHkgKHNwZWMgwqcyLCDCpzkpLgAAAAAAAAAAD1JlY292ZXJ5UHJvZmlsZQAAAAACAAAAAAAAAHdPd25lciBhdXRob3JpemF0aW9uIGFsb25lIHJlY29uZmlndXJlczsgYWN0aXZpdHkgY29udGludWVzIHdoaWxlIGFuCmF0dGVtcHQgaXMgYXV0aG9yaXplZDsgdGhlIG93bmVyIGNhbiBhbHdheXMgY2FuY2VsLgAAAAAETG9zcwAAAAAAAABpUmVjb25maWd1cmF0aW9uIGFuZCB1cGdyYWRlcyBhbHNvIG5lZWQgdGhlIGVucm9sbGVkIGNvbmRpdGlvbjsgYW4KYXV0aG9yaXplZCBhdHRlbXB0IGZyZWV6ZXMgdGhlIGFjY291bnQuAAAAAAAACVByb3RlY3RlZAAAAA==",
        "AAAAAQAAACJUaGUgWksgZmFjdG9yIChzcGVjIMKnMy4xLCDCpzMuNCkuAAAAAAAAAAAAEENvbXBpbGVkWmtGYWN0b3IAAAAFAAAANFRoZSBjb25zdHJ1Y3Rvcmxlc3MgWksgYWRhcHRlciB0aGUgY29udHJvbGxlciBjYWxscy4AAAAHYWRhcHRlcgAAAAATAAAAVGBzaGEyNTZgIG9mIHRoZSBhZGFwdGVyJ3MgdmVyaWZpY2F0aW9uIGtleTsgbXVzdCBlcXVhbCB0aGUgYWRhcHRlcidzCmBjaXJjdWl0X2lkKClgLgAAAApjaXJjdWl0X2lkAAAAAAPuAAAAIAAAAHJUaGUgY3VycmVudCBjcmVkZW50aWFsJ3MgaW5uZXIgY29tbWl0bWVudCwgYFBvc2VpZG9uMihET01fTEVBRiwKc2VjcmV0KWAsIGZyb20gd2hpY2ggdGhlIGFjY291bnQgaW5zZXJ0cyB0aGUgbGVhZi4AAAAAAApjb21taXRtZW50AAAAAAPuAAAAIAAAAD9UaGUgY3VycmVudCBjcmVkZW50aWFsJ3MgaWQsIGJvdW5kIGludG8gaXRzIGxlYWYgYW5kIG51bGxpZmllci4AAAAADWVucm9sbG1lbnRfaWQAAAAAAAPuAAAAIAAAACxUaGUgbWVtYmVyc2hpcCBwb29sIHJvb3RzIGFyZSBhY2NlcHRlZCBmcm9tLgAAAARwb29sAAAAEw==",
        "AAAAAQAAABRUaGUgZ3VhcmRpYW4gZmFjdG9yLgAAAAAAAAATQ29tcGlsZWRHdWFyZGlhblNldAAAAAACAAAAQEd1YXJkaWFuIGFkZHJlc3NlcyAoYEcuLi5gIG9yIGBDLi4uYCksIG5ldmVyIHRoZSBhY2NvdW50IGl0c2VsZi4AAAAJZ3VhcmRpYW5zAAAAAAAD6gAAABMAAAAhYDEgPD0gcXVvcnVtIDw9IGd1YXJkaWFucy5sZW4oKWAuAAAAAAAABnF1b3J1bQAAAAAABA==",
        "AAAAAgAAACBXaGljaCBmYWN0b3JzIGEgc3RhdGVtZW50IG5lZWRzLgAAAAAAAAAUQ29tcGlsZWRSZWNvdmVyeU1vZGUAAAADAAAAAQAAABZBIHF1b3J1bSBvZiBndWFyZGlhbnMuAAAAAAAMR3VhcmRpYW5Pbmx5AAAAAQAAB9AAAAATQ29tcGlsZWRHdWFyZGlhblNldAAAAAABAAAADU9uZSBaSyBwcm9vZi4AAAAAAAAGWmtPbmx5AAAAAAABAAAH0AAAABBDb21waWxlZFprRmFjdG9yAAAAAQAAACdBIHF1b3J1bSBvZiBndWFyZGlhbnMgYW5kIG9uZSBaSyBwcm9vZi4AAAAACENvbWJpbmVkAAAAAgAAB9AAAAATQ29tcGlsZWRHdWFyZGlhblNldAAAAAfQAAAAEENvbXBpbGVkWmtGYWN0b3I=",
        "AAAAAQAAAB1BIGNvbXBpbGVkIGByZWNvdmVyeWAgbWVtYmVyLgAAAAAAAAAAAAAWQ29tcGlsZWRSZWNvdmVyeUNvbmZpZwAAAAAACQAAAFRUaGUgZW5yb2xsZWQgYmFzZWxpbmUncyBjYW5vbmljYWwgZG9jdW1lbnQgaGFzaCwgaWYgY29tcHJvbWlzZQpyZWNvdmVyeSBpcyBlbnJvbGxlZC4AAAAIYmFzZWxpbmUAAAPoAAAD7gAAACAAAADUW2Bjb25maWdfaGFzaGBdIG9mIHRoZSBjYW5vbmljYWwgSlNPTiBvZiB0aGUgcmVjb3ZlcnkgbWVtYmVyLCBjb21wdXRlZApieSB0aGUgZG9jIGNvbXBpbGVyIChzcGVjIMKnMy4yKS4gQ29uZmlndXJhdGlvbgppZGVudGl0eTogdHdvIGNvbXBpbGVkIGNvbmZpZ3VyYXRpb25zIHdpdGggdGhlIHNhbWUgYGNvbmZpZ19oYXNoYCBhcmUKdGhlIHNhbWUgY29uZmlndXJhdGlvbi4AAAALY29uZmlnX2hhc2gAAAAD7gAAACAAAAAgVGhlIGFkb3B0ZWQgY29udHJvbGxlciBpbnN0YW5jZS4AAAAKY29udHJvbGxlcgAAAAAAEwAAAD5MZWRnZXJzIGZyb20gYW4gYXR0ZW1wdCdzIGF1dGhvcml6YXRpb24gdW50aWwgaXQgY2FuIGNvbXBsZXRlLgAAAAAADWRlbGF5X2xlZGdlcnMAAAAAAAAEAAAAZ1RoZSBldmlkZW5jZSB3aW5kb3cgb2YgYSBjb2xsZWN0aW5nIGF0dGVtcHQgYW5kIHRoZSBjb21wbGV0aW9uCndpbmRvdyBvZiBhbiBhdXRob3JpemVkIG9uZSwgaW4gbGVkZ2Vycy4AAAAADmV4cGlyeV9sZWRnZXJzAAAAAAAEAAAARExpZmV0aW1lIGNhcCBvbiBldmlkZW5jZS1iYXNlZCBjYW5jZWxsYXRpb25zIG9mIGF1dGhvcml6ZWQgYXR0ZW1wdHMuAAAAC21heF9jYW5jZWxzAAAAAAQAAAAiVGhlIGZhY3RvcnMgZXZpZGVuY2UgbXVzdCBzYXRpc2Z5LgAAAAAABG1vZGUAAAfQAAAAFENvbXBpbGVkUmVjb3ZlcnlNb2RlAAAAWFdobyBtYXkgY2hhbmdlIHRoZSBjb25maWd1cmF0aW9uLCBhbmQgd2hldGhlciBhbiBhdXRob3JpemVkIGF0dGVtcHQKZnJlZXplcyB0aGUgYWNjb3VudC4AAAAHcHJvZmlsZQAAAAfQAAAAD1JlY292ZXJ5UHJvZmlsZQAAAAB7U2lnbmVyIGlkcyAobm90IGNyZWRlbnRpYWwgZmluZ2VycHJpbnRzKSBhIHJlY292ZXJ5IG1heSByZXBsYWNlLCBzbwpyb3RhdGluZyBhIGtleSBkb2VzIG5vdCBjaGFuZ2UgdGhlIGNvbmZpZ3VyYXRpb24gKCM5MikuAAAAAAtyZXBsYWNlYWJsZQAAAAPqAAAAEA==",
        "AAAAAwAAAUpUaGUgYWN0aW9uIGRvbWFpbiBhIHN0YXRlbWVudCBhdXRob3JpemVzLiBFdmlkZW5jZSBmb3Igb25lIGFjdGlvbiBuZXZlcgpzYXRpc2ZpZXMgYW5vdGhlcjogdGhlIGFjdGlvbiBjb2RlIGlzIHRoZSBlbmNvZGluZydzIDI2dGggYnl0ZSBhbmQgc2VsZWN0cwp0aGUgc3ViamVjdCBsYXlvdXQsIHNvIHR3byBzdGF0ZW1lbnRzIHRoYXQgZGlmZmVyIG9ubHkgaW4gYWN0aW9uIGhhdmUKZGlmZmVyZW50IGRpZ2VzdHMgKGFuZCBkaWZmZXJlbnQgZW5jb2RlZCBsZW5ndGhzIGZvciBtb3N0IHBhaXJzKS4KClRoZSBudW1lcmljIGNvZGVzIGFyZSBwYXJ0IG9mIHRoZSB3aXJlIGZvcm1hdC4AAAAAAAAAAAAOUmVjb3ZlcnlBY3Rpb24AAAAAAAUAAABgTG9zdC1rZXkgcmVjb3Zlcnk6IHJlcGxhY2UgZGVzaWduYXRlZCBjcmVkZW50aWFscyBpbiBhbiBhZ3JlZWQKc25hcHNob3Qgb2YgdGhlIGN1cnJlbnQgZG9jdW1lbnQuAAAAB0xvc3RLZXkAAAAAAQAAAFlDb21wcm9taXNlIHJlY292ZXJ5OiByZXN0b3JlIHRoZSBlbnJvbGxlZCBiYXNlbGluZSwgd2l0aCBkZXNpZ25hdGVkCmNyZWRlbnRpYWxzIHJlcGxhY2VkLgAAAAAAAApDb21wcm9taXNlAAAAAAACAAAAHkNhbmNlbCBvbmUgaWRlbnRpZmllZCBhdHRlbXB0LgAAAAAABkNhbmNlbAAAAAAAAwAAAINDaGFuZ2Ugb3IgcmVtb3ZlIHRoZSBlbnJvbGxlZCByZWNvdmVyeSBjb25maWd1cmF0aW9uICh0aGUgZXZpZGVuY2UgYQpgUHJvdGVjdGVkYCBhY2NvdW50IG5lZWRzIGluIGFkZGl0aW9uIHRvIG93bmVyIGF1dGhvcml6YXRpb24pLgAAAAALUmVjb25maWd1cmUAAAAABAAAAHRBcHByb3ZlIG9uZSBzY2hlZHVsZWQgYWNjb3VudCB1cGdyYWRlICh0aGUgZXZpZGVuY2UgYSBgUHJvdGVjdGVkYAphY2NvdW50IG5lZWRzIGluIGFkZGl0aW9uIHRvIG93bmVyIGF1dGhvcml6YXRpb24pLgAAAAdVcGdyYWRlAAAAAAU=",
        "AAAAAQAAABZgcnVsZV9ldmFsOjpaa0ZhY3RvcmAuAAAAAAAAAAAAB01vZGVsWmsAAAAAAgAAAAAAAAAHYWRhcHRlcgAAAAATAAAAAAAAAARwb29sAAAAEw==",
        "AAAAAQAAABtgcnVsZV9ldmFsOjpBcmdDb25zdHJhaW50YC4AAAAAAAAAAAhNb2RlbEFyZwAAAAIAAAAAAAAABWluZGV4AAAAAAAABAAAAAAAAAAEcHJlZAAAB9AAAAAJTW9kZWxQcmVkAAAA",
        "AAAAAQAAABRgcnVsZV9ldmFsOjpEb2NDYXBgLgAAAAAAAAAITW9kZWxDYXAAAAACAAAAAAAAAAVsaW1pdAAAAAAAAAsAAAAAAAAADnBlcmlvZF9sZWRnZXJzAAAAAAAE",
        "AAAAAgAAABJgcnVsZV9ldmFsOjpQcmVkYC4AAAAAAAAAAAAJTW9kZWxQcmVkAAAAAAAABQAAAAAAAAAAAAAABklzU2VsZgAAAAAAAQAAAAAAAAAJQWRkcmVzc0VxAAAAAAAAAQAAABMAAAABAAAAAAAAAAhTdHJpbmdJbgAAAAEAAAPqAAAAEAAAAAEAAAAAAAAADFN0cmluZ1ByZWZpeAAAAAEAAAAQAAAAAQAAAAAAAAAFVTMyRXEAAAAAAAABAAAABA==",
        "AAAAAQAAABVgcnVsZV9ldmFsOjpEb2NSdWxlYC4AAAAAAAAAAAAACU1vZGVsUnVsZQAAAAAAAAcAAAAAAAAABGFyZ3MAAAPoAAAD6gAAB9AAAAAITW9kZWxBcmcAAABFRXhhY3QgYXV0aG9yaXphdGlvbi1lbnRyeSByb290IChjb250cmFjdCwgZnVuY3Rpb24pLCBvciB1bnJlc3RyaWN0ZWQuAAAAAAAACWF1dGhfcm9vdAAAAAAAA+gAAAPqAAAH0AAAAA5TdG9yZWRBdXRoUm9vdAAAAAAAVVplcm8gb3Igb25lIGVudHJpZXM6IGAjW2NvbnRyYWN0dHlwZV1gIGhhcyBubyBgT3B0aW9uYCBvZiBhCmAjW2NvbnRyYWN0dHlwZV1gIHN0cnVjdC4AAAAAAAADY2FwAAAAA+oAAAfQAAAACE1vZGVsQ2FwAAAAAAAAAAlmdW5jdGlvbnMAAAAAAAPoAAAD6gAAABEAAAAAAAAAEG5vdF9hZnRlcl9sZWRnZXIAAAPoAAAABAAAAAAAAAAKcHJpbmNpcGFscwAAAAAH0AAAAA9Nb2RlbFByaW5jaXBhbHMAAAAAAAAAAAVzY29wZQAAAAAAB9AAAAAKTW9kZWxTY29wZQAA",
        "AAAAAgAAABNgcnVsZV9ldmFsOjpTY29wZWAuAAAAAAAAAAAKTW9kZWxTY29wZQAAAAAAAwAAAAEAAAAAAAAACENvbnRyYWN0AAAAAQAAABMAAAAAAAAAAAAAAAlTZWxmQWRtaW4AAAAAAAAAAAAAAAAAAAtBbnlDb250cmFjdAA=",
        "AAAAAQAAABhgcnVsZV9ldmFsOjpTaWduZXJEZWNsYC4AAAAAAAAAC01vZGVsU2lnbmVyAAAAAAIAAAAAAAAAAmlkAAAAAAAQAAAAAAAAAAZzaWduZXIAAAAAB9AAAAAGU2lnbmVyAAA=",
        "AAAAAQAAABFgcnVsZV9ldmFsOjpEb2NgLgAAAAAAAAAAAAANQ29tcGlsZWRNb2RlbAAAAAAAAAMAAAAUWmVybyBvciBvbmUgZW50cmllcy4AAAAIcmVjb3ZlcnkAAAPqAAAH0AAAAA1Nb2RlbFJlY292ZXJ5AAAAAAAAAAAAAAVydWxlcwAAAAAAA+oAAAfQAAAACU1vZGVsUnVsZQAAAAAAAAAAAAAHc2lnbmVycwAAAAPqAAAH0AAAAAtNb2RlbFNpZ25lcgA=",
        "AAAAAQAAABZgcnVsZV9ldmFsOjpSZWNvdmVyeWAuAAAAAAAAAAAADU1vZGVsUmVjb3ZlcnkAAAAAAAACAAAAAAAAAApjb250cm9sbGVyAAAAAAATAAAAFFplcm8gb3Igb25lIGVudHJpZXMuAAAAAnprAAAAAAPqAAAH0AAAAAdNb2RlbFprAA==",
        "AAAAAgAAACRgcnVsZV9ldmFsOjpQcmluY2lwYWxzYDogc2lnbmVyIGlkcy4AAAAAAAAAD01vZGVsUHJpbmNpcGFscwAAAAACAAAAAQAAAAAAAAADQWxsAAAAAAEAAAPqAAAAEAAAAAEAAAAAAAAACVRocmVzaG9sZAAAAAAAAAIAAAPqAAAAEAAAAAQ=",
        "AAAAAQAAACxFeGFjdCBhdXRob3JpemF0aW9uLWVudHJ5IHJvb3QgaW4gaG9zdCBmb3JtLgAAAAAAAAAOU3RvcmVkQXV0aFJvb3QAAAAAAAIAAAAAAAAACGNvbnRyYWN0AAAAEwAAAAAAAAAIZnVuY3Rpb24AAAAR" ]),
      options
    )
  }
  public readonly fromJSON = {
    limits: this.txFromJSON<DocLimits>,
        compile_doc: this.txFromJSON<Result<CompiledDoc>>,
        capabilities: this.txFromJSON<CompilerCapabilities>,
        grant_limits: this.txFromJSON<DocLimits>,
        derive_target: this.txFromJSON<Result<DerivedTarget>>,
        verifier_registry: this.txFromJSON<string>
  }
}