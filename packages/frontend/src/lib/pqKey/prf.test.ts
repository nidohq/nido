import { describe, expect, it } from 'vitest';
import { runInNewContext } from 'node:vm';
import { browserTry, prfBlockedHere, prfBytes, prfEvalExtension, prfResult, setBrowserTry } from './prf';

const out = Uint8Array.from({ length: 32 }, (_, i) => i * 7 + 3);
const hex = (b: Uint8Array | null) => (b ? Buffer.from(b).toString('hex') : null);

describe('prfBytes: the shapes a PRF result arrives in', () => {
  it('reads an ArrayBuffer', () => {
    expect(hex(prfBytes(out.slice().buffer))).toBe(hex(out));
  });

  it('reads an ArrayBuffer from another realm', () => {
    const foreign = runInNewContext('new ArrayBuffer(32)') as ArrayBuffer;
    new Uint8Array(foreign).set(out);
    expect(foreign instanceof ArrayBuffer).toBe(false);
    expect(hex(prfBytes(foreign))).toBe(hex(out));
  });

  it("reads any view, copying exactly the view's bytes", () => {
    const backing = new Uint8Array(64).fill(0xee);
    backing.set(out, 16);
    expect(hex(prfBytes(backing.subarray(16, 48)))).toBe(hex(out));
    expect(hex(prfBytes(new DataView(backing.buffer, 16, 32)))).toBe(hex(out));
    expect(hex(prfBytes(Buffer.from(out)))).toBe(hex(out));
  });

  it('reads a plain Array of 32 numbers, as 1Password returns it in Zen (Firefox 159)', () => {
    expect(hex(prfBytes(Array.from(out)))).toBe(hex(out));
  });

  it('gives a copy, not the caller\'s buffer', () => {
    const src = out.slice();
    const got = prfBytes(src)!;
    src[0] ^= 0xff;
    expect(got[0]).toBe(out[0]);
  });

  it('is "no PRF" for any other length', () => {
    for (const n of [0, 16, 31, 33, 64]) {
      expect(prfBytes(new Uint8Array(n))).toBeNull();
      expect(prfBytes(new Array(n).fill(1))).toBeNull();
    }
  });

  it('is "no PRF", never a crash, for anything else', () => {
    const throwing = new Proxy([], {
      get() {
        throw new Error('hostile');
      },
    });
    const bad: unknown[] = [
      undefined,
      null,
      '0'.repeat(64),
      32,
      {},
      { 0: 1, length: 32 },
      [...Array.from(out).slice(0, 31), 256],
      [...Array.from(out).slice(0, 31), -1],
      [...Array.from(out).slice(0, 31), 1.5],
      [...Array.from(out).slice(0, 31), '1'],
      throwing,
    ];
    for (const v of bad) expect(prfBytes(v)).toBeNull();
  });
});

describe('prfResult: a ceremony\'s extension results', () => {
  it('reads support at create() and the first output', () => {
    expect(prfResult({ prf: { enabled: true } })).toEqual({ enabled: true, first: null, second: null });
    expect(prfResult({ prf: { enabled: false } })).toEqual({ enabled: false, first: null, second: null });
    expect(hex(prfResult({ prf: { results: { first: Array.from(out) } } }).first)).toBe(hex(out));
  });

  it('reads the second output apart from the first', () => {
    const other = out.map((b) => b ^ 0xff);
    const got = prfResult({ prf: { results: { first: out.slice().buffer, second: Array.from(other) } } });
    expect(hex(got.first)).toBe(hex(out));
    expect(hex(got.second)).toBe(hex(other));
    expect(prfResult({ prf: { results: { first: out.slice().buffer } } }).second).toBeNull();
  });

  it('says nothing when the browser said nothing', () => {
    for (const v of [undefined, null, {}, { prf: {} }, { prf: { enabled: 'yes' } }]) {
      expect(prfResult(v)).toEqual({ enabled: undefined, first: null, second: null });
    }
  });
});

describe('prfEvalExtension', () => {
  it('evaluates exactly the salt, as an ArrayBuffer', () => {
    const salt = new TextEncoder().encode('nido/mldsa/main/prf/v1');
    const ext = prfEvalExtension(salt) as { prf: { eval: { first: ArrayBuffer } } };
    expect(ext.prf.eval.first).toBeInstanceOf(ArrayBuffer);
    expect(new TextDecoder().decode(ext.prf.eval.first)).toBe('nido/mldsa/main/prf/v1');
    expect('second' in ext.prf.eval).toBe(false);
  });

  it('evaluates a second salt alongside the first', () => {
    const enc = new TextEncoder();
    const ext = prfEvalExtension(enc.encode('one'), enc.encode('two')) as {
      prf: { eval: { first: ArrayBuffer; second: ArrayBuffer } };
    };
    expect(new TextDecoder().decode(ext.prf.eval.first)).toBe('one');
    expect(ext.prf.eval.second).toBeInstanceOf(ArrayBuffer);
    expect(new TextDecoder().decode(ext.prf.eval.second)).toBe('two');
  });
});

describe('prfBlockedHere: Firefox on a Mac, unless the person chose to try', () => {
  const FIREFOX_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0';
  const SAFARI_MAC =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Safari/605.1.15';
  const memory = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  };

  it('blocks Firefox on a Mac until "Try anyway", and again after a failed try', () => {
    const store = memory();
    expect(prfBlockedHere(FIREFOX_MAC, store)).toBe(true);
    setBrowserTry('on', store);
    expect(browserTry(store)).toBe('on');
    expect(prfBlockedHere(FIREFOX_MAC, store)).toBe(false);
    setBrowserTry('failed', store);
    expect(prfBlockedHere(FIREFOX_MAC, store)).toBe(true);
  });

  it('never blocks other browsers', () => {
    expect(prfBlockedHere(SAFARI_MAC, memory())).toBe(false);
  });

  it('stays blocked where storage is missing or throws', () => {
    expect(prfBlockedHere(FIREFOX_MAC, null)).toBe(true);
    const throwing = { getItem: () => { throw new Error('denied'); } };
    expect(prfBlockedHere(FIREFOX_MAC, throwing)).toBe(true);
  });
});
