/**
 * The Security page's post-quantum key card (`#pq-cell` in
 * pages/security/index.astro).
 *
 * The card is hidden unless `verifierSource` finds a verifier, or this page
 * offers the preview test-stack setting. With a registered verifier it offers
 * a backup key; with the test stack's, a test key that only signs XLM
 * transfers. An enrolled key is listed with its storage and verifier, and can
 * be removed.
 *
 * - A backup key's 24 words are shown first, and three of them typed back,
 *   before the passkey approves adding it: the phrase is its custody, so it
 *   needs no WebAuthn PRF. A copy sealed with the passkey's PRF output is an
 *   option on top. Signing with a key this device keeps no copy of asks for
 *   the phrase.
 * - A test key's words are shown once after it is added, and the card asks
 *   for them until three are typed back.
 * - On testnet builds the key can also sign a 0 XLM transfer alone, beside
 *   the passkey, with the costs shown.
 */

import { NETWORK_NAME, NETWORK_PASSPHRASE, EXPLORER_BASE } from "../network";
import { confirmationPositions, confirmsPhrase, seedToMnemonic } from "./custody";
import {
  enrolKey,
  forgetStoredKey,
  loadStoredKey,
  newBackupSeed,
  NoPrf,
  readOnChainKey,
  readTestGrant,
  registryReads,
  removeKey,
  removeTestGrant,
  saveStoredKey,
  seedFromPhrase,
  settleStoredKey,
  transferWithKey,
  transferWithPasskey,
  unlockSeed,
  type OnChainKey,
  type StoredKey,
} from "./chain";
import { KeySignatureRefused, type KeySignedCall } from "../primaryPasskeySigner";
import { setTestStackEnabled, testStackEnabled, testStackOffered } from "./testStack";
import { verifierSource, type VerifierSource } from "./verifierSource";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;

function show(id: string, on: boolean): void {
  const el = $(id);
  if (el) el.hidden = !on;
}
function text(id: string, value: string): void {
  const el = $(id);
  if (el) el.textContent = value;
}

const ACTIONS = [
  "pq-add",
  "pq-remove",
  "pq-stray-remove",
  "pq-devraw",
  "pq-reveal",
  "pq-sign",
  "pq-sign-passkey",
  "pq-tamper",
  "pq-written",
  "pq-confirm",
  "pq-show-again",
  "pq-draft-cancel",
  "pq-enter-ok",
  "pq-enter-cancel",
];

/** What the key signs once its seed is in hand. */
type KeyAction = "sign" | "tamper";

interface CardState {
  account: string;
  source: VerifierSource | null;
  onChain: OnChainKey | null;
  /** A test key's grant left on the account while the source is registered. */
  strayGrant: { grantId: number; ruleId: number } | null;
  stored: StoredKey | null;
  /** The phrase while it is on screen; never stored. */
  phrase: string | null;
  /** A backup key not yet enrolled: its seed, while its phrase is shown and
   *  confirmed. Never stored. */
  draft: Uint8Array | null;
  /** The key action waiting for the holder to enter the phrase. */
  asking: KeyAction | null;
  /** Whether the words are hidden while the holder types some back. */
  confirming: boolean;
  positions: number[];
  busy: boolean;
}

let state: CardState | null = null;

/** The key-signed transfers are sent from a Friendbot-funded key, so they
 *  are offered on testnet builds only. */
const TRY_KEY = NETWORK_NAME === "testnet";

/** This browser's record of the key the chain holds, if it is that key. */
function ownKey(s: CardState): StoredKey | null {
  return s.stored && s.onChain && s.stored.record.commitment === s.onChain.commitment ? s.stored : null;
}

function shortHex(hex: string): string {
  return `${hex.slice(0, 8)}…${hex.slice(-6)}`;
}

