/**
 * What a dApp asks this account to authorize, decoded for review.
 *
 * A Soroban authorization is a tree: the call the account approves plus every
 * sub-call it approves on the way down (a router's `swap` authorizing a
 * token's `transfer`, say). Reviewing only the transaction's top-level call
 * hides the rest, so both dApp paths through /sign/ — a transaction, and a
 * bare authorization entry — render the account's whole tree from here and
 * refuse what no dApp may ask for:
 *
 *  - a call on the account itself (`apply_doc`, `execute`, `schedule_upgrade`,
 *    …). Those change who controls the account or move its funds through its
 *    own entry points; Nido's own pages build them, never a dApp;
 *  - a contract deployment in the account's name, which the review can't show.
 *
 * A bare authorization entry gets three more checks before anyone is asked to
 * sign it: it must be a Soroban authorization preimage (the classic one, or
 * CAP-71's address-bound one naming this account), for this wallet's
 * network, expiring soon. The passkey signs it under the account's admin
 * rule, so it is as strong as a transaction and outlives the page.
 */

import { Address, xdr } from "@stellar/stellar-sdk";
import { sha256 } from "@noble/hashes/sha2.js";
import { credentialAddress } from "@nidohq/passkey-sdk";
import { describeInvokeContract, type OpSummary } from "../transfer/txSummary.js";
import { renderInvokeCall } from "../transfer/review.js";
import { esc } from "../html.js";
import { shortAddr } from "../address.js";
import { carriesProofDomain, isProofInvocation } from "../registry/ownershipProof.js";

/** Why a dApp's request is refused for carrying an ownership proof's shape
 *  (lib/registry/ownershipProof.ts): a call of `execute` on the proof's
 *  nowhere-contract, for any account, at any depth. Only an account's own
 *  /sign/prove/ page builds one. */
export function proofShapeProblem(inv: xdr.SorobanAuthorizedInvocation): string | undefined {
  return isProofInvocation(inv) ? PROOF_REFUSAL : undefined;
}

/** Why a dApp's message is refused for carrying the ownership proof domain. */
export function proofMessageProblem(message: string): string | undefined {
  return carriesProofDomain(message) ? PROOF_REFUSAL : undefined;
}

const PROOF_REFUSAL =
  "This request is shaped like a Nido ownership proof, which only Nido's own pages make. Nido refuses it.";

/** The longest a dApp-requested authorization entry may stay valid: about an
 *  hour of ledgers. Long enough to assemble and submit a transaction, short
 *  enough that a signature handed to a dApp doesn't linger. */
export const AUTH_ENTRY_MAX_LIFETIME_LEDGERS = 720;

export type AuthCall = OpSummary | { kind: "create-contract" };

export interface AuthNode {
  call: AuthCall;
  /** The invoked contract, or null for a deployment. */
  contract: string | null;
  children: AuthNode[];
}

/** Decode an authorized invocation and its sub-invocations. */
export function describeAuthTree(
  inv: xdr.SorobanAuthorizedInvocation,
  account: string,
  nameRegistry?: string,
): AuthNode {
  const fn = inv.function;
  const children = inv.subInvocations.map((sub) => describeAuthTree(sub, account, nameRegistry));
  if (fn.type === "sorobanAuthorizedFunctionTypeContractFn") {
    const ic = fn.contractFn;
    return {
      call: describeInvokeContract(ic, account, nameRegistry),
      contract: Address.fromScAddress(ic.contractAddress).toString(),
      children,
    };
  }
  return { call: { kind: "create-contract" }, contract: null, children };
}

function flatten(node: AuthNode): AuthNode[] {
  return [node, ...node.children.flatMap(flatten)];
}

/**
 * The transaction's operations minus the unrecognized calls `tree` already
 * shows, so /sign/ lists each call once: the tree is what the passkey signs.
 * A call matches only on its exact XDR, never on its shortened display text.
 * Recognized operations (transfers, name registrations, rule changes) and
 * classic ones always stay, since the tree shows them less fully or not at all.
 */
export function opsOutsideTree(ops: OpSummary[], tree: AuthNode): OpSummary[] {
  const shown = new Set(flatten(tree).flatMap((n) => (n.call.kind === "invoke" ? [n.call.callXdr] : [])));
  return ops.filter((op) => op.kind !== "invoke" || !shown.has(op.callXdr));
}

