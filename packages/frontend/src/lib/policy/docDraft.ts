// Pure validation + document construction for the policy builder's DOC mode
// (sibling of policyDraft.ts, which backs the raw add_context_rule mode).
//
// Doc mode emits a perch PolicyDoc — for the showcase, the canned v1
// template: one scoped session key (a delegated or passkey signer restricted
// to one contract's named functions, with an expiry) optionally composed with
// a cumulative spending cap and, for a transfer-only rule, the one address it
// may pay. The pure layer validates the form draft, builds
// the document via the SDK, and decides which apply route the transaction
// takes; the component does the RPC + signing.

import {
  adminDoc,
  buildPolicyDoc,
  installedAdminScope,
  parsePolicyDoc,
  perch,
  type AdminScope,
  type FlatDocLimits,
  type PolicyDoc,
} from '@nidohq/passkey-sdk';
import { isHybridDoc, isHybridRule } from '../pqKey/hybrid.js';
import { isContractAddress, isStellarAddress } from './policyDraft.js';

/** The account's document limits: its compiler's `limits()` (perch-js
 *  `FlatDocLimits`), read from the chain with the baseline
 *  (`fetchDocLimits`), never a constant. */
export type DocLimits = FlatDocLimits;

/** A rule name's problem under `limits`, or undefined. `null` limits (still
 *  loading) check nothing; the submit path checks again once they arrive. */
function ruleNameProblem(name: string, limits: DocLimits | null): string | undefined {
  if (limits === null) return undefined;
  const bytes = new TextEncoder().encode(name).length;
  return bytes > limits.maxRuleNameBytes
    ? `Name must be at most ${limits.maxRuleNameBytes} bytes (this one is ${bytes}).`
    : undefined;
}

/** Soroban symbol constraints for function names (SCSymbol: [A-Za-z0-9_],
 *  max 32 bytes). Checked client-side so a typo'd function list fails with a
 *  real message instead of a doomed simulation. */
const FN_NAME_RE = /^[A-Za-z0-9_]{1,32}$/;

/** The session signer: a delegated address the dApp holds, or a WebAuthn
 *  passkey (the dApp-origin session passkey of the legacy delegate flow). */
export type SessionSignerDraft =
  | { kind: 'delegated'; address: string }
  | { kind: 'passkey'; verifier: string; publicKeyHex: string };

export interface SessionDocDraft {
  /** Rule name (becomes the doc rule's name — shown losslessly on read). */
  name: string;
  /** The session signer the rule authorizes. */
  signer: SessionSignerDraft;
  /** The one contract the key may call. */
  targetContract: string;
  /** Raw comma/space-separated function-name input; empty = any function. */
  functionsInput: string;
  /** Exclusive not-after ledger, or null for no expiry. */
  notAfterLedger: number | null;
  /** Cumulative cap, or null for none. */
  cap: { stroops: string; periodLedgers: number } | null;
  /** The only address `transfer` may pay (an `address-eq` on its argument
   *  1); only with functions exactly `transfer`. Absent = any address. */
  recipient?: string;
}

/** Parse the functions input to a doc function list. Empty input means the
 *  rule allows any function (the doc omits `functions`). */
export function parseFunctionsInput(raw: string): string[] | undefined {
  const names = raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return names.length > 0 ? names : undefined;
}

export interface DocValidationResult {
  ok: boolean;
  errors: string[];
}

/** `limits` is the account's (`fetchDocLimits`), or `null` while they load:
 *  the form's own checks still run, so input errors show at once, and a
 *  submit validates again with the limits before applying. */
/**
 * Validate a session-grant draft. `account` is the smart account this grant is
 * being applied to; when supplied, a draft whose target contract IS that
 * account is refused.
 *
 * SECURITY (self-targeted session grant): a session rule scoped to the
 * account's own contract gives the dApp's key authority over the account
 * itself — `execute` as the account (drain funds), `apply_doc` to swap in the
 * app's key, remove recovery, or `upgrade`. A malicious dApp can send the user
 * to /security/delegate(-doc)/?target=<their own account>&signer=<app key> so
 * one approval of what reads as a scoped app session confers full account
 * authority. Such self-authority must never be spelled as an ordinary dApp
 * session grant; refuse it here (the shared gate both delegate pages call).
 */