function txLink(hash: string): HTMLAnchorElement {
  const a = document.createElement("a");
  a.href = `${EXPLORER_BASE}/tx/${hash}`;
  a.target = "_blank";
  a.rel = "noopener";
  a.textContent = `${hash.slice(0, 10)}…`;
  return a;
}

function status(message: string): void {
  text("pq-status", message);
}

function fail(err: unknown): void {
  status("");
  text("pq-error-text", err instanceof Error ? err.message : String(err));
  show("pq-error", true);
}

function render(): void {
  const s = state;
  if (!s) return;
  const offered = testStackOffered();
  const registered = s.source?.kind === "registered";
  show("pq-cell", s.source !== null || offered);
  show("pq-test-toggle-row", offered && !registered);
  const toggle = $<HTMLInputElement>("pq-test-toggle");
  if (toggle) toggle.checked = testStackEnabled();

  const test = s.source?.kind === "test";
  text("pq-section-label", registered ? "Post-quantum backup key" : "Post-quantum key");
  text("pq-title", test ? "Post-quantum test key" : "Post-quantum backup key");
  show("pq-body", s.source !== null);
  show("pq-test-note", test);

  const enrolled = s.onChain !== null;
  const chip = $("pq-chip");
  if (chip) {
    chip.className = `chip ${enrolled ? (test ? "warn" : "good") : "mut"}`;
    chip.textContent = enrolled ? (test ? "Test" : "On") : test ? "Test" : "Off";
  }
  text(
    "pq-sub",
    !s.source
      ? "Try an ML-DSA-65 key on this preview with the Perch test stack's verifier."
      : enrolled
        ? test
          ? "An ML-DSA-65 key that can sign XLM transfers from this Nido."
          : "An ML-DSA-65 key that can also administer this Nido, if your passkey is ever lost or broken."
        : test
          ? "Add an ML-DSA-65 key that can sign XLM transfers from this Nido."
          : "Add a second key, made to resist quantum computers, that can also administer this Nido.",
  );

  const pending = s.stored?.pendingUntil !== undefined && !enrolled;
  const add = $<HTMLButtonElement>("pq-add");
  if (add) {
    add.hidden = enrolled || s.source === null || s.draft !== null;
    add.textContent = test ? "Add a test key" : "Add a backup key";
    add.disabled = s.busy || pending;
  }
  if (pending) status("Your last change may still be landing. Reload in a few minutes.");
  show("pq-remove", enrolled);
  show("pq-stray", s.strayGrant !== null);

  const stored = ownKey(s);
  show("pq-key", enrolled);
  if (enrolled) {
    const commitment = s.onChain!.commitment;
    text("pq-key-id", commitment ? `ML-DSA-65 · sha256 ${shortHex(commitment)}` : "ML-DSA-65");
    const custody = stored?.record.custody.kind;
    text(
      "pq-custody",
      test
        ? !stored
          ? "Not on this device: its seed was added elsewhere"
          : custody === "prf"
            ? "Encrypted with your passkey"
            : "Dev fallback: unencrypted in this browser"
        : custody === "prf"
          ? "Your 24 words, and a copy here that your passkey unlocks"
          : "Your 24 words only. This device keeps no copy.",
    );
    text("pq-verifier", s.source ? `${s.source.verifierName}${test ? " (test stack)" : ""}` : "");
  }
  const unconfirmed = stored?.record.backupConfirmed === false;
  show("pq-nag", unconfirmed && s.phrase === null);
  show("pq-test-actions", enrolled && TRY_KEY && (!test || stored !== null));
  show("pq-enter", s.asking !== null);
  text("pq-enter-ok", s.asking === "tamper" ? "Check with these words" : "Sign with these words");
  text("pq-sign", test ? "Sign a test transfer with this key" : "Sign a call with this key alone");
  text("pq-sign-passkey", test ? "Same transfer with your passkey" : "Same call with your passkey");
  text(
    "pq-cost-what",
    test
      ? "Both send 0 XLM from this Nido to itself; the key calls the XLM token under its grant, the passkey through your Nido."
      : "Both have your Nido send 0 XLM to itself (execute), the key under its backup rule and the passkey under its own.",
  );

  show("pq-phrase-box", s.phrase !== null && !s.confirming);
  show("pq-confirm-box", s.phrase !== null && s.confirming);
  text(
    "pq-phrase-intro",
    s.draft
      ? "These 24 words are your backup key. Write them down and keep them offline. Nido shows them once, and you'll type three of them back before the key is added."
      : "These 24 words are the key. Write them down and keep them offline: they are the only copy that survives losing your passkey.",
  );
  show("pq-keep-row", s.draft !== null);
  show("pq-draft-cancel", s.draft !== null);
  text("pq-confirm", s.draft ? "Confirm and add the key" : "Confirm backup");
  const list = $("pq-phrase");
  if (list) {
    list.replaceChildren(
      ...(s.phrase ?? "").split(" ").filter(Boolean).map((w) => {
        const li = document.createElement("li");
        li.textContent = w;
        return li;
      }),
    );
  }
  const inputs = $("pq-confirm-inputs");
  if (inputs && s.confirming && inputs.childElementCount === 0) {
    inputs.replaceChildren(
      ...s.positions.map((p) => {
        const label = document.createElement("label");
        label.textContent = `Word ${p}`;
        const input = document.createElement("input");
        input.dataset.position = String(p);
        input.autocomplete = "off";
        input.spellcheck = false;
        label.append(input);
        return label;
      }),
    );
  }
  if (!s.confirming && inputs) inputs.replaceChildren();

  for (const id of ACTIONS) {
    const b = $<HTMLButtonElement>(id);
    if (b && id !== "pq-add") b.disabled = s.busy;
  }
}

