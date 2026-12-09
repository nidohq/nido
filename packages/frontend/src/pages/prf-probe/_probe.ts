// WebAuthn PRF probe: measures what the browser and passkey provider in hand
// do with the PRF extension. Every ceremony starts straight from a button
// press (no await before it) so it runs inside each browser's user-activation
// rules. Nothing leaves the page: no fetch, no storage, no analytics. A PRF
// output is never shown or copied; only the first 8 hex characters of its
// SHA-256 are, which is enough to compare outputs across devices.

import { KNOWN_AAGUIDS } from "./_aaguids";

// The probe's fixed PRF salt: SHA-256("nido-prf-probe/salt/v1"). Hard-coded,
// not computed on click, because an await before the ceremony can drop the
// user activation in Safari.
const SALT_HEX = "ebc3ba69850659504a1a85a2b97b4cd53c71cdf4ebe66e3a22890a28434031c2";
const SALT = hexToBytes(SALT_HEX);
const RP_NAME = "Nido PRF probe (throwaway)";
const TIMEOUT_MS = 180_000;

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type ErrorInfo = { name: string; message: string };

/** Shown on the page and in the copy, so a run can tell which build it saw. */
const PROBE_VERSION = "3";

interface ReadResult {
  at: string;
  /** get() resolved with a credential. Field errors after that are in
   *  `processingErrors`; they never turn a read into a failed one. */
  ok: boolean;
  error?: ErrorInfo;
  credentialIdPrefix?: string;
  sameAsStep2Credential?: boolean | null;
  authenticatorAttachment?: string | null;
  userVerified?: boolean;
  prfResultsReturned?: boolean;
  prfResultForm?: string | null;
  prfFingerprint?: string | null;
  prfShape?: Json;
  extensionResultKeys?: string[];
  processingErrors?: string[];
}

const results: {
  probe: string;
  page: string;
  startedAt: string;
  salt: string;
  environment: Record<string, Json> | null;
  create: Record<string, Json> | null;
  readTwice: { first: ReadResult | null; second: ReadResult | null; equal: boolean | null };
  readDiscoverable: ReadResult[];
} = {
  probe: `nido-prf-probe/${PROBE_VERSION}`,
  page: location.origin + location.pathname,
  startedAt: new Date().toISOString(),
  salt: SALT_HEX,
  environment: null,
  create: null,
  readTwice: { first: null, second: null, equal: null },
  readDiscoverable: [],
};

// Full digests stay in memory for equality checks; only 8-hex prefixes are
// shown or copied.
const digests: { create?: string; first?: string; second?: string } = {};
let probeCredential: { rawId: ArrayBuffer; transports: string[]; idPrefix: string } | null = null;