export function validateSessionDocDraft(
  draft: SessionDocDraft,
  limits: DocLimits | null,
  account?: string,
): DocValidationResult {
  const errors: string[] = [];

  if (account !== undefined && draft.targetContract.trim() === account.trim()) {
    errors.push(
      'This request targets your own account, which would grant the app full ' +
        'control of it (spend, change its keys, remove recovery). Nido does not ' +
        'issue app sessions over your own account.',
    );
  }

  const name = draft.name.trim();
  const nameProblem = ruleNameProblem(name, limits);
  if (name.length === 0) errors.push('Give the rule a name.');
  else if (nameProblem !== undefined) errors.push(nameProblem);

  if (draft.signer.kind === 'delegated') {
    if (!isStellarAddress(draft.signer.address.trim())) {
      errors.push('Session key is not a valid C- or G-address.');
    }
  } else {
    if (!isContractAddress(draft.signer.verifier.trim())) {
      errors.push('Session-key verifier is not a valid C-address.');
    }
    const hex = draft.signer.publicKeyHex.trim();
    if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0 || hex.length === 0) {
      errors.push('Session public key is not valid hex.');
    }
  }
  if (!isContractAddress(draft.targetContract.trim())) {
    errors.push('Target contract is not a valid C-address.');
  }

  for (const fn of parseFunctionsInput(draft.functionsInput) ?? []) {
    if (!FN_NAME_RE.test(fn)) {
      errors.push(`Function "${fn}" is not a valid contract function name.`);
    }
  }

  if (draft.recipient !== undefined) {
    if (!isStellarAddress(draft.recipient.trim())) {
      errors.push('Recipient is not a valid C- or G-address.');
    }
    const fns = parseFunctionsInput(draft.functionsInput);
    if (fns?.length !== 1 || fns[0] !== 'transfer') {
      errors.push('A recipient restriction needs the functions to be exactly transfer.');
    }
  }

  if (draft.notAfterLedger !== null) {
    if (!Number.isInteger(draft.notAfterLedger) || draft.notAfterLedger <= 0) {
      errors.push('Expiry ledger must be a positive integer.');
    }
  }

  if (draft.cap !== null) {
    let stroops: bigint | null = null;
    try {
      stroops = BigInt(draft.cap.stroops);
    } catch {
      stroops = null;
    }
    if (stroops === null || stroops <= 0n) errors.push('Spending cap must be a positive amount.');
    if (!Number.isInteger(draft.cap.periodLedgers) || draft.cap.periodLedgers <= 0) {
      errors.push('Spending-cap window must be a positive number of ledgers.');
    }
  }

  return { ok: errors.length === 0, errors };
}

/** Build the template document from a validated draft: one rule for the
 *  session signer (a delegated address, or a passkey declared as an
 *  external signer), with its functions, expiry, cap and recipient.
 *  Precondition: `validateSessionDocDraft(draft, limits).ok`. */
export function draftToDoc(draft: SessionDocDraft, networkPassphrase: string): PolicyDoc {
  const functions = parseFunctionsInput(draft.functionsInput);
  return buildPolicyDoc({
    network: networkPassphrase,
    signers: [
      draft.signer.kind === 'delegated'
        ? { id: 'session', kind: 'delegated', address: draft.signer.address.trim() }
        : {
            id: 'session',
            kind: 'passkey',
            verifier: draft.signer.verifier.trim(),
            publicKey: draft.signer.publicKeyHex.trim().toLowerCase(),
          },
    ],
    permissions: [
      {
        name: draft.name.trim(),
        on: { contract: draft.targetContract.trim() },
        by: ['session'],
        ...(functions !== undefined ? { functions } : {}),
        // SEP-41 transfer(from, to, amount): `to` is argument 1.
        ...(draft.recipient !== undefined
          ? { args: [{ index: 1, pred: { type: 'address-eq' as const, address: draft.recipient.trim() } }] }
          : {}),
        ...(draft.notAfterLedger !== null ? { until: draft.notAfterLedger } : {}),
        ...(draft.cap !== null
          ? { cap: { limit: draft.cap.stroops, 'period-ledgers': draft.cap.periodLedgers } }
          : {}),
      },
    ],
  });
}

export type { AdminScope };

/** The account's primary passkey, as read off its live auth rule (the
 *  constructor default rule before the first apply; the doc's own admin
 *  rule afterwards — but then the applied doc IS the baseline and this is
 *  not needed). */