function renderCost(kind: "key" | "passkey", r: KeySignedCall): void {
  show("pq-cost", true);
  show("pq-cost-note", true);
  text(`pq-cost-${kind}-instructions`, r.instructions.toLocaleString("en-US"));
  text(`pq-cost-${kind}-fee`, `${(Number(r.resourceFee) / 1e7).toFixed(7)} XLM`);
  text(`pq-cost-${kind}-sig`, `${r.sigDataBytes.toLocaleString("en-US")} B`);
  text(`pq-cost-${kind}-tx`, `${r.txBytes.toLocaleString("en-US")} B`);
  const cell = $(`pq-cost-${kind}-hash`);
  if (cell && r.hash) cell.replaceChildren(txLink(r.hash));
}

/** Read the chain and this browser, settle a pending enrolment, render. */
async function refresh(): Promise<void> {
  const s = state;
  if (!s) return;
  s.source = await verifierSource({ network: NETWORK_PASSPHRASE, reads: registryReads }).catch(() => null);
  s.onChain = s.source ? await readOnChainKey(s.account, s.source) : null;
  s.strayGrant = s.source?.kind === "registered" ? await readTestGrant(s.account).catch(() => null) : null;
  let stored = s.source ? loadStoredKey(s.account, s.source.kind) : null;
  if (stored && s.source) {
    const outcome = settleStoredKey(stored, s.onChain?.commitment ?? null, Date.now());
    if (outcome === "drop") {
      forgetStoredKey(s.account, s.source.kind);
      stored = null;
    } else if (outcome === "keep" && stored.pendingUntil !== undefined) {
      stored = { record: stored.record };
      saveStoredKey(s.account, s.source.kind, stored);
    }
  }
  s.stored = stored;
  render();
}

async function run(work: () => Promise<void>): Promise<void> {
  const s = state;
  if (!s || s.busy) return;
  s.busy = true;
  show("pq-error", false);
  render();
  try {
    await work();
  } catch (err) {
    fail(err);
  } finally {
    s.busy = false;
    render();
  }
}

/** A backup key: its words first. Nothing is enrolled until three of them
 *  are typed back (`addBackup`). */