// ---------------------------------------------------------------- helpers

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el;
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function toHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function b64url(buf: ArrayBuffer): string {
  let s = "";
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function errorInfo(e: unknown): ErrorInfo {
  if (e && typeof e === "object" && "name" in e && "message" in e) {
    return { name: String((e as Error).name), message: String((e as Error).message) };
  }
  return { name: typeof e, message: String(e) };
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", bytes));
}

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

// ------------------------------------------------------------ PRF reading
//
// What a browser puts in getClientExtensionResults().prf is the measurement,
// so nothing here assumes the spec's shape: an odd value is recorded as what
// it was, never thrown on. A value that could be the PRF output itself is
// only ever shown as its length and fingerprint.

/** Object.prototype.toString, or why it could not run: an object from a
 *  compartment the page may not see into can throw even on this. */
const tagOf = (v: unknown): string => {
  try {
    return Object.prototype.toString.call(v);
  } catch (e) {
    return `unreadable (${errorInfo(e).name}: ${errorInfo(e).message})`;
  }
};

/** byteLength of a genuine ArrayBuffer or SharedArrayBuffer, read through the
 *  built-in getter so a Proxy or a wrapper that merely reports the tag (which
 *  `new Uint8Array(x)` would quietly read as 0 bytes) is refused. Works on a
 *  genuine buffer from any realm. */
function genuineBufferLength(v: unknown): number | null {
  for (const C of [ArrayBuffer, typeof SharedArrayBuffer === "function" ? SharedArrayBuffer : null]) {
    if (!C) continue;
    const get = Object.getOwnPropertyDescriptor(C.prototype, "byteLength")?.get;
    try {
      if (get) return get.call(v) as number;
    } catch {
      // not this kind of buffer
    }
  }
  return null;
}
const isByte = (x: unknown): boolean => typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= 255;
const isIndexKeyed = (keys: string[]): boolean => keys.length > 0 && keys.every((k, i) => k === String(i));

/** A value's shape without its content: type, constructor, tag, keys, sizes.
 *  Strings and index-keyed objects give only their size (they may be bytes). */
function shapeOf(v: unknown, depth = 0): Json {
  if (v === undefined) return "undefined";
  if (v === null) return "null";
  if (typeof v === "boolean") return `boolean ${v}`;
  if (typeof v === "number") return "number";
  if (typeof v === "string") return `string (${v.length} chars)`;
  if (typeof v !== "object") return typeof v;
  const out: Record<string, Json> = { tag: tagOf(v) };
  if (/^\[object (Shared)?ArrayBuffer\]$/.test(out.tag as string) && genuineBufferLength(v) === null) {
    out.genuineBuffer = false;
  }
  try {
    out.ctor = (v as { constructor?: { name?: string } }).constructor?.name ?? "none";
  } catch (e) {
    out.ctor = `unreadable (${errorInfo(e).name})`;
  }
  try {
    if (genuineBufferLength(v) !== null) {
      out.byteLength = genuineBufferLength(v);
    } else if (ArrayBuffer.isView(v)) {
      out.byteLength = v.byteLength;
    } else if (Array.isArray(v)) {
      out.length = v.length;
      out.items = [...new Set(v.map((x) => typeof x))].join("|") || "none";
    } else {
      const keys = Object.keys(v);
      if (isIndexKeyed(keys)) out.indexKeys = keys.length;
      else {
        out.keys = keys.slice(0, 16);
        if (depth < 3) {
          const fields: Record<string, Json> = {};
          for (const k of keys.slice(0, 16)) {
            try {
              fields[k] = shapeOf((v as Record<string, unknown>)[k], depth + 1);
            } catch (e) {
              fields[k] = `unreadable (${errorInfo(e).name}: ${errorInfo(e).message})`;
            }
          }
          out.fields = fields;
        }
      }
    }
  } catch (e) {
    out.error = `${errorInfo(e).name}: ${errorInfo(e).message}`;
  }
  return out;
}

function decodeBase64(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** The exact bytes of a value that holds bytes in any form we recognise, as
 *  a fresh copy; null when it is not bytes. */
function asBytes(v: unknown): { form: string; bytes: Uint8Array<ArrayBuffer> } | null {
  if (v === null || v === undefined) return null;
  const tag = tagOf(v);
  const len = genuineBufferLength(v);
  if (len !== null) {
    const bytes = new Uint8Array(v as ArrayBuffer).slice();
    if (bytes.length !== len) throw new Error(`buffer copy gave ${bytes.length} of ${len} bytes`);
    return { form: tag.slice(8, -1), bytes };
  }
  if (tag === "[object ArrayBuffer]" || tag === "[object SharedArrayBuffer]") {
    // Reports a buffer's tag but no built-in accepts it: a Proxy, or an object
    // from a compartment the page cannot unwrap. Recorded by shape, never read.
    return null;
  }
  if (ArrayBuffer.isView(v)) {
    const view = new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice();
    return { form: (v as { constructor?: { name?: string } }).constructor?.name ?? tag, bytes: view };
  }
  if (Array.isArray(v) && v.length > 0 && v.every(isByte)) {
    return { form: "array of numbers", bytes: Uint8Array.from(v as number[]) };
  }
  if (typeof v === "string") {
    if (/^[0-9a-f]+$/i.test(v) && v.length % 2 === 0 && v.length >= 32) return { form: "hex string", bytes: hexToBytes(v) };
    if (/^[A-Za-z0-9_\-+/]+={0,2}$/.test(v)) {
      try {
        return { form: "base64 string", bytes: decodeBase64(v) };
      } catch {
        // not base64 after all; fall through
      }
    }
    return { form: "string (fingerprint of its UTF-8)", bytes: new TextEncoder().encode(v) as Uint8Array<ArrayBuffer> };
  }
  if (typeof v === "object") {
    const keys = Object.keys(v);
    const vals = keys.map((k) => (v as Record<string, unknown>)[k]);
    if (isIndexKeyed(keys) && vals.every(isByte)) return { form: "index-keyed object", bytes: Uint8Array.from(vals as number[]) };
  }
  return null;
}

interface PrfReport {
  /** `prf` is a key of getClientExtensionResults(). */
  present: boolean;
  shape: Json;
  enabled: Json;
  /** results.first: absent, bytes in some form, or present but not bytes. */
  first: "absent" | "bytes" | "other";
  form: string | null;
  fingerprint: string | null;
  digest?: string;
  keys: string[];
  errors: string[];
}

/** Everything the page reports about PRF from one ceremony. Never throws:
 *  each part that fails is recorded against its field. */
async function readPrf(cred: PublicKeyCredential): Promise<PrfReport> {
  const rep: PrfReport = { present: false, shape: "undefined", enabled: null, first: "absent", form: null, fingerprint: null, keys: [], errors: [] };
  const fail = (field: string, e: unknown) => {
    const ei = errorInfo(e);
    rep.errors.push(`${field}: ${ei.name}: ${ei.message}`);
  };
  let prf: unknown;
  try {
    const ext = cred.getClientExtensionResults() as Record<string, unknown>;
    rep.keys = Object.keys(ext);
    rep.present = "prf" in ext;
    prf = ext.prf;
  } catch (e) {
    fail("getClientExtensionResults()", e);
    return rep;
  }
  try {
    rep.shape = shapeOf(prf);
  } catch (e) {
    fail("prf shape", e);
  }
  const p = prf as { enabled?: unknown; results?: { first?: unknown } } | null | undefined;
  try {
    const enabled = p?.enabled;
    rep.enabled = enabled === undefined ? null : typeof enabled === "boolean" ? enabled : shapeOf(enabled);
  } catch (e) {
    fail("prf.enabled", e);
  }
  let first: unknown;
  try {
    first = p?.results?.first;
  } catch (e) {
    fail("prf.results.first", e);
  }
  if (first === undefined || first === null) {
    if (first === null) rep.form = "null";
    return rep;
  }
  let bytes: { form: string; bytes: Uint8Array<ArrayBuffer> } | null = null;
  try {
    bytes = asBytes(first);
  } catch (e) {
    fail("prf.results.first (reading its bytes)", e);
  }
  if (!bytes) {
    rep.first = "other";
    try {
      rep.form = `not bytes: ${JSON.stringify(shapeOf(first))}`;
    } catch (e) {
      rep.form = "not bytes";
      fail("prf.results.first shape", e);
    }
    return rep;
  }
  rep.first = "bytes";
  rep.form = `${bytes.form}, ${bytes.bytes.length} bytes`;
  try {
    rep.digest = await sha256Hex(bytes.bytes);
    rep.fingerprint = rep.digest.slice(0, 8);
  } catch (e) {
    fail("prf.results.first (fingerprint)", e);
  }
  return rep;
}

/** Runs one field's read; a throw is recorded against the field, not raised. */
function fieldReader(errs: string[]) {
  return <T>(field: string, fn: () => T): T | undefined => {
    try {
      return fn();
    } catch (e) {
      const ei = errorInfo(e);
      errs.push(`${field}: ${ei.name}: ${ei.message}`);
      return undefined;
    }
  };
}

// --------------------------------------------------- authenticator data

/** Just enough CBOR to pull `authData` out of an attestation object, for
 *  browsers without `getAuthenticatorData()`. */
function cborAuthData(buf: ArrayBuffer): Uint8Array {
  const b = new Uint8Array(buf);
  let i = 0;
  const len = (info: number): number => {
    if (info < 24) return info;
    if (info === 24) return b[i++];
    if (info === 25) { const v = (b[i] << 8) | b[i + 1]; i += 2; return v; }
    if (info === 26) { const v = ((b[i] << 24) >>> 0) + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]); i += 4; return v; }
    throw new Error(`CBOR length encoding ${info} not supported`);
  };
  const item = (): unknown => {
    const head = b[i++];
    const major = head >> 5;
    const n = len(head & 31);
    switch (major) {
      case 0: return n;
      case 1: return -1 - n;
      case 2: { const v = b.slice(i, i + n); i += n; return v; }
      case 3: { const v = new TextDecoder().decode(b.slice(i, i + n)); i += n; return v; }
      case 4: return Array.from({ length: n }, item);
      case 5: { const m = new Map<unknown, unknown>(); for (let k = 0; k < n; k++) m.set(item(), item()); return m; }
      case 7: return n === 20 ? false : n === 21 ? true : null;
      default: throw new Error(`CBOR major type ${major} not supported`);
    }
  };
  const top = item();
  const authData = top instanceof Map ? top.get("authData") : undefined;
  if (!(authData instanceof Uint8Array)) throw new Error("attestation object has no authData");
  return authData;
}

