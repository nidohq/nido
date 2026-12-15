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
 *  `undefined` when it said nothing), and the first output, normalised.
 *  Never throws. */
export function prfResult(extensionResults: unknown): { enabled: boolean | undefined; first: Uint8Array | null } {
  try {
    const prf = (extensionResults as { prf?: { enabled?: unknown; results?: { first?: unknown } } } | null)?.prf;
    return {
      enabled: typeof prf?.enabled === 'boolean' ? prf.enabled : undefined,
      first: prfBytes(prf?.results?.first),
    };
  } catch {
    return { enabled: undefined, first: null };
  }
}

/** The `prf` extension input that evaluates `salt`, for `create()` or
 *  `get()`. */
export function prfEvalExtension(salt: Uint8Array): AuthenticationExtensionsClientInputs {
  const first = new ArrayBuffer(salt.byteLength);
  new Uint8Array(first).set(salt);
  return { prf: { eval: { first } } } as AuthenticationExtensionsClientInputs;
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

/**
 * Whether the person chose, on this device, to try post-quantum protection
 * in a browser `prfCreateGoesToSecurityKeys` matches: macOS 26.4 and later
 * reportedly pass PRF to the Mac's passkeys, and neither the user agent nor
 * `getClientCapabilities()` tells the macOS version apart (Firefox reports
 * `extension:prf` either way, since security keys have it). `on` after "Try
 * anyway"; `failed` once a try's prompt failed or closed, so it isn't offered
 * again here. Per browser, not per network or account.
 */
export type BrowserTry = 'on' | 'failed' | null;

/** Per browser, so outside the `nido:` prefix: the SDK moves every
 *  un-namespaced `nido:*` key to `nido:testnet:*` on a page's first
 *  `nidoKey()` (`moveLegacyNidoKeys`), which once took this choice away
 *  between "Try anyway" and the account's first signature. */
const BROWSER_TRY_KEY = 'nido-device:pq-browser-try';
/** Where the choice was kept before, and where that move put it. */
const EARLIER_BROWSER_TRY_KEYS = ['nido:pq-browser-try', 'nido:testnet:pq-browser-try'];

function deviceStore(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function browserTry(store: Pick<Storage, 'getItem'> | null = deviceStore()): BrowserTry {
  try {
    for (const key of [BROWSER_TRY_KEY, ...EARLIER_BROWSER_TRY_KEYS]) {
      const v = store?.getItem(key);
      if (v === 'on' || v === 'failed') return v;
    }
    return null;
  } catch {
    return null;
  }
}

export function setBrowserTry(state: 'on' | 'failed', store: Pick<Storage, 'setItem'> | null = deviceStore()): void {
  try {
    store?.setItem(BROWSER_TRY_KEY, state);
  } catch {
    // best effort: without storage the browser just stays blocked next time
  }
}

/** Whether this browser must not be asked for PRF: it would send the request
 *  to security keys alone (`prfCreateGoesToSecurityKeys`), and the person
 *  hasn't chosen to try here, or a try failed. */
export function prfBlockedHere(
  userAgent: string = currentUserAgent(),
  store: Pick<Storage, 'getItem'> | null = deviceStore(),
): boolean {
  return prfCreateGoesToSecurityKeys(userAgent) && browserTry(store) !== 'on';
}

/** This browser's user agent, or `''` outside one. */
export function currentUserAgent(): string {
  return typeof navigator !== 'undefined' ? navigator.userAgent : '';
}