export interface AdminPasskey {
  /** WebAuthn verifier contract the account trusts. */
  verifier: string;
  /** SEC1 uncompressed P-256 public key, hex. */
  publicKeyHex: string;
  /** The shape of the live admin rule the baseline keeps: `any-contract`
   *  when the constructor installed OZ's `Default` rule (Perch account
   *  interface 5 on, every account Nido creates from then), `self-admin`
   *  when it installed one scoped to the account (every earlier account).
   *  Read it off the live rule ({@link liveAdminPasskey}), never assume it. */
  scope: AdminScope;
}

/**
 * The admin passkey of `account`'s live admin rule, as the account's
 * `configuration()` gives it (`fetchDefaultRuleAuthInfo`): its first
 * External signer, and the rule's shape from its scope (`contract` null is
 * OZ's `Default`, the any-contract rule). Undefined when the rule holds no
 * passkey or is no admin rule.
 */
export function liveAdminPasskey(
  account: string,
  rule: { contract: string | null; externalSigners: readonly { verifier: string; publicKey: Uint8Array }[] },
): AdminPasskey | undefined {
  const passkey = rule.externalSigners[0];
  const scope = installedAdminScope(rule.contract, account);
  if (passkey === undefined || scope === undefined) return undefined;
  const publicKeyHex = Array.from(passkey.publicKey, (b) => b.toString(16).padStart(2, '0')).join('');
  return { verifier: passkey.verifier, publicKeyHex, scope };
}

/**
 * The FIRST-APPLY baseline: a document holding only the anti-brick admin
 * rule — the account's own passkey, signer id `admin`, with policy-free
 * admin authority in the shape the account's constructor installed
 * (`admin.scope`). Built with perch's builder (passkey-sdk `adminDoc`),
 * since perch's request surface has no any-contract permission.
 * `apply_doc` replaces EVERY rule (the constructor's default passkey rule
 * included) and refuses documents without a policy-free admin rule
 * (`AdminLockout`), so a first apply must never submit a session rule
 * alone: it upserts into this baseline instead. Perch reconciles rules by
 * name and context type, so an any-contract `admin` keeps the
 * constructor's rule 0 in place; a self-admin one would replace it under a
 * new id, which is why the shape follows the live rule.
 */
export function adminBaseline(admin: AdminPasskey, networkPassphrase: string): PolicyDoc {
  return adminDoc({
    network: networkPassphrase,
    signer: { id: 'admin', kind: 'passkey', verifier: admin.verifier, publicKey: admin.publicKeyHex },
    scope: admin.scope,
  });
}

/**
 * Upsert the template's session rule into `base` — the account's currently
 * applied document, or {@link ownerAdminBaseline} on a first apply.
 * `apply_doc` is a whole-document write: it REPLACES the applied set, so an
 * update must carry the base document forward with the new rule merged in
 * (and a base is REQUIRED — a standalone session doc would trip the
 * contract's `DocAdminLockout` anti-brick check).
 *
 * - Same rule name exists → the new rule replaces it (a "modified" rule in
 *   the diff).
 * - Signer reuse: an existing declaration for the SAME key is reused; an id
 *   collision with a DIFFERENT key allocates "session-2", "session-3", ….
 * - Signer declarations no longer referenced by any rule are pruned.
 *
 * Precondition: `validateSessionDocDraft(draft, limits).ok`. Throws when the base
 * doc is bound to a different network than the draft targets.
 */
export function upsertSessionRule(
  current: PolicyDoc,
  draft: SessionDocDraft,
  networkPassphrase: string,
): { doc: PolicyDoc; signerId: string } {
  assertSameNetwork(current, networkPassphrase);
  const { signers, rules, signerId } = mergeSessionRule(current.signers, current.rules, draft, networkPassphrase);
  const doc = rebuildDoc(current, signers, rules, networkPassphrase);
  // rebuildDoc may have applied the legacy owner→admin rename under us.
  return { doc, signerId: signerId === 'owner' && !doc.signers.some((s) => s.id === 'owner') ? 'admin' : signerId };
}

/** Merge `draft`'s session rule and its signer into a signer and rule list,
 *  without rebuilding the document (see {@link upsertSessionRule}). */