function parseAuthData(ad: Uint8Array): {
  flags: Record<string, boolean>;
  aaguid: string | null;
} {
  const f = ad[32];
  const flags = {
    userPresent: !!(f & 0x01),
    userVerified: !!(f & 0x04),
    backupEligible: !!(f & 0x08),
    backedUp: !!(f & 0x10),
    attestedCredentialData: !!(f & 0x40),
  };
  if (!flags.attestedCredentialData || ad.length < 53) return { flags, aaguid: null };
  const h = toHex(ad.slice(37, 53));
  const aaguid = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  return { flags, aaguid };
}

function authenticatorName(aaguid: string | null): string {
  if (aaguid === null) return "unknown (no attested credential data)";
  if (/^[0-]+$/.test(aaguid)) return "hidden (all zeros)";
  return KNOWN_AAGUIDS[aaguid] ?? "unknown";
}

// --------------------------------------------------------------- render

type Row = [label: string, value: Json | undefined];

function fmt(v: Json | undefined): string {
  if (v === undefined) return "—";
  if (v === null) return "none";
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "string") return v;
  return JSON.stringify(v);
}

function render(target: string, rows: Row[], error?: ErrorInfo, note?: string): void {
  const box = $(target);
  box.replaceChildren();
  if (note) {
    const p = document.createElement("p");
    p.className = "probe-note";
    p.textContent = note;
    box.append(p);
  }
  if (error) {
    const e = document.createElement("div");
    e.className = "probe-err";
    e.textContent = `${error.name}: ${error.message}`;
    box.append(e);
  }
  if (rows.length) {
    const dl = document.createElement("dl");
    dl.className = "probe-kv";
    for (const [k, v] of rows) {
      const dt = document.createElement("dt");
      dt.textContent = k;
      const dd = document.createElement("dd");
      dd.textContent = fmt(v);
      if (v === true) dd.className = "yes";
      if (v === false) dd.className = "no";
      dl.append(dt, dd);
    }
    box.append(dl);
  }
  refreshCopy();
}

