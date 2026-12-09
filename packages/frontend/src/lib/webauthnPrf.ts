/** The WebAuthn PRF extension's result, as the wallet reads it. */

/**
 * A PRF result as 32 bytes, or `null` when there is nothing usable. Browsers
 * and passkey providers hand it back as an ArrayBuffer (possibly from
 * another realm), any ArrayBufferView, or a plain array of numbers.
 */
export function prfBytes(value: unknown): Uint8Array | null {
  let out: Uint8Array | null = null;
  if (value instanceof ArrayBuffer || Object.prototype.toString.call(value) === "[object ArrayBuffer]") {
    out = new Uint8Array(value as ArrayBuffer).slice();
  } else if (ArrayBuffer.isView(value)) {
    out = new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  } else if (Array.isArray(value) && value.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    out = Uint8Array.from(value as number[]);
  }
  return out && out.length === 32 ? out : null;
}