function mergeSessionRule(
  signers: readonly WireSigner[],
  rules: readonly WireRule[],
  draft: SessionDocDraft,
  networkPassphrase: string,
): { signers: WireSigner[]; rules: WireRule[]; signerId: string } {
  const template = draftToDoc(draft, networkPassphrase);
  const { signers: merged, signerId } = mergeSignerDecl(signers, template.signers[0]);
  const rule = {
    ...template.rules[0],
    principals: { type: 'all' as const, signers: [signerId] },
  };
  // SECURITY: the rule name is a dApp-supplied
  // `label`. A session grant must only ADD a rule or re-delegate an existing
  // session (a contract-scoped rule) — never overwrite a core admin rule
  // (self-admin or any-contract: the account's `admin`/anti-brick rule, or
  // any other non-session rule) by
  // reusing its name. The new session rule is always contract-scoped; refuse
  // when an existing rule with the same name is NOT.
  const existing = rules.find((r) => r.name === rule.name);
  if (existing && existing.scope.type !== 'contract') {
    throw new Error(
      `A core account rule named "${rule.name}" already exists; a session grant ` +
        `cannot replace it. Choose a different label.`,
    );
  }
  return {
    signers: merged,
    rules: existing ? rules.map((r) => (r.name === rule.name ? rule : r)) : [...rules, rule],
    signerId,
  };
}

/**
 * {@link upsertSessionRule} for each draft in order: one document carrying
 * every rule, so one `apply_doc` installs them all. Drafts naming the same
 * key share its signer declaration. The rules and signers are merged first
 * and the document rebuilt (pruned, migrated, validated) once. Throws when
 * two drafts name the same rule (the later would silently replace the
 * earlier).
 *
 * Precondition: `validateSessionDocDraft(draft, limits).ok` for each draft.
 */
export function upsertSessionRules(
  current: PolicyDoc,
  drafts: readonly SessionDocDraft[],
  networkPassphrase: string,
): PolicyDoc {
  const names = drafts.map((d) => d.name.trim());
  const repeated = names.find((n, i) => names.indexOf(n) !== i);
  if (repeated !== undefined) {
    throw new Error(`policy doc: two session grants name the rule "${repeated}"`);
  }
  assertSameNetwork(current, networkPassphrase);
  let signers: WireSigner[] = [...current.signers];
  let rules: WireRule[] = [...current.rules];
  for (const draft of drafts) {
    ({ signers, rules } = mergeSessionRule(signers, rules, draft, networkPassphrase));
  }
  return rebuildDoc(current, signers, rules, networkPassphrase);
}

// --- Shared doc-merge helpers ----------------------------------------------

type WireSigner = PolicyDoc['signers'][number];
type WireRule = PolicyDoc['rules'][number];

function assertSameNetwork(doc: PolicyDoc, networkPassphrase: string): void {
  if (doc.network !== undefined && doc.network !== networkPassphrase) {
    throw new Error(
      `policy doc: the applied document is bound to "${doc.network}" but this update targets "${networkPassphrase}"`,
    );
  }
}

/** Structural identity of a signer declaration (id excluded). */
function signerKeyOf(s: WireSigner): string {
  return 'address' in s ? `delegated:${s.address}` : `external:${s.verifier}:${s.key}`;
}

/** Merge one declaration into a signer list: reuse an existing declaration
 *  for the SAME key; on an id collision with a DIFFERENT key allocate
 *  "<id>-2", "<id>-3", …. */
function mergeSignerDecl(
  signers: readonly WireSigner[],
  decl: WireSigner,
): { signers: WireSigner[]; signerId: string } {
  const sameKey = signers.find((s) => signerKeyOf(s) === signerKeyOf(decl));
  if (sameKey !== undefined) return { signers: [...signers], signerId: sameKey.id };
  const taken = new Set(signers.map((s) => s.id));
  let signerId = decl.id;
  for (let n = 2; taken.has(signerId); n++) signerId = `${decl.id}-${n}`;
  return { signers: [...signers, { ...decl, id: signerId }], signerId };
}

