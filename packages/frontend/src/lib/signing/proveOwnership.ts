// The account sign page's half of an ownership proof (pages/sign/prove/,
// lib/registry/ownershipProof.ts). The apex sends only a challenge's nonce
// and expiry; this page builds the proof's payload from them, its own address
// and this build's network, has the passkey sign it under the proof domain,
// and returns the signed entry to the apex's /prove/ page. It is a first-party
// request: nothing in it comes from a dApp, and it returns only to this
// account's own apex.
//
// On a device that holds no passkey record for the account, the ceremony is
// discoverable, and a passkey that signs for the account's first rule is
// saved here as `adoptPasskey.ts` would save it, so the one approval also
// sets up this device to sign for the account.
//
// Pure over its dependencies, so the tests run it without a browser.

import { checkAssertionContext, identifyAssertionSigner, type PasskeySignature } from "@nidohq/passkey-sdk";
import {
  buildProofEntry,
  PROOF_MAX_LIFETIME_LEDGERS,
  PROOF_RULE_ID,
  proofChallenge,
  proofPreimage,
  type ProofSigner,
} from "../registry/ownershipProof";

export interface ProveRequest {
  nonceHex: string;
  expirationLedger: number;
}

export interface ProveSignDeps {
  account: string;
  networkPassphrase: string;
  /** This page: its hostname (the rpId) and origin. */
  page: { rpId: string; origin: string };
  latestLedger(): Promise<number>;
  /** The passkey signers of the account's first rule. */
  ruleSigners(account: string): Promise<ProofSigner[]>;
  /** This origin's passkey record for the account, if it holds one. */
  stored(): { credentialId: Uint8Array; publicKey: Uint8Array } | null;
  /** One WebAuthn ceremony over `challenge`: scoped to `credentialId`, or
   *  discoverable without one. */
  getAssertion(challenge: Uint8Array, credentialId?: Uint8Array): Promise<{ credentialId: Uint8Array; signature: PasskeySignature }>;
  save(account: string, credentialId: Uint8Array, publicKey: Uint8Array): void;
}

export type ProveSignResult = { ok: true; entryXdr: Uint8Array } | { ok: false; message: string };

/** Why a request expiring at `expirationLedger` is refused at `latestLedger`. */
export function proveExpiryProblem(expirationLedger: number, latestLedger: number): string | undefined {
  if (expirationLedger <= latestLedger) return "This request has expired. Start again from the Nido home page.";
  if (expirationLedger - latestLedger > PROOF_MAX_LIFETIME_LEDGERS) {
    return "This request would stay valid for longer than a few minutes, so Nido won't sign it.";
  }
  return undefined;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** Sign the proof for `req`. Never throws for a refusal: a cancelled
 *  ceremony or a failed read rejects. */
export async function signOwnershipProof(deps: ProveSignDeps, req: ProveRequest): Promise<ProveSignResult> {
  const expiry = proveExpiryProblem(req.expirationLedger, await deps.latestLedger());
  if (expiry) return { ok: false, message: expiry };
  const signers = await deps.ruleSigners(deps.account);
  if (signers.length === 0) {
    return { ok: false, message: "This Nido's first rule has no passkey, so a passkey can't show you hold it." };
  }

  const challenge = proofChallenge(proofPreimage(deps.networkPassphrase, deps.account, req.nonceHex, req.expirationLedger));
  const stored = deps.stored();
  const { credentialId, signature } = await deps.getAssertion(challenge, stored?.credentialId);

  const context = await checkAssertionContext(signature, { challenge, ...deps.page });
  if (!context.ok) return { ok: false, message: `That passkey couldn't be checked (${context.detail}).` };
  const index = await identifyAssertionSigner(
    signature,
    signers.map((s) => s.publicKey),
  );
  if (index === null) {
    return {
      ok: false,
      message:
        "That passkey isn't on this Nido's first rule, so it can't add the Nido here. A Nido recovered to a " +
        "new passkey can't be added this way yet. If you no longer have its passkey on any device, " +
        'recover access from Security → "Lost it? Recover".',
    };
  }
  const signer = signers[index]!;
  if (!stored || !sameBytes(stored.publicKey, signer.publicKey)) deps.save(deps.account, credentialId, signer.publicKey);

  return {
    ok: true,
    entryXdr: buildProofEntry({
      account: deps.account,
      nonceHex: req.nonceHex,
      expirationLedger: req.expirationLedger,
      signer,
      signature,
    }),
  };
}

/** The first rule's External signers under `webauthnVerifier`, from the
 *  account's `configuration()`. */
export function firstRuleSigners(
  rules: { id: number; signers: ({ kind: "external"; verifier: string; key: Uint8Array } | { kind: "delegated" })[] }[],
  webauthnVerifier: string | undefined,
): ProofSigner[] {
  const rule = rules.find((r) => r.id === PROOF_RULE_ID);
  if (!rule || !webauthnVerifier) return [];
  return rule.signers.flatMap((s) =>
    s.kind === "external" && s.verifier === webauthnVerifier ? [{ verifier: s.verifier, publicKey: s.key }] : [],
  );
}
