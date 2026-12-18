/**
 * Building perch PolicyDocs with nido conventions.
 *
 * Thin layer over `@stellar-registry/perch`'s request/builder surface:
 * WebAuthn passkey signers become `external(<webauthn verifier>, <pubkey>)`
 * declarations, delegated session keys become `delegated(G…)` (CAP-0071 —
 * the host authenticates the address inside the account's own auth entry).
 *
 * The raw perch builder (`policy()`, `external()`, `delegated()`, arg
 * predicates) is re-exported from this module's barrel for documents these
 * helpers don't cover.
 */

import { delegated, external, named, policy, requestToPolicyDoc } from '@stellar-registry/perch';
import type {
  Permission,
  PolicyDoc,
  SignerDecl,
  SignerSpec,
} from '@stellar-registry/perch';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { LoweredCap } from './types.js';
import { withVerifierName } from '../perch/deployment.js';

/** A signer under nido conventions, converted to a perch `SignerDecl` by
 *  {@link buildPolicyDoc}. */
export type NidoSigner =
  | {
      id: string;
      kind: 'passkey';
      /** WebAuthn verifier contract address (resolve via
       *  `fetchRegistryAddress('verifier')`). */
      verifier: string;
      /** SEC1 uncompressed P-256 public key (65 bytes) or its hex. */
      publicKey: Uint8Array | string;
    }
  | {
      id: string;
      kind: 'delegated';
      /** G… account or C… contract strkey, host-authenticated (CAP-0071). */
      address: string;
    };

function toSignerDecl(s: NidoSigner): SignerDecl {
  if (s.kind === 'passkey') {
    const key = typeof s.publicKey === 'string' ? s.publicKey : bytesToHex(s.publicKey);
    // A shipped deployment's WebAuthn verifier carries its perch/verifiers
    // name (stellar-registry/perch#68).
    return withVerifierName({ id: s.id, verifier: s.verifier, key });
  }
  return { id: s.id, address: s.address };
}

/**
 * Build a validated PolicyDoc from nido signers plus perch permissions
 * (each permission becomes one rule; `cap` is supported — see
 * `@stellar-registry/perch`'s `Permission`). Throws on any schema violation,
 * fail-closed.
 */
export function buildPolicyDoc(req: {
  network?: string;
  signers: NidoSigner[];
  permissions: Permission[];
}): PolicyDoc {
  return requestToPolicyDoc({
    ...(req.network !== undefined ? { network: req.network } : {}),
    signers: req.signers.map(toSignerDecl),
    permissions: req.permissions,
  });
}

/**
 * The two shapes of an account's admin rule (Perch `docs/account-interface.md`,
 * "Constructor"): `self-admin`, scoped to the account itself, which every
 * account built before Perch account interface 5 installs; and
 * `any-contract`, every contract but the account's recovery contracts (the
 * account included), which the constructor installs from interface 5 on.
 * Both are full owner authority. An account keeps the shape it has: Nido
 * never migrates one to the other.
 */
export type AdminScope = 'self-admin' | 'any-contract';

/**
 * The admin-rule shape of an installed rule scoped to `contract` (null for
 * OZ's `Default`, a rule scoped to no one contract) on `account`:
 * `any-contract` for a `Default` rule, `self-admin` for one scoped to the
 * account itself, and undefined for a rule scoped to another contract,
 * which is no admin rule.
 */
export function installedAdminScope(contract: string | null, account: string): AdminScope | undefined {
  if (contract === null) return 'any-contract';
  return contract === account ? 'self-admin' : undefined;
}

function toSignerSpec(s: NidoSigner): SignerSpec {
  if (s.kind === 'delegated') return delegated(s.address);
  const decl = toSignerDecl(s) as { verifier: string; 'verifier-name'?: string; key: string };
  return decl['verifier-name'] === undefined
    ? external(decl.verifier, decl.key)
    : named(decl['verifier-name'], decl.verifier, decl.key);
}

/**
 * An account document holding one admin rule `name` (default `admin`), its
 * one signer `signer`, in the admin shape `scope`. Built with perch's
 * builder, since perch's request surface (`requestToPolicyDoc`, behind
 * {@link buildPolicyDoc}) has no any-contract permission. Throws on any
 * schema violation, fail-closed.
 */
export function adminDoc(opts: {
  network?: string;
  signer: NidoSigner;
  scope: AdminScope;
  name?: string;
}): PolicyDoc {
  const b = policy();
  if (opts.network !== undefined) b.network(opts.network);
  b.signer(opts.signer.id, toSignerSpec(opts.signer));
  b.rule(opts.name ?? 'admin', (r) =>
    (opts.scope === 'any-contract' ? r.anyContract() : r.selfAdmin()).signedBy(opts.signer.id),
  );
  return b.build();
}

/**
 * The v1 template: a scoped session key — one delegated signer restricted to
 * one contract's named functions, with an expiry, optionally composed with a
 * cumulative spending cap (which lowers onto the stock spending-limit policy
 * as a sibling of the interpreter on the same context rule).
 */
export interface ScopedSessionKeyDocOptions {
  /** The delegated session key (G… account strkey). */
  sessionAddress: string;
  /** The one contract the key may call. */
  targetContract: string;
  /** Allowed function names on that contract; omit for "any function". */
  functions?: string[];
  /** First ledger at/after which the permission stops (exclusive bound). */
  notAfterLedger?: number;
  /** Cumulative spending cap over a rolling window. */
  cap?: LoweredCap;
  /** Network passphrase to bind the doc to. */
  network?: string;
  /** Rule name (defaults to "session"). */
  name?: string;
  /** Signer id in the doc (defaults to "session"). */
  signerId?: string;
  /**
   * The smart account this doc will be applied to. When set, a `targetContract`
   * equal to it is refused: a session scoped to the account's OWN contract is
   * not a scoped app session but full account authority (execute as the
   * account, apply_doc, upgrade). Self-authority must be spelled explicitly
   * (an admin rule), never minted through this session-key template.
   */
  account?: string;
}

/** Build the v1 scoped-session-key document. */
export function scopedSessionKeyDoc(opts: ScopedSessionKeyDocOptions): PolicyDoc {
  if (opts.account !== undefined && opts.targetContract === opts.account) {
    throw new Error(
      'scopedSessionKeyDoc: refusing a session scoped to the account itself — ' +
        'that confers full account authority, not a scoped app session.',
    );
  }
  const signerId = opts.signerId ?? 'session';
  return buildPolicyDoc({
    ...(opts.network !== undefined ? { network: opts.network } : {}),
    signers: [{ id: signerId, kind: 'delegated', address: opts.sessionAddress }],
    permissions: [
      {
        name: opts.name ?? 'session',
        on: { contract: opts.targetContract },
        by: [signerId],
        ...(opts.functions !== undefined ? { functions: opts.functions } : {}),
        ...(opts.notAfterLedger !== undefined ? { until: opts.notAfterLedger } : {}),
        ...(opts.cap !== undefined
          ? {
              cap: {
                limit: opts.cap.limitStroops.toString(),
                'period-ledgers': opts.cap.periodLedgers,
              },
            }
          : {}),
      },
    ],
  });
}
