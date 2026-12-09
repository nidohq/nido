import { describe, expect, it } from "vitest";
import { runInNewContext } from "node:vm";
import { prfBytes } from "./webauthnPrf";

const bytes = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

describe("a WebAuthn PRF result", () => {
  it("reads as the same 32 bytes in each form a browser or provider hands back", () => {
    const forms: unknown[] = [
      bytes.slice().buffer,
      bytes.slice(),
      new DataView(bytes.slice().buffer),
      Array.from(bytes),
      runInNewContext("new Uint8Array(src).buffer", { src: Array.from(bytes) }),
      runInNewContext("new Uint8Array(src)", { src: Array.from(bytes) }),
    ];
    for (const form of forms) expect(Array.from(prfBytes(form) ?? [])).toEqual(Array.from(bytes));
  });

  it("reads a view into a larger buffer as its own bytes only", () => {
    const big = new Uint8Array(40);
    big.set(bytes, 4);
    expect(Array.from(prfBytes(big.subarray(4, 36)) ?? [])).toEqual(Array.from(bytes));
  });

  it("is a copy, so the caller can't change it afterwards", () => {
    const src = bytes.slice();
    const out = prfBytes(src)!;
    src[0] = 99;
    expect(out[0]).toBe(1);
  });

  it("is nothing when absent, the wrong length, or not bytes", () => {
    for (const v of [undefined, null, "", {}, new ArrayBuffer(0), new Uint8Array(16), Array(32).fill(256), Array(32).fill("1")]) {
      expect(prfBytes(v)).toBeNull();
    }
  });
});