/**
 * Legacy-id migration: early documents declared the founder signer as
 * `owner`; the naming convention is `admin` only (having both `owner` and
 * `admin` ids is confusing for new users). Guarded rename — applied only when `owner`
 * exists and no distinct `admin` signer does, so a rename can never merge
 * two different keys. Pure; every composed update flows through it (via
 * rebuildDoc), so the rename lands with the user's NEXT doc update and
 * shows up in the diff preview as the owner → admin signer change.
 *
 * It never touches a recovery member. Perch's controller hashes the whole
 * member, `replaceable` included (perch-js `configHash`), so renaming
 * `owner` there would be a reconfiguration: it ends any attempt in flight,
 * and `Protected` refuses it without the enrolled condition's approval. A
 * document whose recovery restores `owner` keeps the legacy id.
 */
export function renameLegacyOwner(doc: PolicyDoc): PolicyDoc {
  const hasOwner = doc.signers.some((s) => s.id === 'owner');
  const hasAdmin = doc.signers.some((s) => s.id === 'admin');
  if (!hasOwner || hasAdmin || doc.recovery?.replaceable.includes('owner')) return doc;
  return {
    ...doc,
    signers: doc.signers.map((s) => (s.id === 'owner' ? { ...s, id: 'admin' } : s)),
    rules: doc.rules.map((r) =>
      r.principals.type === 'self-authenticating'
        ? r
        : {
            ...r,
            principals: {
              ...r.principals,
              signers: r.principals.signers.map((id) => (id === 'owner' ? 'admin' : id)),
            },
          },
    ),
  };
}

/**
 * Why `next` can't be applied as a policy edit of `current` (the applied
 * document, or null before the first apply), or undefined when it can.
 * A different recovery `configHash` is a reconfiguration: it advances the
 * recovery epoch, ending any attempt in flight, and under `Protected` it
 * needs the enrolled condition's recorded approval. Only the recovery page
 * (`lib/recovery/settingsPage.ts`) collects that, so every other policy
 * write (admin keys, app grants, dApp requests) refuses such a document.
 */
export function recoveryEditProblem(current: PolicyDoc | null, next: PolicyDoc): string | undefined {
  const changed =
    current === null ? next.recovery !== undefined : perch.recoveryChange(current, next).kind !== 'none';
  return changed
    ? 'This update would change how your Nido recovers. Change recovery on the Recovery page (Security, then Recovery), which collects any approval it needs.'
    : undefined;
}

/** Why a post-quantum (hybrid) account takes no further admin key. */
export const HYBRID_ADMIN_NOTE =
  "This Nido is post-quantum: every admin rule needs its post-quantum key too, so another passkey can't be added as an admin yet.";

/**
 * Why `next` can't be applied over `current` on a hybrid account
 * (`isHybridDoc`), or undefined when it can: `next` adds a rule that
 * reaches the account itself (self-admin or any-contract) that the
 * post-quantum key does not co-sign, so one classical signature would hold
 * admin authority again. Rules for other contracts (app grants, session
 * keys) are not admin rules and pass.
 */
export function hybridEditProblem(current: PolicyDoc | null, next: PolicyDoc): string | undefined {
  if (!isHybridDoc(current)) return undefined;
  const classical = (doc: PolicyDoc) =>
    doc.rules.filter((r) => r.scope.type !== 'contract' && !isHybridRule(doc, r)).map((r) => r.name);
  const before = new Set(classical(current!));
  return classical(next).some((name) => !before.has(name)) ? HYBRID_ADMIN_NOTE : undefined;
}

/** Whether lost-key recovery can restore `rule`: one of its signers is a
 *  credential the recovery member declares replaceable. */
function recoveryRestores(rule: WireRule, replaceable: readonly string[]): boolean {
  return rule.principals.type !== 'self-authenticating' && rule.principals.signers.some((id) => replaceable.includes(id));
}

/** Drop declarations no rule references, migrate legacy ids, then
 *  re-validate through the schema so a malformed merge fails closed here,
 *  not at the compiler. */
function rebuildDoc(
  base: PolicyDoc,
  signers: readonly WireSigner[],
  rules: readonly WireRule[],
  networkPassphrase: string,
): PolicyDoc {
  // A recovery member's replaceable ids must stay declared, so they count as
  // referenced even when no rule names them.
  const referenced = new Set([
    ...rules.flatMap((r) => (r.principals.type === 'self-authenticating' ? [] : r.principals.signers)),
    ...(base.recovery?.replaceable ?? []),
  ]);
  return parsePolicyDoc(
    renameLegacyOwner({
      ...base,
      network: networkPassphrase,
      signers: signers.filter((s) => referenced.has(s.id)),
      rules,
    } as PolicyDoc),
  );
}

