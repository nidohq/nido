/**
 * The account document that enrols an ML-DSA key on a Perch 0.6.0 account.
 *
 * A fresh account from the factory has one rule, `admin` (self-admin), whose
 * only signer is the passkey, and no applied document. `apply_doc` replaces
 * the account's rules with a document's, so the document keeps that rule and
 * adds a second self-admin rule, `pq-backstop`, whose only signer is the
 * ML-DSA key: either rule alone administers the account. It is the backstop
 * shape of the earlier research (nido-mldsa-signer report §2).
 *
 * Both signers name their verifier from the stack's verifiers registry
 * (`verifier-name`), which a 0.6.0 account requires of an account document:
 * the account's compiler resolves each name on chain and refuses the
 * document unless it is the signer's `verifier`.
 */

import { bytesToHex } from "@noble/hashes/utils.js";
import { canonicalJson, checkVerifiers, docHash, parsePolicyDoc, type PolicyDoc } from "@stellar-registry/perch-v05";
import type { TestStack } from "../testStack";

export const ADMIN_RULE = "admin";
export const PQ_RULE = "pq-backstop";
export const PASSKEY_SIGNER = "passkey";
export const PQ_SIGNER = "mldsa";

export interface BackstopDocInput {
  stack: Pick<TestStack, "network" | "webauthnVerifier" | "webauthnVerifierName" | "mldsaVerifier" | "mldsaVerifierName">;
  /** The passkey's key as the factory installed it: the 65-byte SEC1 point. */
  passkeyKey: Uint8Array;
  /** `sha256` of the ML-DSA-65 public key. */
  mldsaCommitment: Uint8Array;
}

export function backstopDoc(input: BackstopDocInput): PolicyDoc {
  if (input.passkeyKey.length !== 65) throw new Error("the passkey key is a 65-byte SEC1 point");
  if (input.mldsaCommitment.length !== 32) throw new Error("the ML-DSA key commitment is 32 bytes");
  const { stack } = input;
  const doc = parsePolicyDoc({
    version: 1,
    network: stack.network,
    signers: [
      {
        id: PASSKEY_SIGNER,
        verifier: stack.webauthnVerifier,
        "verifier-name": stack.webauthnVerifierName,
        key: bytesToHex(input.passkeyKey),
      },
      {
        id: PQ_SIGNER,
        verifier: stack.mldsaVerifier,
        "verifier-name": stack.mldsaVerifierName,
        key: bytesToHex(input.mldsaCommitment),
      },
    ],
    rules: [
      { name: ADMIN_RULE, scope: { type: "self-admin" }, principals: { type: "all", signers: [PASSKEY_SIGNER] } },
      { name: PQ_RULE, scope: { type: "self-admin" }, principals: { type: "all", signers: [PQ_SIGNER] } },
    ],
  });
  checkVerifiers(doc);
  return doc;
}

/** The bytes `apply_doc` takes, and their `doc_hash`. */
export function docBytes(doc: PolicyDoc): { canonical: Uint8Array; hash: string } {
  return { canonical: new TextEncoder().encode(canonicalJson(doc)), hash: docHash(doc) };
}