function busy(btn: HTMLButtonElement, on: boolean): void {
  btn.disabled = on;
  btn.dataset.busy = on ? "1" : "";
}

// --------------------------------------------------------- step 1: env

async function runEnvironment(): Promise<void> {
  const env: Record<string, Json> = {
    userAgent: navigator.userAgent,
    isSecureContext: window.isSecureContext,
    publicKeyCredential: typeof PublicKeyCredential !== "undefined",
  };
  const errs: string[] = [];

  type UAData = {
    brands?: { brand: string; version: string }[];
    platform?: string;
    mobile?: boolean;
    getHighEntropyValues?: (hints: string[]) => Promise<Record<string, unknown>>;
  };
  const uad = (navigator as Navigator & { userAgentData?: UAData }).userAgentData;
  if (!uad) {
    env.userAgentData = "not available in this browser";
  } else {
    const u: Record<string, Json> = {
      brands: (uad.brands ?? []).map((b) => `${b.brand} ${b.version}`),
      platform: uad.platform ?? null,
      mobile: uad.mobile ?? null,
    };
    if (typeof uad.getHighEntropyValues === "function") {
      try {
        const hi = await uad.getHighEntropyValues(["platformVersion", "model"]);
        u.platformVersion = (hi.platformVersion as string) ?? null;
        u.model = (hi.model as string) ?? null;
      } catch (e) {
        const ei = errorInfo(e);
        u.highEntropyError = `${ei.name}: ${ei.message}`;
        errs.push(`getHighEntropyValues: ${ei.name}: ${ei.message}`);
      }
    } else {
      u.highEntropy = "getHighEntropyValues not available";
    }
    env.userAgentData = u;
  }

  if (typeof PublicKeyCredential === "undefined") {
    env.getClientCapabilities = "PublicKeyCredential does not exist";
    env.isUserVerifyingPlatformAuthenticatorAvailable = "PublicKeyCredential does not exist";
    env.isConditionalMediationAvailable = "PublicKeyCredential does not exist";
  } else {
    const PKC = PublicKeyCredential as typeof PublicKeyCredential & {
      getClientCapabilities?: () => Promise<Record<string, boolean>>;
      isConditionalMediationAvailable?: () => Promise<boolean>;
    };
    const call = async <T extends Json>(name: string, fn: (() => Promise<T>) | undefined): Promise<Json> => {
      if (typeof fn !== "function") return "method does not exist";
      try {
        return await fn.call(PKC);
      } catch (e) {
        const ei = errorInfo(e);
        errs.push(`${name}: ${ei.name}: ${ei.message}`);
        return `error: ${ei.name}: ${ei.message}`;
      }
    };
    env.getClientCapabilities = await call("getClientCapabilities", PKC.getClientCapabilities as
      (() => Promise<Record<string, boolean>>) | undefined);
    env.isUserVerifyingPlatformAuthenticatorAvailable = await call(
      "isUserVerifyingPlatformAuthenticatorAvailable",
      PKC.isUserVerifyingPlatformAuthenticatorAvailable,
    );
    env.isConditionalMediationAvailable = await call(
      "isConditionalMediationAvailable",
      PKC.isConditionalMediationAvailable,
    );
  }

  results.environment = env;
  const caps = env.getClientCapabilities;
  const prfCap =
    caps && typeof caps === "object" && !Array.isArray(caps)
      ? ((caps as Record<string, Json>)["extension:prf"] ?? "not listed")
      : "—";
  render(
    "out-env",
    [
      ["User agent", env.userAgent],
      ["userAgentData", env.userAgentData],
      ["Secure context", env.isSecureContext],
      ["PublicKeyCredential", env.publicKeyCredential],
      ["getClientCapabilities()", env.getClientCapabilities],
      ["…extension:prf", prfCap],
      ["isUserVerifyingPlatformAuthenticatorAvailable()", env.isUserVerifyingPlatformAuthenticatorAvailable],
      ["isConditionalMediationAvailable()", env.isConditionalMediationAvailable],
    ],
    errs.length ? { name: "Some calls failed", message: errs.join("; ") } : undefined,
  );
}