// --- Admin keys -------------------------------------------------------------

/** An ADMIN rule is the anti-brick shape: policy-free, cap-free admin
 *  authority, self-admin or any-contract (bare `all` principals, no
 *  functions, no args, no cap, no expiry — full account authority for its
 *  signer). Perch's rule-eval `is_admin_rule` accepts both shapes. */
export function isAdminRule(rule: WireRule): boolean {
  return (
    (rule.scope.type === 'self-admin' || rule.scope.type === 'any-contract') &&
    rule.principals.type === 'all' &&
    rule.functions === undefined &&
    rule.args === undefined &&
    rule.cap === undefined &&
    rule['not-after-ledger'] === undefined
  );
}

/** The document's admin rules, in doc order. */
export function adminRules(doc: PolicyDoc): WireRule[] {
  return doc.rules.filter(isAdminRule);
}

/** The shape `doc`'s admin rules take: its first admin rule's, so an
 *  account keeps the shape its constructor gave it (no migration).
 *  `self-admin` when it has none. */
export function docAdminScope(doc: PolicyDoc): AdminScope {
  return adminRules(doc)[0]?.scope.type === 'any-contract' ? 'any-contract' : 'self-admin';
}

/** Next free "admin-N" slot (N ≥ 2 — the founder's ids are `owner` /
 *  `admin`), free as BOTH a rule name and a signer id, so by default the
 *  added admin's rule name mirrors its signer id. */
export function nextAdminRuleName(doc: PolicyDoc): string {
  const taken = new Set([...doc.rules.map((r) => r.name), ...doc.signers.map((s) => s.id)]);
  for (let n = 2; ; n++) {
    if (!taken.has(`admin-${n}`)) return `admin-${n}`;
  }
}

/** The new admin signer: a passkey (WebAuthn ceremony or pasted key) or a
 *  delegated address. */
export interface AdminKeyDraft {
  /** Rule name for the new admin rule. */
  name: string;
  signer:
    | { kind: 'passkey'; verifier: string; publicKeyHex: string }
    | { kind: 'delegated'; address: string };
}

export function validateAdminKeyDraft(draft: AdminKeyDraft, base: PolicyDoc, limits: DocLimits): DocValidationResult {
  if (isHybridDoc(base)) return { ok: false, errors: [HYBRID_ADMIN_NOTE] };
  const errors: string[] = [];

  const name = draft.name.trim();
  const nameProblem = ruleNameProblem(name, limits);
  if (name.length === 0) errors.push('Give the admin rule a name.');
  else if (nameProblem !== undefined) {
    errors.push(nameProblem);
  } else if (base.rules.some((r) => r.name === name)) {
    // Never silently REPLACE an existing rule from the admin form — a
    // colliding name must be an explicit error, not a surprise overwrite.
    errors.push(`The document already has a rule named "${name}" — pick another name.`);
  }

  if (draft.signer.kind === 'delegated') {
    if (!isStellarAddress(draft.signer.address.trim())) {
      errors.push('Admin key is not a valid C- or G-address.');
    }
  } else {
    if (!isContractAddress(draft.signer.verifier.trim())) {
      errors.push('Verifier is not a valid C-address.');
    }
    if (!/^[0-9a-fA-F]{2,512}$/.test(draft.signer.publicKeyHex.trim()) || draft.signer.publicKeyHex.trim().length % 2 !== 0) {
      errors.push('Public key is not valid hex.');
    }
  }

  // Refuse enrolling a key that already holds admin authority.
  // The account's limits: each admin key adds a rule, and a key not yet
  // declared adds a signer.
  if (base.rules.length >= limits.maxRules) {
    errors.push(`This Nido already has ${limits.maxRules} rules, the most an account holds. Remove an admin key or an app grant first.`);
  }
  if (errors.length === 0) {
    const decl = adminDraftToDecl(draft, 'probe');
    const existing = base.signers.find((s) => signerKeyOf(s) === signerKeyOf(decl));
    if (existing === undefined && base.signers.length >= limits.maxSigners) {
      errors.push(`This Nido already holds ${limits.maxSigners} keys (passkeys, devices, and app keys together), the most an account holds. Remove one first.`);
    }
    if (
      existing !== undefined &&
      adminRules(base).some(
        (r) => r.principals.type !== 'self-authenticating' && r.principals.signers.includes(existing.id),
      )
    ) {
      errors.push('This key is already an admin on the account.');
    }
  }

  return { ok: errors.length === 0, errors };
}

