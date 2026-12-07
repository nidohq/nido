// An ownership proof: what the account's own sign page signs to show the apex
// that this browser holds a passkey for an account it did not set up.
//
// The apex's registry core issues a challenge (crates/registry
// STATE_MACHINE.md, `issue-challenge`): a nonce and an expiration ledger about
// five minutes ahead. The account's sign page (pages/sign/prove/) rebuilds the
// challenge's authorization payload from those two numbers, its own address
// and this build's network: the account calling its own `execute` on a
// contract that exists on no network. It does not take the payload from the
// link. The passkey signs that payload under PROOF_SIGNING_DOMAIN, not the
// account's on-chain authorization digest, so the signature authorizes nothing
// on any network, and the result goes back to the apex as the challenge's
// authorization entry, which the core's `prove` and the verifier port check
// (proofVerifier.ts).
//
// Pure: no network, no DOM. Both origins use it, so the two halves agree on
// every byte.

import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { sha256 } from "@noble/hashes/sha2.js";
import { buildAuthPayloadScVal, type PasskeySignature } from "@nidohq/passkey-sdk";

/**
 * Domain-separation prefix for an ownership proof's WebAuthn challenge.
 * Versioned, and distinct from the message-signing domain
 * (messageSigning.ts) and from any Soroban authorization digest, whose
 * preimage starts with a 32-byte hash: no other signing path produces a
 * challenge under it, and every dApp-facing path refuses a request that
 * carries it (`carriesProofDomain`).
 */
export const PROOF_SIGNING_DOMAIN = "Nido ownership proof (v1):\n";

/** The contract a proof's `execute` names: its id is the SHA-256 of this
 *  string, not of a deployer preimage, so no network holds a contract there.
 *  Must equal crates/registry/src/ledger.rs `PROOF_TARGET_DOMAIN`. */
const PROOF_TARGET_DOMAIN = "nido/registry/prove-ownership/v1";
export const PROOF_TARGET_FN = "prove_ownership";
export const PROOF_TARGET = StrKey.encodeContract(Buffer.from(sha256(new TextEncoder().encode(PROOF_TARGET_DOMAIN))));

/** How far ahead of the latest ledger a challenge may expire: the core's 60
 *  ledgers (about five minutes), plus slack for an RPC node that lags. */
export const PROOF_MAX_LIFETIME_LEDGERS = 72;

/** The context rule a proof names, and the rule the apex checks its signer
 *  against: the account's first rule, its admin rule from creation. */
export const PROOF_RULE_ID = 0;

const NONCE_HEX_RE = /^[0-9a-f]{16}$/;

/** The 8-byte nonce as hex (16 lowercase digits), or null if `hex` isn't one. */
export function parseNonceHex(hex: string | null | undefined): string | null {
  const h = (hex ?? "").toLowerCase();
  return NONCE_HEX_RE.test(h) ? h : null;
}

export function bytesToHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

export function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** The core reads the nonce as a big-endian i64. */
function nonceInt64(nonceHex: string): xdr.Int64 {
  return xdr.Int64.fromString(BigInt.asIntN(64, BigInt(`0x${nonceHex}`)).toString());
}

/** The call a proof authorizes: `account` calling its own `execute` on
 *  PROOF_TARGET's `prove_ownership`, with no arguments. */
export function proofInvocation(account: string): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(account).toScAddress(),
        functionName: "execute",
        args: [
          Address.fromString(PROOF_TARGET).toScVal(),
          xdr.ScVal.scvSymbol(PROOF_TARGET_FN),
          xdr.ScVal.scvVec([]),
        ],
      }),
    ),
    subInvocations: [],
  });
}

/** Whether `inv` is a proof's invocation for some account: a call of
 *  `execute` naming PROOF_TARGET, at any depth. */
export function isProofInvocation(inv: xdr.SorobanAuthorizedInvocation): boolean {
  const fn = inv.function();
  if (fn.switch() === xdr.SorobanAuthorizedFunctionType.sorobanAuthorizedFunctionTypeContractFn()) {
    const call = fn.contractFn();
    const target = call.args()[0];
    if (
      call.functionName().toString() === "execute" &&
      target?.switch() === xdr.ScValType.scvAddress() &&
      Address.fromScVal(target).toString() === PROOF_TARGET
    ) {
      return true;
    }
  }
  return inv.subInvocations().some(isProofInvocation);
}