// ------------------------------------------------------ step 2: create

function runCreate(btn: HTMLButtonElement): void {
  if (typeof PublicKeyCredential === "undefined" || !navigator.credentials?.create) {
    const error = { name: "NotSupported", message: "This browser has no WebAuthn (navigator.credentials.create)." };
    results.create = { ok: false, error };
    render("out-create", [], error);
    return;
  }
  const userName = `prf-probe-${stamp()}`;
  const options: CredentialCreationOptions = {
    publicKey: {
      rp: { id: location.hostname, name: RP_NAME },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: userName, displayName: userName },
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
      authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
      attestation: "none",
      timeout: TIMEOUT_MS,
      extensions: { prf: { eval: { first: SALT } } } as AuthenticationExtensionsClientInputs,
    },
  };
  busy(btn, true);
  render("out-create", [], undefined, "Waiting for the passkey prompt…");
  // No await between the click and this call.
  // The ceremony's own rejection is the only "not created" outcome; once it
  // resolves, onCreated reports every field it can and errors per field.
  navigator.credentials
    .create(options)
    .then(
      (c) => onCreated(c as PublicKeyCredential | null, userName),
      (e) => {
        const error = errorInfo(e);
        results.create = { ok: false, created: false, error };
        render("out-create", [], error, "The passkey was not created. A cancelled or refused prompt is a result too.");
      },
    )
    .catch((e) => {
      // onCreated catches per field; this is a last line, and the passkey exists.
      const error = errorInfo(e);
      results.create = { ...(results.create ?? {}), ok: true, created: true, processingErrors: [`report: ${error.name}: ${error.message}`] };
      render("out-create", [], error, "The passkey was created, but reporting it failed.");
    })
    .finally(() => busy(btn, false));
}