/**
 * The contract calls an authorized invocation hands the account's
 * `__check_auth`, one per context in the host's order: the root, then each
 * sub-invocation depth first. An AuthPayload names one rule per context in
 * this order. Throws on a deployment, which the review refuses first.
 */
export function authContexts(inv: xdr.SorobanAuthorizedInvocation): { contract: string; function: string }[] {
  const fn = inv.function;
  if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn") {
    throw new Error("A contract deployment has no rule to sign it under.");
  }
  return [
    {
      contract: Address.fromScAddress(fn.contractFn.contractAddress).toString(),
      function: fn.contractFn.functionName.toString(),
    },
    ...inv.subInvocations.flatMap(authContexts),
  ];
}

function callName(node: AuthNode): string {
  const c = node.call;
  if (c.kind === "invoke") return c.fn;
  if (c.kind === "transfer") return "execute";
  return c.kind;
}

/**
 * Why this tree is refused, or undefined when a dApp may ask for it. See the
 * module comment for the two refusals.
 */
export function authTreeProblem(tree: AuthNode, account: string): string | undefined {
  const nodes = flatten(tree);
  const self = nodes.find((n) => n.contract === account);
  if (self) {
    return (
      `This request would have your account call its own "${callName(self)}" ` +
      `function, which can change who controls it or move its funds. Only ` +
      `Nido's own pages may ask for that, so Nido refuses it.`
    );
  }
  if (nodes.some((n) => n.call.kind === "create-contract")) {
    return (
      "This request would deploy a contract in your account's name. Nido " +
      "can't show what that contract does, so it refuses the request."
    );
  }
  return undefined;
}

function callLine(node: AuthNode): string {
  const c = node.call;
  switch (c.kind) {
    case "transfer":
      return `Moves <code class="mono">${esc(c.amount.toString())}</code> (smallest units) of token <code class="mono">${esc(shortAddr(c.token))}</code> from <code class="mono">${esc(shortAddr(c.from))}</code> to <code class="mono">${esc(shortAddr(c.to))}</code>`;
    case "name-register":
      return `Registers the name <code class="mono">${esc(c.name)}</code>`;
    case "invoke":
      return renderInvokeCall(c);
    case "create-contract":
      return "Deploys a contract";
    case "session-grant":
    case "session-revoke":
      return `Changes this account's rules (<code class="mono">${esc(c.kind)}</code>)`;
    case "other":
      return `<code class="mono">${esc(c.type)}</code>`;
  }
}

function nodeHtml(node: AuthNode): string {
  const kids = node.children.length
    ? `<ul style="margin:6px 0 0;padding-left:18px;">${node.children.map(nodeHtml).join("")}</ul>`
    : "";
  return `<li style="margin:6px 0;font-size:13px;line-height:1.5;">${callLine(node)}${kids}</li>`;
}

/**
 * The review card for an account's authorization tree. Every decoded field is
 * escaped: the tree comes from a dApp's XDR or its simulation.
 */
export function renderAuthTree(tree: AuthNode, consequence: string): string {
  return `<div class="card" style="padding:13px 16px;margin-top:10px;">
    <div class="mut" style="font-size:12px;font-weight:700;letter-spacing:.02em;text-transform:uppercase;">What your account authorizes</div>
    <ul style="margin:6px 0 0;padding-left:18px;">${nodeHtml(tree)}</ul>
    <p class="mut" style="font-size:12px;line-height:1.5;margin:10px 0 0;">${esc(consequence)}</p>
  </div>`;
}

/** The sentence under a transaction's tree. */
export const TX_AUTH_CONSEQUENCE =
  "Your passkey approves exactly these calls, for this transaction only. " +
  "Anything not listed here is not authorized.";

/** The sentence under a bare authorization entry's tree. */
export function authEntryConsequence(expirationLedger: number): string {
  return (
    "Your passkey signs this under your account's admin rule. Whoever holds " +
    `the signature can make exactly these calls as your account until ledger ` +
    `${expirationLedger}, in any transaction they choose.`
  );
}

