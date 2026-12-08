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

interface ReadResult {
  at: string;
  ok: boolean;
  error?: ErrorInfo;
  credentialIdPrefix?: string;
  sameAsStep2Credential?: boolean | null;
  authenticatorAttachment?: string | null;
  userVerified?: boolean;
  prfResultsReturned?: boolean;
  prfFingerprint?: string | null;
  extensionResultKeys?: string[];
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
  probe: "nido-prf-probe/1",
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

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", buf));
}

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

/** The PRF entry of the client extension results, read defensively: older
 *  type definitions and some browsers omit it entirely. */
function prfOf(cred: PublicKeyCredential): {
  present: boolean;
  enabled?: boolean;
  first?: ArrayBuffer;
  keys: string[];
} {
  const ext = cred.getClientExtensionResults() as Record<string, unknown>;
  const prf = ext.prf as { enabled?: boolean; results?: { first?: ArrayBuffer } } | undefined;
  return {
    present: prf !== undefined,
    enabled: prf?.enabled,
    first: prf?.results?.first,
    keys: Object.keys(ext),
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
  navigator.credentials
    .create(options)
    .then(async (c) => {
      const cred = c as PublicKeyCredential | null;
      if (!cred) throw new Error("create() returned null");
      const resp = cred.response as AuthenticatorAttestationResponse;
      let ad: Uint8Array;
      if (typeof resp.getAuthenticatorData === "function") ad = new Uint8Array(resp.getAuthenticatorData());
      else ad = cborAuthData(resp.attestationObject);
      const { flags, aaguid } = parseAuthData(ad);
      const transports = typeof resp.getTransports === "function" ? resp.getTransports() : null;
      const prf = prfOf(cred);
      let fp: string | null = null;
      if (prf.first) {
        digests.create = await sha256Hex(prf.first);
        fp = digests.create.slice(0, 8);
      }
      const idPrefix = b64url(cred.rawId).slice(0, 12);
      probeCredential = { rawId: cred.rawId, transports: transports ?? [], idPrefix };
      results.create = {
        ok: true,
        userName,
        rpId: location.hostname,
        credentialIdPrefix: idPrefix,
        authenticatorAttachment: cred.authenticatorAttachment ?? null,
        transports: transports ?? "getTransports() does not exist",
        aaguid,
        authenticatorName: authenticatorName(aaguid),
        flags,
        prfInExtensionResults: prf.present,
        prfEnabled: prf.enabled ?? null,
        prfResultsAtCreate: !!prf.first,
        prfFingerprintAtCreate: fp,
        extensionResultKeys: prf.keys,
      };
      const r = results.create;
      render("out-create", [
        ["Passkey user name", r.userName],
        ["Credential id (prefix)", r.credentialIdPrefix],
        ["authenticatorAttachment", r.authenticatorAttachment],
        ["getTransports()", r.transports],
        ["AAGUID", r.aaguid],
        ["Authenticator", r.authenticatorName],
        ["User verified", flags.userVerified],
        ["Backup eligible (syncable)", flags.backupEligible],
        ["Backed up", flags.backedUp],
        ["prf in extension results", r.prfInExtensionResults],
        ["prf.enabled", r.prfEnabled],
        ["PRF results at create", r.prfResultsAtCreate],
        ["PRF fingerprint at create", r.prfFingerprintAtCreate],
      ]);
      for (const id of ["btn-read-1", "btn-read-2"]) ($(id) as HTMLButtonElement).disabled = false;
    })
    .catch((e) => {
      const error = errorInfo(e);
      results.create = { ok: false, error };
      render("out-create", [], error, "The passkey was not created. A cancelled or refused prompt is a result too.");
    })
    .finally(() => busy(btn, false));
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
  try {
    const cred = await p;
    const resp = cred.response as AuthenticatorAssertionResponse;
    const { flags } = parseAuthData(new Uint8Array(resp.authenticatorData));
    const prf = prfOf(cred);
    const digest = prf.first ? await sha256Hex(prf.first) : undefined;
    const idPrefix = b64url(cred.rawId).slice(0, 12);
    return {
      digest,
      r: {
        at,
        ok: true,
        credentialIdPrefix: idPrefix,
        sameAsStep2Credential: probeCredential ? probeCredential.idPrefix === idPrefix : null,
        authenticatorAttachment: cred.authenticatorAttachment ?? null,
        userVerified: flags.userVerified,
        prfResultsReturned: !!prf.first,
        prfFingerprint: digest ? digest.slice(0, 8) : null,
        extensionResultKeys: prf.keys,
      },
    };
  } catch (e) {
    return { r: { at, ok: false, error: errorInfo(e) } };
  }
}

function readRows(r: ReadResult): Row[] {
  return [
    ["Credential id (prefix)", r.credentialIdPrefix],
    ["Same passkey as step 2", r.sameAsStep2Credential ?? "no step-2 passkey on this page"],
    ["authenticatorAttachment", r.authenticatorAttachment],
    ["User verified", r.userVerified],
    ["PRF results returned", r.prfResultsReturned],
    ["PRF fingerprint", r.prfFingerprint],
  ];
}

function renderReadTwice(note?: string): void {
  const { first, second } = results.readTwice;
  const rows: Row[] = [];
  const errs: string[] = [];
  for (const [label, r] of [["Read 1", first], ["Read 2", second]] as const) {
    if (!r) { rows.push([label, "not run yet"]); continue; }
    if (!r.ok) { rows.push([label, "failed"]); errs.push(`${label}: ${r.error!.name}: ${r.error!.message}`); continue; }
    rows.push([`${label}: PRF results returned`, r.prfResultsReturned], [`${label}: PRF fingerprint`, r.prfFingerprint]);
  }
  results.readTwice.equal =
    digests.first && digests.second ? digests.first === digests.second : null;
  rows.push(["Read 1 and read 2 outputs equal", results.readTwice.equal ?? "needs two PRF results"]);
  if (digests.create && (digests.first || digests.second)) {
    rows.push(["Equal to the PRF output at create", (digests.first ?? digests.second) === digests.create]);
  }
  render("out-read", rows, errs.length ? { name: "Read failed", message: errs.join("; ") } : undefined, note);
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
      render(holder.id, r.ok ? readRows(r) : [], r.error);
    })
    .finally(() => busy(btn, false));
}

// ----------------------------------------------------------- step 5: copy

function summary(): string {
  const yn = (v: unknown) => (v === true ? "yes" : v === false ? "no" : v == null ? "—" : String(v));
  const lines = [`Nido PRF probe · ${new Date().toISOString()}`, `Page: ${results.page}`];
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
      `Create: ${c.authenticatorName} (${c.aaguid}), attachment ${yn(c.authenticatorAttachment)}, prf.enabled ${yn(c.prfEnabled)}, results at create ${yn(c.prfResultsAtCreate)}${c.prfFingerprintAtCreate ? ` fp ${c.prfFingerprintAtCreate}` : ""}`,
    );
  const one = (r: ReadResult | null) =>
    !r ? "not run" : !r.ok ? `failed (${r.error!.name}: ${r.error!.message})` : `PRF ${yn(r.prfResultsReturned)}${r.prfFingerprint ? ` fp ${r.prfFingerprint}` : ""}`;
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