async function onCreated(cred: PublicKeyCredential | null, userName: string): Promise<void> {
  if (!cred) {
    const error = { name: "NullCredential", message: "create() resolved with null" };
    results.create = { ok: false, created: false, error };
    render("out-create", [], error, "The browser returned no passkey.");
    return;
  }
  const errs: string[] = [];
  const field = fieldReader(errs);
  const resp = field("response", () => cred.response as AuthenticatorAttestationResponse);
  const rawId = field("rawId", () => cred.rawId);
  const idPrefix = rawId ? field("rawId (encode)", () => b64url(rawId).slice(0, 12)) : undefined;
  const transports = resp
    ? field("getTransports()", () => (typeof resp.getTransports === "function" ? resp.getTransports() : null))
    : undefined;
  if (rawId) {
    probeCredential = { rawId, transports: Array.isArray(transports) ? transports : [], idPrefix: idPrefix ?? "" };
    for (const id of ["btn-read-1", "btn-read-2"]) ($(id) as HTMLButtonElement).disabled = false;
  }
  const ad = resp
    ? field("authenticator data", () =>
        typeof resp.getAuthenticatorData === "function"
          ? new Uint8Array(resp.getAuthenticatorData())
          : cborAuthData(resp.attestationObject),
      )
    : undefined;
  const parsed = ad ? field("authenticator data (parse)", () => parseAuthData(ad)) : undefined;
  const attachment = field("authenticatorAttachment", () => cred.authenticatorAttachment ?? null);
  const prf = await readPrf(cred);
  errs.push(...prf.errors);
  if (prf.digest) digests.create = prf.digest;
  else delete digests.create;
  const aaguid = parsed?.aaguid ?? null;
  results.create = {
    ok: true,
    created: true,
    userName,
    rpId: location.hostname,
    credentialIdPrefix: idPrefix ?? null,
    authenticatorAttachment: attachment ?? null,
    transports: transports === undefined ? null : (transports ?? "getTransports() does not exist"),
    aaguid,
    authenticatorName: parsed ? authenticatorName(aaguid) : null,
    flags: parsed?.flags ?? null,
    prfInExtensionResults: prf.present,
    prfEnabled: prf.enabled,
    prfResultsAtCreate: prf.first !== "absent",
    prfResultForm: prf.form,
    prfFingerprintAtCreate: prf.fingerprint,
    prfShape: prf.shape,
    extensionResultKeys: prf.keys,
    processingErrors: errs,
  };
  const r = results.create;
  render(
    "out-create",
    [
      ["Passkey user name", r.userName],
      ["Credential id (prefix)", r.credentialIdPrefix],
      ["authenticatorAttachment", r.authenticatorAttachment],
      ["getTransports()", r.transports],
      ["AAGUID", r.aaguid],
      ["Authenticator", r.authenticatorName],
      ["User verified", parsed?.flags.userVerified],
      ["Backup eligible (syncable)", parsed?.flags.backupEligible],
      ["Backed up", parsed?.flags.backedUp],
      ["prf in extension results", r.prfInExtensionResults],
      ["prf.enabled", r.prfEnabled],
      ["PRF results at create", r.prfResultsAtCreate],
      ["PRF result form", r.prfResultForm],
      ["PRF fingerprint at create", r.prfFingerprintAtCreate],
      ["prf extension shape", r.prfShape],
    ],
    errs.length ? { name: "Some fields could not be read", message: errs.join("; ") } : undefined,
    "The passkey was created.",
  );
}

// --------------------------------------------------------- reads (3, 4)

function startGet(allow: boolean): Promise<PublicKeyCredential> {
  if (typeof PublicKeyCredential === "undefined" || !navigator.credentials?.get) {
    return Promise.reject({ name: "NotSupported", message: "This browser has no WebAuthn (navigator.credentials.get)." });
  }
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: crypto.getRandomValues(new Uint8Array(32)),
    rpId: location.hostname,
    userVerification: "required",
    timeout: TIMEOUT_MS,
    extensions: { prf: { eval: { first: SALT } } } as AuthenticationExtensionsClientInputs,
  };
  if (allow && probeCredential) {
    publicKey.allowCredentials = [
      {
        type: "public-key",
        id: probeCredential.rawId,
        ...(probeCredential.transports.length
          ? { transports: probeCredential.transports as AuthenticatorTransport[] }
          : {}),
      },
    ];
  }
  return navigator.credentials.get({ publicKey }).then((c) => {
    if (!c) throw new Error("get() returned null");
    return c as PublicKeyCredential;
  });
}

async function readResult(p: Promise<PublicKeyCredential>): Promise<{ r: ReadResult; digest?: string }> {
  const at = new Date().toISOString();
  // Only the ceremony's rejection is a failed read; after it resolves, each
  // field that cannot be read is recorded against that field.
  let cred: PublicKeyCredential;
  try {
    cred = await p;
  } catch (e) {
    return { r: { at, ok: false, error: errorInfo(e) } };
  }
  const errs: string[] = [];
  const field = fieldReader(errs);
  const rawId = field("rawId", () => cred.rawId);
  const idPrefix = rawId ? field("rawId (encode)", () => b64url(rawId).slice(0, 12)) : undefined;
  const flags = field("authenticator data", () =>
    parseAuthData(new Uint8Array((cred.response as AuthenticatorAssertionResponse).authenticatorData)).flags,
  );
  const attachment = field("authenticatorAttachment", () => cred.authenticatorAttachment ?? null);
  const prf = await readPrf(cred);
  errs.push(...prf.errors);
  return {
    digest: prf.digest,
    r: {
      at,
      ok: true,
      credentialIdPrefix: idPrefix,
      sameAsStep2Credential: probeCredential && idPrefix ? probeCredential.idPrefix === idPrefix : null,
      authenticatorAttachment: attachment ?? null,
      userVerified: flags?.userVerified,
      prfResultsReturned: prf.first !== "absent",
      prfResultForm: prf.form,
      prfFingerprint: prf.fingerprint,
      prfShape: prf.shape,
      extensionResultKeys: prf.keys,
      processingErrors: errs,
    },
  };
}

