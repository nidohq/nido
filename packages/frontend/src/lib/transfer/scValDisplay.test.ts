import { describe, expect, it } from "vitest";
import { Address, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { MAX_ITEMS, scValDisplay } from "./scValDisplay";

const C = StrKey.encodeContract(Buffer.alloc(32, 0xab));
const G = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 0x11));
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const str = (s: string) => nativeToScVal(s, { type: "string" });
const sym = (s: string) => nativeToScVal(s, { type: "symbol" });
const u32 = (n: number) => nativeToScVal(n, { type: "u32" });

describe("scValDisplay", () => {
  it("shortens contract and account addresses", () => {
    expect(scValDisplay(new Address(C).toScVal())).toBe(short(C));
    expect(scValDisplay(new Address(G).toScVal())).toBe(short(G));
  });

  it("quotes strings and symbols", () => {
    expect(scValDisplay(str("hello world"))).toBe(`"hello world"`);
    expect(scValDisplay(sym("transfer"))).toBe(`"transfer"`);
  });

  it("escapes quotes, newlines and invisible characters so a string stays one quoted value", () => {
    expect(scValDisplay(str(`a"b\nc`))).toBe(`"a\\"b\\nc"`);
    // U+202E (right-to-left override) would visually reorder what follows.
    expect(scValDisplay(str("abc‮def"))).toBe(`"abc\\u202edef"`);
  });

  it("escapes characters that display as nothing or pass for a plain space", () => {
    // U+00AD soft hyphen: unescaped, this string would read as "admin".
    expect(scValDisplay(str("ad\u00admin"))).toBe(`"ad\\u00admin"`);
    // U+2028 line separator, which JSON quoting leaves as it is.
    expect(scValDisplay(str("a\u2028b"))).toBe(`"a\\u2028b"`);
    // U+FE0F variation selector and U+E0041 tag character (outside the BMP).
    expect(scValDisplay(str("a\ufe0fb"))).toBe(`"a\\ufe0fb"`);
    expect(scValDisplay(str("a\u{e0041}b"))).toBe(`"a\\u{e0041}b"`);
    // U+00A0 no-break space looks like a space; a real space stays as typed.
    expect(scValDisplay(str("pay\u00a0alice"))).toBe(`"pay\\u00a0alice"`);
    // U+2800 braille pattern blank: a symbol with no dots, so it looks like a space.
    expect(scValDisplay(str("pay\u2800alice"))).toBe(`"pay\\u2800alice"`);
    expect(scValDisplay(str("pay  alice"))).toBe(`"pay  alice"`);
  });

  it("shows a long string in full", () => {
    const message = "The quick brown fox jumps over the lazy dog, twice over, and then once more.";
    expect(message.length).toBeGreaterThan(48);
    expect(scValDisplay(str(message))).toBe(`"${message}"`);
  });

  it("shows every integer width in plain decimal", () => {
    expect(scValDisplay(u32(7))).toBe("7");
    expect(scValDisplay(nativeToScVal(-7, { type: "i32" }))).toBe("-7");
    expect(scValDisplay(nativeToScVal(2n ** 40n, { type: "u64" }))).toBe("1099511627776");
    expect(scValDisplay(nativeToScVal(-(10n ** 30n), { type: "i128" }))).toBe("-1000000000000000000000000000000");
    expect(scValDisplay(nativeToScVal(10n ** 40n, { type: "u256" }))).toBe("10000000000000000000000000000000000000000");
  });

  it("shows a timepoint and a duration as plain decimal seconds", () => {
    expect(scValDisplay(xdr.ScVal.scvTimepoint(1797552000n))).toBe("1797552000");
    expect(scValDisplay(xdr.ScVal.scvDuration(86400n))).toBe("86400");
    expect(scValDisplay(xdr.ScVal.scvVec([xdr.ScVal.scvTimepoint(2n ** 63n)]))).toBe("[9223372036854775808]");
  });

  it("shows bools and void", () => {
    expect(scValDisplay(xdr.ScVal.scvBool(true))).toBe("true");
    expect(scValDisplay(xdr.ScVal.scvVoid())).toBe("void");
  });

  it("shows short bytes in full and long bytes as head…tail with a length", () => {
    expect(scValDisplay(xdr.ScVal.scvBytes(Uint8Array.from([0xde, 0xad, 0xbe, 0xef])))).toBe("0xdeadbeef");
    const long = Uint8Array.from({ length: 32 }, (_, i) => i);
    expect(scValDisplay(xdr.ScVal.scvBytes(long))).toBe("0x00010203…1c1d1e1f (32 bytes)");
  });

  it("shows a vec compactly and caps its length with an ellipsis", () => {
    expect(scValDisplay(xdr.ScVal.scvVec([u32(1), str("a")]))).toBe(`[1, "a"]`);
    const many = xdr.ScVal.scvVec(Array.from({ length: MAX_ITEMS + 3 }, (_, i) => u32(i)));
    expect(scValDisplay(many)).toBe("[0, 1, 2, 3, … 3 more]");
    expect(scValDisplay(xdr.ScVal.scvVec([]))).toBe("[]");
  });

  it("shows a map compactly and caps its length with an ellipsis", () => {
    const entry = (k: string, v: xdr.ScVal) => new xdr.ScMapEntry({ key: sym(k), val: v });
    expect(scValDisplay(xdr.ScVal.scvMap([entry("to", new Address(C).toScVal()), entry("n", u32(2))]))).toBe(
      `{"to": ${short(C)}, "n": 2}`,
    );
    const many = xdr.ScVal.scvMap(Array.from({ length: MAX_ITEMS + 1 }, (_, i) => entry(`k${i}`, u32(i))));
    expect(scValDisplay(many)).toBe(`{"k0": 0, "k1": 1, "k2": 2, "k3": 3, … 1 more}`);
  });

  it("opens nested containers at every depth", () => {
    const entry = (k: string, v: xdr.ScVal) => new xdr.ScMapEntry({ key: sym(k), val: v });
    const payment = xdr.ScVal.scvMap([
      entry("amount", nativeToScVal(2500n, { type: "i128" })),
      entry("to", new Address(G).toScVal()),
    ]);
    const batches = xdr.ScVal.scvVec([xdr.ScVal.scvMap([entry("items", xdr.ScVal.scvVec([payment]))])]);
    expect(scValDisplay(batches)).toBe(`[{"items": [{"amount": 2500, "to": ${short(G)}}]}]`);
    const deep = xdr.ScVal.scvVec([xdr.ScVal.scvVec([xdr.ScVal.scvVec([xdr.ScVal.scvVec([xdr.ScVal.scvVec([u32(1)])])])])]);
    expect(scValDisplay(deep)).toBe("[[[[[1]]]]]");
  });

  it("names values it doesn't spell out instead of throwing", () => {
    expect(scValDisplay(xdr.ScVal.scvLedgerKeyContractInstance())).toBe("(contract data)");
  });
});
