/**
 * The demo's passkey: one WebAuthn credential that administers the test-stack
 * account and, through the PRF extension, unlocks the ML-DSA seed.
 *
 * The credential's RP ID is this page's host. Perch's factory derives an
 * account's address from its admin signers, so the passkey has to exist
 * before the account; Nido's wallet instead scopes each passkey to the
 * account's own subdomain. The demo account is not a wallet account, so it
 * stays on the page that made it.
 *
 * PRF: `prf.eval.first` is the record's salt; the authenticator returns a
 * 32-byte secret for (credential, salt), the same every time. Asked during
 * the ceremony that signs the enrolment's `apply_doc`, it costs no extra
 * prompt.
 */

import { parseAssertionResponse, parseRegistration, type PasskeySignature } from "@nidohq/passkey-sdk";

export interface DemoPasskey {
  credentialId: Uint8Array;
  /** 65-byte SEC1 P-256 point: the factory's `key_data`. */
  publicKey: Uint8Array;
  /** Whether the authenticator said at creation that it supports PRF. Some
   *  report it only on first use; `assert` reports what it got. */
  prfAtCreation: boolean;
}

function ab(b: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(b.byteLength);
  new Uint8Array(out).set(b);
  return out;
}

type PrfResults = { enabled?: boolean; results?: { first?: ArrayBuffer } };

export async function createDemoPasskey(label: string): Promise<DemoPasskey> {
  const credential = (await navigator.credentials.create({
    publicKey: {
      challenge: ab(crypto.getRandomValues(new Uint8Array(32))),
      rp: { id: window.location.hostname, name: "Nido labs (test stack)" },
      user: {
        id: ab(crypto.getRandomValues(new Uint8Array(16))),
        name: label,
        displayName: label,
      },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      timeout: 60000,
      extensions: { prf: {} } as AuthenticationExtensionsClientInputs,
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error("Passkey creation was cancelled.");
  const { publicKey, credentialId } = parseRegistration(
    credential as unknown as Parameters<typeof parseRegistration>[0],
  );
  const prf = (credential.getClientExtensionResults() as { prf?: PrfResults }).prf;
  return { credentialId, publicKey, prfAtCreation: prf?.enabled === true };
}

export interface Assertion {
  signature: PasskeySignature;
  /** The PRF secret for the salt asked for, when the authenticator gave one. */
  prfOutput: Uint8Array | null;
}

/** One ceremony: a WebAuthn assertion over `challenge` (the auth digest, or
 *  random bytes when only unlocking), and the PRF secret for `prfSalt`. */
export async function assertDemoPasskey(args: {
  credentialId: Uint8Array;
  challenge: Uint8Array;
  prfSalt?: Uint8Array;
}): Promise<Assertion> {
  const extensions = args.prfSalt ? ({ prf: { eval: { first: ab(args.prfSalt) } } } as AuthenticationExtensionsClientInputs) : undefined;
  const credential = (await navigator.credentials.get({
    publicKey: {
      challenge: ab(args.challenge),
      rpId: window.location.hostname,
      allowCredentials: [{ type: "public-key", id: ab(args.credentialId) }],
      userVerification: "required",
      timeout: 60000,
      ...(extensions ? { extensions } : {}),
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error("The passkey prompt was cancelled.");
  const response = credential.response as AuthenticatorAssertionResponse;
  const prf = (credential.getClientExtensionResults() as { prf?: PrfResults }).prf;
  const first = prf?.results?.first;
  return {
    signature: parseAssertionResponse({
      authenticatorData: response.authenticatorData,
      clientDataJSON: response.clientDataJSON,
      signature: response.signature,
    }),
    prfOutput: first ? new Uint8Array(first) : null,
  };
}