function fieldErrors(r: ReadResult): ErrorInfo | undefined {
  return r.processingErrors?.length
    ? { name: "Some fields could not be read", message: r.processingErrors.join("; ") }
    : undefined;
}

function readRows(r: ReadResult): Row[] {
  return [
    ["Credential id (prefix)", r.credentialIdPrefix],
    ["Same passkey as step 2", r.sameAsStep2Credential ?? "no step-2 passkey on this page"],
    ["authenticatorAttachment", r.authenticatorAttachment],
    ["User verified", r.userVerified],
    ["PRF results returned", r.prfResultsReturned],
    ["PRF result form", r.prfResultForm],
    ["PRF fingerprint", r.prfFingerprint],
    ["prf extension shape", r.prfShape],
  ];
}

function renderReadTwice(note?: string): void {
  const { first, second } = results.readTwice;
  const rows: Row[] = [];
  const errs: string[] = [];
  for (const [label, r] of [["Read 1", first], ["Read 2", second]] as const) {
    if (!r) { rows.push([label, "not run yet"]); continue; }
    if (!r.ok) { rows.push([label, "failed"]); errs.push(`${label}: ${r.error!.name}: ${r.error!.message}`); continue; }
    rows.push(
      [`${label}: PRF results returned`, r.prfResultsReturned],
      [`${label}: PRF result form`, r.prfResultForm],
      [`${label}: PRF fingerprint`, r.prfFingerprint],
    );
    if (r.processingErrors?.length) errs.push(`${label}: ${r.processingErrors.join("; ")}`);
  }
  results.readTwice.equal =
    digests.first && digests.second ? digests.first === digests.second : null;
  rows.push(["Read 1 and read 2 outputs equal", results.readTwice.equal ?? "needs two PRF results"]);
  if (digests.create && (digests.first || digests.second)) {
    rows.push(["Equal to the PRF output at create", (digests.first ?? digests.second) === digests.create]);
  }
  render("out-read", rows, errs.length ? { name: "Read problems", message: errs.join("; ") } : undefined, note);
}

function runReadTwice(which: "first" | "second", btn: HTMLButtonElement): void {
  if (!probeCredential) return;
  busy(btn, true);
  const p = startGet(true); // no await before the ceremony
  renderReadTwice(`Waiting for the passkey prompt (read ${which === "first" ? 1 : 2})…`);
  readResult(p)
    .then(({ r, digest }) => {
      results.readTwice[which] = r;
      if (digest) digests[which] = digest;
      else delete digests[which];
      renderReadTwice();
    })
    .finally(() => busy(btn, false));
}

let discoverableRuns = 0;

function runDiscoverable(btn: HTMLButtonElement): void {
  busy(btn, true);
  const p = startGet(false); // no await before the ceremony
  const n = ++discoverableRuns;
  const holder = document.createElement("div");
  holder.id = `out-any-${n}`;
  holder.className = "probe-run";
  const h = document.createElement("p");
  h.className = "probe-run-h";
  h.textContent = `Run ${n} · ${new Date().toLocaleTimeString()}`;
  $("out-any").prepend(h, holder);
  render(holder.id, [], undefined, "Waiting for the passkey prompt…");
  readResult(p)
    .then(({ r }) => {
      results.readDiscoverable.push(r);
      render(holder.id, r.ok ? readRows(r) : [], r.error ?? fieldErrors(r));
    })
    .finally(() => busy(btn, false));
}

// ----------------------------------------------------------- step 5: copy

