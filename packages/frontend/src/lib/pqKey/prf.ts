/**
 * The WebAuthn PRF extension as the wallet reads it: one place that turns
 * whatever a browser or passkey provider hands back into 32 bytes, or into
 * "no PRF".
 *
 * Browsers return `prf.results.first` as an ArrayBuffer, sometimes from
 * another realm, or as any ArrayBufferView. 1Password's extension in Zen
 * (Firefox 159) returns a plain Array of 32 numbers. Every other shape, and
 * every other length, is "no PRF": never a crash and never a key. The same
 * bytes feed the derivation and the second-read comparison, so they must be
 * normalised the same way each time.
 */

export const PRF_OUTPUT_LEN = 32;

/** A PRF result as 32 bytes (a copy), or `null` when there is nothing
 *  usable. Never throws. */
export function prfBytes(value: unknown): Uint8Array | null {
  try {
    let out: Uint8Array | null = null;
    if (value instanceof ArrayBuffer || Object.prototype.toString.call(value) === '[object ArrayBuffer]') {
      out = new Uint8Array(value as ArrayBuffer).slice();
    } else if (ArrayBuffer.isView(value)) {
      out = new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
    } else if (Array.isArray(value) && value.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      out = Uint8Array.from(value as number[]);
    }
    return out && out.length === PRF_OUTPUT_LEN ? out : null;
  } catch {
    return null;
  }
}

/** What a ceremony's `getClientExtensionResults()` says about PRF: whether
 *  the authenticator reported support (`enabled`, at `create()` only;
 *  `undefined` when it said nothing), and the first and second outputs,
 *  normalised. Never throws. */
export function prfResult(extensionResults: unknown): {
  enabled: boolean | undefined;
  first: Uint8Array | null;
  second: Uint8Array | null;
} {
  try {
    const prf = (
      extensionResults as { prf?: { enabled?: unknown; results?: { first?: unknown; second?: unknown } } } | null
    )?.prf;
    return {
      enabled: typeof prf?.enabled === 'boolean' ? prf.enabled : undefined,
      first: prfBytes(prf?.results?.first),
      second: prfBytes(prf?.results?.second),
    };
  } catch {
    return { enabled: undefined, first: null, second: null };
  }
}

function saltBuffer(salt: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(salt.byteLength);
  new Uint8Array(out).set(salt);
  return out;
}

/** The `prf` extension input that evaluates `salt`, and `second` too when
 *  given (one ceremony evaluates at most two salts), for `create()` or
 *  `get()`. */
export function prfEvalExtension(salt: Uint8Array, second?: Uint8Array): AuthenticationExtensionsClientInputs {
  return {
    prf: { eval: { first: saltBuffer(salt), ...(second ? { second: saltBuffer(second) } : {}) } },
  } as AuthenticationExtensionsClientInputs;
}

/**
 * Whether this browser sends a WebAuthn request that asks for PRF to USB
 * security keys alone, never to the Mac's passkeys or a password manager:
 * Firefox (and Firefox-based browsers such as Zen) on a Mac below macOS
 * 26.4 do (Firefox `dom/webauthn/WebAuthnService.cpp`,
 * `PrfRequestedForSecurityKey`). A `create()` that asks for a platform
 * authenticator escapes it; a `get()` has nothing that does. The user agent
 * does not give the macOS version, so this is every Firefox on a Mac.
 */
export function prfCreateGoesToSecurityKeys(userAgent: string): boolean {
  return /\bFirefox\//.test(userAgent) && /Macintosh|Mac OS X/.test(userAgent) && !/Mobile/.test(userAgent);
}

/** This browser's user agent, or `''` outside one. */
export function currentUserAgent(): string {
  return typeof navigator !== 'undefined' ? navigator.userAgent : '';
}