function startBackup(): void {
  const s = state!;
  const { seed, phrase } = newBackupSeed();
  s.draft = seed;
  s.phrase = phrase;
  s.confirming = false;
  show("pq-error", false);
  status("");
  render();
}

/** The confirmed backup key, enrolled with one passkey approval. On a failure
 *  the words stay up, so the holder can try again with the same ones. */
async function addBackup(): Promise<void> {
  const s = state!;
  const keepCopy = $<HTMLInputElement>("pq-keep")?.checked ?? false;
  await enrolKey(s.account, s.source!, { seed: s.draft!, keepCopy, allowDevRaw: false, onProgress: status });
  s.draft = null;
  s.phrase = null;
  s.confirming = false;
  await refresh();
  status(
    ownKey(s)?.record.custody.kind === "prf"
      ? "Added. Your 24 words are its backup, and this device keeps a copy your passkey unlocks."
      : "Added. Your 24 words are its backup. This device keeps no copy.",
  );
}

/** Do `action` with the key's seed: unlocked with the passkey where this
 *  device keeps a copy, else from the phrase the holder enters. */
async function withKey(action: KeyAction): Promise<void> {
  const s = state!;
  const own = ownKey(s);
  if (own && own.record.custody.kind !== "phrase") {
    status("Approve with your passkey to unlock the key. The key signs; your passkey doesn't.");
    let seed: Uint8Array | null = null;
    try {
      seed = await unlockSeed(s.account, own.record);
    } catch (err) {
      if (s.source?.kind !== "registered") throw err;
    }
    if (seed) return keyAction(action, seed);
    s.asking = action;
    status("Your passkey didn't unlock the copy here. Enter the 24 words instead.");
    return;
  }
  if (s.source?.kind !== "registered") throw new Error("This device has no copy of the test key.");
  s.asking = action;
  status("");
}

async function keyAction(action: KeyAction, seed: Uint8Array): Promise<void> {
  const s = state!;
  if (action === "sign") {
    status("Signing with the ML-DSA key and submitting…");
    renderCost("key", await transferWithKey(s.account, s.source!, s.onChain!, seed));
    status(
      s.source!.kind === "registered"
        ? "Submitted: your Nido accepted the ML-DSA signature under its backup rule."
        : "Submitted: your Nido accepted the ML-DSA signature.",
    );
    return;
  }
  show("pq-tamper-result", true);
  try {
    await transferWithKey(s.account, s.source!, s.onChain!, seed, true);
    text("pq-tamper-result", "The tampered signature was NOT refused.");
  } catch (err) {
    if (!(err instanceof KeySignatureRefused)) throw err;
    text("pq-tamper-result", `Refused, as it should be: ${err.message.slice(0, 160)}`);
  }
  status("");
}

async function enrol(allowDevRaw: boolean): Promise<void> {
  const s = state!;
  show("pq-noprf", false);
  try {
    const out = await enrolKey(s.account, s.source!, { allowDevRaw, onProgress: status });
    s.phrase = out.phrase;
    s.confirming = false;
    status("Added. Write down the 24 words below.");
  } catch (err) {
    await refresh().catch(() => {});
    if (err instanceof NoPrf && s.source?.kind === "test") {
      status("");
      show("pq-noprf", true);
      return;
    }
    throw err;
  }
  await refresh();
}