function summary(): string {
  const yn = (v: unknown) => (v === true ? "yes" : v === false ? "no" : v == null ? "—" : String(v));
  const lines = [`Nido PRF probe v${PROBE_VERSION} · ${new Date().toISOString()}`, `Page: ${results.page}`];
  const env = results.environment;
  if (env) {
    lines.push(`UA: ${env.userAgent}`);
    const caps = env.getClientCapabilities;
    const prfCap =
      caps && typeof caps === "object" && !Array.isArray(caps) ? ((caps as Record<string, Json>)["extension:prf"] ?? "not listed") : caps;
    lines.push(
      `Platform authenticator: ${yn(env.isUserVerifyingPlatformAuthenticatorAvailable)} · capabilities extension:prf: ${yn(prfCap)}`,
    );
  } else lines.push("Environment: not run");
  const c = results.create;
  if (!c) lines.push("Create: not run");
  else if (!c.ok) lines.push(`Create: failed (${(c.error as ErrorInfo).name}: ${(c.error as ErrorInfo).message})`);
  else
    lines.push(
      `Create: ${c.authenticatorName} (${c.aaguid}), attachment ${yn(c.authenticatorAttachment)}, prf.enabled ${yn(c.prfEnabled)}, results at create ${yn(c.prfResultsAtCreate)}${c.prfResultsAtCreate ? ` (${c.prfResultForm})` : ""}${c.prfFingerprintAtCreate ? ` fp ${c.prfFingerprintAtCreate}` : ""}${(c.processingErrors as string[] | undefined)?.length ? ` · field errors: ${(c.processingErrors as string[]).join("; ")}` : ""}`,
    );
  const one = (r: ReadResult | null) =>
    !r ? "not run" : !r.ok ? `failed (${r.error!.name}: ${r.error!.message})` : `PRF ${yn(r.prfResultsReturned)}${r.prfResultsReturned ? ` (${r.prfResultForm})` : ""}${r.prfFingerprint ? ` fp ${r.prfFingerprint}` : ""}${r.processingErrors?.length ? ` · field errors: ${r.processingErrors.join("; ")}` : ""}`;
  lines.push(`Read 1: ${one(results.readTwice.first)} · Read 2: ${one(results.readTwice.second)} · equal ${yn(results.readTwice.equal)}`);
  if (!results.readDiscoverable.length) lines.push("Any-probe-passkey read: not run");
  results.readDiscoverable.forEach((r, i) =>
    lines.push(`Any-probe-passkey read ${i + 1}: ${r.ok ? `id ${r.credentialIdPrefix}, attachment ${yn(r.authenticatorAttachment)}, ` : ""}${one(r)}`),
  );
  return lines.join("\n");
}

function copyText(): string {
  return `${summary()}\n\n${JSON.stringify(results, null, 2)}\n`;
}

function refreshCopy(): void {
  const ta = document.getElementById("copy-text") as HTMLTextAreaElement | null;
  if (ta) ta.value = copyText();
}

function runCopy(): void {
  const text = copyText();
  const ta = $("copy-text") as HTMLTextAreaElement;
  ta.value = text;
  const status = $("copy-status");
  const fallback = () => {
    ta.focus();
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    status.textContent = ok
      ? "Copied."
      : "Could not copy automatically: the text is selected below, copy it by hand.";
  };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(
      () => { status.textContent = "Copied."; },
      (e) => {
        const ei = errorInfo(e);
        status.textContent = `Clipboard refused (${ei.name}: ${ei.message}); trying another way…`;
        fallback();
      },
    );
  } else fallback();
}

// ------------------------------------------------------------------ wire

$("salt").textContent = SALT_HEX;
$("probe-version").textContent = PROBE_VERSION;
$("rp-id").textContent = location.hostname;
$("btn-env").addEventListener("click", (ev) => {
  const btn = ev.currentTarget as HTMLButtonElement;
  busy(btn, true);
  runEnvironment()
    .catch((e) => render("out-env", [], errorInfo(e)))
    .finally(() => busy(btn, false));
});
$("btn-create").addEventListener("click", (ev) => runCreate(ev.currentTarget as HTMLButtonElement));
$("btn-read-1").addEventListener("click", (ev) => runReadTwice("first", ev.currentTarget as HTMLButtonElement));
$("btn-read-2").addEventListener("click", (ev) => runReadTwice("second", ev.currentTarget as HTMLButtonElement));
$("btn-any").addEventListener("click", (ev) => runDiscoverable(ev.currentTarget as HTMLButtonElement));
$("btn-copy").addEventListener("click", runCopy);
window.addEventListener("error", (ev) => render("out-page", [], errorInfo(ev.error ?? ev.message)));
window.addEventListener("unhandledrejection", (ev) => render("out-page", [], errorInfo(ev.reason)));
refreshCopy();