function adminDraftToDecl(draft: AdminKeyDraft, id: string): WireSigner {
  return draft.signer.kind === 'delegated'
    ? { id, address: draft.signer.address.trim() }
    : perch.withVerifierName({
        id,
        verifier: draft.signer.verifier.trim(),
        key: draft.signer.publicKeyHex.trim().toLowerCase(),
      });
}

/**
 * Add an admin key: the signer declaration plus its own policy-free admin
 * rule, in the shape the document's admin rules already take
 * ({@link docAdminScope}: any-contract on an account whose constructor
 * installed it, self-admin on an older one) (each admin key gets its OWN
 * rule — `all` principals are N-of-N, so sharing one rule would require
 * both keys to co-sign).
 * Precondition: `validateAdminKeyDraft(draft, base, limits).ok`. Throws on a
 * hybrid account, whose admin rules each need the post-quantum key too
 * (`hybridEditProblem`).
 */
export function addAdminKey(
  base: PolicyDoc,
  draft: AdminKeyDraft,
  networkPassphrase: string,
): { doc: PolicyDoc; signerId: string } {
  assertSameNetwork(base, networkPassphrase);
  // Naming convention: the founder keeps `owner`; added
  // admins are `admin-2`, `admin-3`, … — never a bare `admin` id colliding
  // with the founder's rule name. mergeSignerDecl still reuses an existing
  // declaration when the KEY already exists.
  const { signers, signerId } = mergeSignerDecl(
    base.signers,
    adminDraftToDecl(draft, nextAdminRuleName(base)),
  );
  const rule: WireRule = {
    name: draft.name.trim(),
    scope: { type: docAdminScope(base) },
    principals: { type: 'all', signers: [signerId] },
  };
  const doc = rebuildDoc(base, signers, [...base.rules, rule], networkPassphrase);
  const hybridProblem = hybridEditProblem(base, doc);
  if (hybridProblem !== undefined) throw new Error(hybridProblem);
  // rebuildDoc may have applied the legacy owner→admin rename under us.
  return {
    doc,
    signerId: signerId === 'owner' && !doc.signers.some((s) => s.id === 'owner') ? 'admin' : signerId,
  };
}

/**
 * Remove an admin rule (and prune its signer if nothing else references
 * it). Refuses to remove the LAST admin rule — the contract's
 * `DocAdminLockout` anti-brick check would reject the document anyway, so
 * the refusal surfaces here with a human-readable reason instead of a
 * failed simulation.
 *
 * Also refuses to remove the last admin rule that lost-key recovery can
 * restore. The recovery member's replaceable signers stay declared, so the
 * document would still compile, but a recovery would then replace a key no
 * rule uses and hand back no admin access. Changing which keys recovery
 * restores is a reconfiguration, done on the recovery page.
 */
export function removeAdminRule(
  base: PolicyDoc,
  ruleName: string,
  networkPassphrase: string,
): PolicyDoc {
  assertSameNetwork(base, networkPassphrase);
  const target = base.rules.find((r) => r.name === ruleName);
  if (target === undefined) {
    throw new Error(`policy doc: no rule named "${ruleName}"`);
  }
  if (!isAdminRule(target)) {
    throw new Error(`policy doc: rule "${ruleName}" is not an admin rule`);
  }
  if (adminRules(base).length <= 1) {
    throw new Error(
      'policy doc: cannot remove the last admin key — the account would have no admin authority (the contract refuses such documents)',
    );
  }
  const replaceable = base.recovery?.replaceable ?? [];
  if (
    recoveryRestores(target, replaceable) &&
    !adminRules(base).some((r) => r.name !== ruleName && recoveryRestores(r, replaceable))
  ) {
    throw new Error(
      `policy doc: cannot remove "${ruleName}" — it is the last admin key your recovery can restore. Change which keys recovery restores on the Recovery page first.`,
    );
  }
  return rebuildDoc(
    base,
    base.signers,
    base.rules.filter((r) => r.name !== ruleName),
    networkPassphrase,
  );
}