function wire(): void {
  $("pq-test-toggle")?.addEventListener("change", (e) => {
    setTestStackEnabled((e.target as HTMLInputElement).checked);
    void run(refresh);
  });
  $("pq-add")?.addEventListener("click", () => {
    if (state?.source?.kind === "registered") startBackup();
    else void run(() => enrol(false));
  });
  $("pq-draft-cancel")?.addEventListener("click", () => {
    const s = state!;
    s.draft = null;
    s.phrase = null;
    s.confirming = false;
    status("Cancelled. Nothing was added.");
    render();
  });
  $("pq-enter-ok")?.addEventListener("click", () =>
    void run(async () => {
      const s = state!;
      const input = $<HTMLTextAreaElement>("pq-enter-phrase");
      const seed = seedFromPhrase(input?.value ?? "", s.onChain!.commitment);
      if (input) input.value = "";
      const action = s.asking!;
      s.asking = null;
      await keyAction(action, seed);
    }),
  );
  $("pq-enter-cancel")?.addEventListener("click", () => {
    const s = state!;
    s.asking = null;
    const input = $<HTMLTextAreaElement>("pq-enter-phrase");
    if (input) input.value = "";
    render();
  });
  $("pq-devraw")?.addEventListener("click", () => void run(() => enrol(true)));
  $("pq-remove")?.addEventListener("click", () =>
    void run(async () => {
      const s = state!;
      status("Approve with your passkey to remove the key…");
      await removeKey(s.account, s.source!, s.onChain!);
      s.phrase = null;
      s.asking = null;
      status("Removed.");
      await refresh();
    }),
  );
  $("pq-stray-remove")?.addEventListener("click", () =>
    void run(async () => {
      const s = state!;
      status("Approve with your passkey to remove the test key…");
      await removeTestGrant(s.account, s.strayGrant!.grantId);
      status("Removed the test key.");
      await refresh();
    }),
  );
  $("pq-reveal")?.addEventListener("click", () =>
    void run(async () => {
      const s = state!;
      status("Approve with your passkey to unlock the key…");
      s.phrase = seedToMnemonic(await unlockSeed(s.account, ownKey(s)!.record));
      s.confirming = false;
      status("");
    }),
  );
  $("pq-written")?.addEventListener("click", () => {
    const s = state!;
    s.confirming = true;
    s.positions = confirmationPositions();
    render();
  });
  $("pq-show-again")?.addEventListener("click", () => {
    state!.confirming = false;
    render();
  });
  $("pq-confirm")?.addEventListener("click", () => {
    const s = state!;
    const answers: Record<number, string> = {};
    for (const input of document.querySelectorAll<HTMLInputElement>("#pq-confirm-inputs input")) {
      answers[Number(input.dataset.position)] = input.value;
    }
    if (s.draft) {
      if (!s.phrase || !confirmsPhrase(s.phrase, answers)) {
        text("pq-confirm-msg", "Those words don't match your backup.");
        return;
      }
      text("pq-confirm-msg", "");
      void run(addBackup);
      return;
    }
    const own = ownKey(s);
    if (s.phrase && own && s.source && confirmsPhrase(s.phrase, answers)) {
      s.stored = { record: { ...own.record, backupConfirmed: true } };
      saveStoredKey(s.account, s.source.kind, s.stored);
      s.phrase = null;
      s.confirming = false;
      text("pq-confirm-msg", "");
      status("Backup confirmed.");
      render();
    } else {
      text("pq-confirm-msg", "Those words don't match your backup.");
    }
  });
  $("pq-sign")?.addEventListener("click", () => void run(() => withKey("sign")));
  $("pq-sign-passkey")?.addEventListener("click", () =>
    void run(async () => {
      status("Approve with your passkey to make the same call…");
      renderCost("passkey", await transferWithPasskey(state!.account));
      status("Submitted with your passkey.");
    }),
  );
  $("pq-tamper")?.addEventListener("click", () => void run(() => withKey("tamper")));
}

/** Mount the card for `account`. Errors reading the chain leave it hidden. */
export async function mountPqKeyCard(account: string | null): Promise<void> {
  if (!account) return;
  state = {
    account,
    source: null,
    onChain: null,
    strayGrant: null,
    stored: null,
    phrase: null,
    draft: null,
    asking: null,
    confirming: false,
    positions: [],
    busy: false,
  };
  wire();
  await refresh().catch(() => {
    state!.source = null;
    render();
  });
}