/** The Soroban authorization payload (HashIdPreimage XDR) of the challenge
 *  with `nonceHex` and `expirationLedger` for `account` on `networkPassphrase`:
 *  byte for byte the core's `preimage-xdr`. */
export function proofPreimage(
  networkPassphrase: string,
  account: string,
  nonceHex: string,
  expirationLedger: number,
): Uint8Array {
  const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({
      networkId: Buffer.from(sha256(new TextEncoder().encode(networkPassphrase))),
      nonce: nonceInt64(nonceHex),
      signatureExpirationLedger: expirationLedger,
      invocation: proofInvocation(account),
    }),
  );
  return new Uint8Array(preimage.toXDR());
}

/** The 32-byte WebAuthn challenge a proof's passkey signs:
 *  SHA-256(PROOF_SIGNING_DOMAIN ‖ preimage). */
export function proofChallenge(preimageXdr: Uint8Array): Uint8Array {
  const domain = new TextEncoder().encode(PROOF_SIGNING_DOMAIN);
  const message = new Uint8Array(domain.length + preimageXdr.length);
  message.set(domain, 0);
  message.set(preimageXdr, domain.length);
  return sha256(message);
}

/** Whether a dApp's message carries the proof domain. A message is signed
 *  under its own domain, so it could never be taken for a proof, but no
 *  dApp has a reason to send this text, so it is refused outright. */
export function carriesProofDomain(message: string): boolean {
  return message.includes(PROOF_SIGNING_DOMAIN.trimEnd());
}

/** The signer a proof names: a passkey under a WebAuthn verifier. */
export interface ProofSigner {
  verifier: string;
  /** 65-byte SEC1 uncompressed P-256 public key. */
  publicKey: Uint8Array;
}

/**
 * The challenge's authorization entry, signed: the account's address
 * credentials with the challenge's nonce and expiry, an `AuthPayload` naming
 * the signer under rule 0 with its assertion, and the proof invocation.
 * Returns the SorobanAuthorizationEntry XDR.
 */
export function buildProofEntry(args: {
  account: string;
  nonceHex: string;
  expirationLedger: number;
  signer: ProofSigner;
  signature: PasskeySignature;
}): Uint8Array {
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(args.account).toScAddress(),
        nonce: nonceInt64(args.nonceHex),
        signatureExpirationLedger: args.expirationLedger,
        signature: buildAuthPayloadScVal({
          contextRuleIds: [PROOF_RULE_ID],
          signers: [
            {
              kind: "external",
              verifierAddress: args.signer.verifier,
              publicKey: args.signer.publicKey,
              passkeySignature: args.signature,
            },
          ],
        }),
      }),
    ),
    rootInvocation: proofInvocation(args.account),
  });
  return new Uint8Array(entry.toXDR());
}

// --- The trip between the two origins -----------------------------------------

/** The account origin's page that builds and signs a proof. */
export const PROVE_SIGN_PATH = "/sign/prove/";
/** The apex's page that starts a proof and checks the signed entry. */
export const PROVE_APEX_PATH = "/prove/";

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  try {
    const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** The sign page's request: the challenge's nonce and expiry. Everything else
 *  the page takes from its own origin and build. */
export function proveSignQuery(nonceHex: string, expirationLedger: number): string {
  return `?${new URLSearchParams({ nonce: nonceHex, exp: String(expirationLedger) })}`;
}

export function parseProveSignQuery(search: string): { nonceHex: string; expirationLedger: number } | null {
  const params = new URLSearchParams(search);
  const nonceHex = parseNonceHex(params.get("nonce"));
  const exp = params.get("exp") ?? "";
  if (!nonceHex || !/^\d{1,10}$/.test(exp)) return null;
  const expirationLedger = Number(exp);
  return expirationLedger > 0 && expirationLedger <= 0xffffffff ? { nonceHex, expirationLedger } : null;
}

/** The apex return's fragment: the nonce and the signed entry. */
export function proofReturnFragment(nonceHex: string, entryXdr: Uint8Array): string {
  return `#${new URLSearchParams({ nonce: nonceHex, proof: b64url(entryXdr) })}`;
}

export function parseProofReturn(hash: string): { nonceHex: string; entryXdr: Uint8Array } | null {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const nonceHex = parseNonceHex(params.get("nonce"));
  const entryXdr = fromB64url(params.get("proof") ?? "");
  return nonceHex && entryXdr && entryXdr.length > 0 ? { nonceHex, entryXdr } : null;
}