export interface AuthEntryReview {
  expirationLedger: number;
  tree: AuthNode;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * Decode and check a dApp's `kind=authEntry` payload (base64
 * `HashIdPreimage`) for `account` on `networkPassphrase`, before any ledger
 * is known. Refuses anything but a Soroban authorization preimage for this
 * network whose tree a dApp may ask for: the classic one
 * (`envelopeTypeSorobanAuthorization`), or CAP-71's address-bound one
 * (`envelopeTypeSorobanAuthorizationWithAddress`, what simulation records as
 * `addressV2` credentials) when the address it binds is `account`. Both are
 * hashed as they are, so the signature matches the entry's own credentials.
 */
export function reviewAuthEntry(
  authEntryXdr: string,
  account: string,
  networkPassphrase: string,
  nameRegistry?: string,
): { ok: true; review: AuthEntryReview } | { ok: false; reason: string } {
  let preimage: xdr.HashIdPreimage;
  try {
    preimage = xdr.HashIdPreimage.fromXdr(authEntryXdr, "base64");
  } catch {
    return { ok: false, reason: "This isn't a readable authorization entry." };
  }
  let auth: xdr.HashIdPreimageSorobanAuthorization | xdr.HashIdPreimageSorobanAuthorizationWithAddress;
  if (preimage.type === "envelopeTypeSorobanAuthorization") {
    auth = preimage.sorobanAuthorization;
  } else if (preimage.type === "envelopeTypeSorobanAuthorizationWithAddress") {
    // CAP-71's preimage also binds the authorizing address: it must be this
    // account, or the signature would be for an entry of someone else's.
    const bound = preimage.sorobanAuthorizationWithAddress;
    auth = bound;
    if (scAddressString(bound.address) !== account) {
      return {
        ok: false,
        reason: "This authorization is for a different account than this one, so Nido won't sign it.",
      };
    }
  } else {
    return { ok: false, reason: "This isn't a Soroban authorization entry, so Nido won't sign it." };
  }
  const expected = sha256(new TextEncoder().encode(networkPassphrase));
  if (!bytesEqual(auth.networkId.toBytes(), expected)) {
    return {
      ok: false,
      reason: "This authorization is for a different Stellar network than this wallet, so Nido won't sign it.",
    };
  }
  const shape = proofShapeProblem(auth.invocation);
  if (shape) return { ok: false, reason: shape };
  const tree = describeAuthTree(auth.invocation, account, nameRegistry);
  const problem = authTreeProblem(tree, account);
  if (problem) return { ok: false, reason: problem };
  return { ok: true, review: { expirationLedger: auth.signatureExpirationLedger, tree } };
}

/** `address` as a strkey, or null for a kind that can't be one. */
function scAddressString(address: xdr.ScAddress): string | null {
  try {
    return Address.fromScAddress(address).toString();
  } catch {
    return null;
  }
}

/** Why an authorization entry's expiry is refused at `latestLedger`. */
export function authEntryExpiryProblem(expirationLedger: number, latestLedger: number): string | undefined {
  if (expirationLedger <= latestLedger) return "This authorization has already expired.";
  if (expirationLedger - latestLedger > AUTH_ENTRY_MAX_LIFETIME_LEDGERS) {
    return (
      `This authorization would stay valid until ledger ${expirationLedger}, ` +
      `more than ${AUTH_ENTRY_MAX_LIFETIME_LEDGERS} ledgers (about an hour) from now. ` +
      "Ask the app for one that expires sooner."
    );
  }
  return undefined;
}

/**
 * The authorization entry a transaction asks this account to sign: the first
 * entry, which is the one the signer fills in. Refused unless it is this
 * account's own address credential.
 */
export function accountAuthEntry(
  entries: readonly xdr.SorobanAuthorizationEntry[],
  account: string,
): xdr.SorobanAuthorizationEntry {
  const entry = entries[0];
  // `address` or `addressV2` credentials: simulation records CAP-71's v2 on
  // networks that default to it, and the signer handles both.
  const address = entry ? credentialAddress(entry) : null;
  if (!address || Address.fromScAddress(address).toString() !== account) {
    throw new Error("This transaction doesn't ask this account to authorize anything Nido can sign.");
  }
  return entry;
}
