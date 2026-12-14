import { p256 } from '@noble/curves/nist.js';
import { buildSyntheticAssertion } from '../../../packages/passkey-sdk/src/syntheticAssertion';
import { privateKeyForCredentialId } from './vault';

export interface Assertion {
  authenticatorData: Uint8Array;
  clientDataJSON: Uint8Array;
  signature: Uint8Array;
}

/** Where a ceremony runs: what a real authenticator puts in its assertion. */
export interface AssertionContext {
  rpId: string;
  origin: string;
}

const sha256 = async (b: Uint8Array) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', b as Uint8Array<ArrayBuffer>));

const b64u = (b: Uint8Array) =>
  btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Build a WebAuthn assertion over `challenge32` for the key behind
 *  `credentialId`. With `context`, it carries what a real authenticator
 *  does: the page origin in clientDataJSON and the rpId's hash in
 *  authenticatorData, which a page checking an assertion itself relies on.
 *  Without it, the SDK's synthetic assertion (origin and rpIdHash ignored by
 *  the on-chain verifier). */
export async function makeAssertion(
  seed: Uint8Array,
  credentialId: Uint8Array,
  challenge32: Uint8Array,
  context?: AssertionContext,
): Promise<Assertion> {
  const d = await privateKeyForCredentialId(seed, credentialId);
  if (!context) return buildSyntheticAssertion(d, challenge32);

  const clientDataJSON = new TextEncoder().encode(
    JSON.stringify({ type: 'webauthn.get', challenge: b64u(challenge32), origin: context.origin, crossOrigin: false }),
  );
  // rpIdHash, then UP|UV|BE|BS (a synced platform passkey), then a zero counter.
  const authenticatorData = new Uint8Array(37);
  authenticatorData.set(await sha256(new TextEncoder().encode(context.rpId)), 0);
  authenticatorData[32] = 0x1d;
  const message = new Uint8Array(37 + 32);
  message.set(authenticatorData, 0);
  message.set(await sha256(clientDataJSON), 37);
  const signature = p256.sign(await sha256(message), d, { prehash: false, lowS: true });
  return { authenticatorData, clientDataJSON, signature };
}
