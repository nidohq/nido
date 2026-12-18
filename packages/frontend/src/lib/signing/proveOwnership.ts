// The account sign page's half of an ownership proof (pages/sign/prove/,
// lib/registry/ownershipProof.ts). The apex sends only a challenge's nonce
// and expiry; this page builds the proof's payload from them, its own address
// and this build's network, has the passkey sign it under the proof domain,
// and returns the signed entry to the apex's /prove/ page. It is a first-party
// request: nothing in it comes from a dApp, and it returns only to this
// account's own apex.
//
// On a device that holds no passkey record for the account, the ceremony is
// discoverable, and a passkey that signs for one of the account's admin rules is
// saved here as `adoptPasskey.ts` would save it, so the one approval also
// sets up this device to sign for the account.
//
// Pure over its dependencies, so the tests run it without a browser.

import { checkAssertionContext, identifyAssertionSigner, type PasskeySignature } from "@nidohq/passkey-sdk";
import {
  buildProofEntry,
  PROOF_MAX_LIFETIME_LEDGERS,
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
  /** The passkey signers of the account's admin rules at `latestLedger`,
   *  each with its rule's id. */
  ruleSigners(account: string, latestLedger: number): Promise<ProofSigner[]>;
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

/** What a proof needs read before its ceremony: the signers it may name. */
export interface PreparedProof {
  signers: ProofSigner[];
}

/**
 * The reads a proof needs, made when the page loads: the request must not be
 * expired or long-lived, and the account must have passkey signers to name.
 * The person's click then starts the ceremony at once
 * ({@link signPreparedProof}), inside the click's user activation.
 */
export async function prepareOwnershipProof(
  deps: Pick<ProveSignDeps, "account" | "latestLedger" | "ruleSigners">,
  req: ProveRequest,
): Promise<{ ok: true; prepared: PreparedProof } | { ok: false; message: string }> {
  const latest = await deps.latestLedger();
  const expiry = proveExpiryProblem(req.expirationLedger, latest);
  if (expiry) return { ok: false, message: expiry };
  const signers = await deps.ruleSigners(deps.account, latest);
  if (signers.length === 0) {
    return { ok: false, message: "This Nido's admin rule has no passkey, so a passkey can't show you hold it." };
  }
  return { ok: true, prepared: { signers } };
}

/** Sign the proof for `req`, reads and ceremony in one. Never throws for a
 *  refusal: a cancelled ceremony or a failed read rejects. */
export async function signOwnershipProof(deps: ProveSignDeps, req: ProveRequest): Promise<ProveSignResult> {
  const ready = await prepareOwnershipProof(deps, req);
  return ready.ok ? signPreparedProof(deps, req, ready.prepared) : ready;
}

/**
 * Sign a prepared proof. The ceremony is the first thing awaited, so a
 * person's click that calls this starts the passkey prompt inside that
 * click's user activation; nothing is read from the network before it.
 */
export async function signPreparedProof(
  deps: ProveSignDeps,
  req: ProveRequest,
  { signers }: PreparedProof,
): Promise<ProveSignResult> {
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
        "That passkey isn't on this Nido's admin rule, so it can't add the Nido here. If you no longer have " +
        "its passkey on any device, " +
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

/**
 * The passkeys a proof may name, from the account's `configuration()`: the
 * External signers under `webauthnVerifier` of each rule scoped to the
 * account itself or to no one contract (the any-contract admin rule, OZ
 * `Default`) that is not the recovery rule, has no exact root, and has not
 * expired at `latestLedger`, each with its rule's id. The view does not
 * show a rule's functions, conditions or cap; the apex checks those against
 * the account's stored rule set (`registry/proofVerifier.ts`).
 */
export function adminRuleSigners(
  rules: {
    id: number;
    recovery: boolean;
    contract: string | null;
    validUntil: number | null;
    authRoot?: unknown;
    signers: ({ kind: "external"; verifier: string; key: Uint8Array } | { kind: "delegated" })[];
  }[],
  account: string,
  webauthnVerifier: string | undefined,
  latestLedger: number,
): ProofSigner[] {
  if (!webauthnVerifier) return [];
  return rules
    .filter(
      (r) =>
        !r.recovery &&
        (r.contract === account || r.contract === null) &&
        r.authRoot == null &&
        (r.validUntil === null || r.validUntil >= latestLedger),
    )
    .flatMap((r) =>
      r.signers.flatMap((s) =>
        s.kind === "external" && s.verifier === webauthnVerifier
          ? [{ ruleId: r.id, verifier: s.verifier, publicKey: s.key }]
          : [],
      ),
    );
}
