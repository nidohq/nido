// Runtime for the "My Nido" switcher popover. Extracted from MyNidoMenu.astro so
// multiple triggers (landing pill, account topbar chip, desktop sidebar chip)
// share one implementation. Each `.mynido` root is mounted independently; every
// query is scoped to the root (no global IDs).
import {
  loadAccounts,
  loadUnfinishedAccounts,
  loadAccountName,
  saveAccountName,
  activateAccount,
  removePendingAccount,
  loadCredential,
  hex2buf,
  lookupName,
  fetchRegistryAddress,
} from "@nidohq/passkey-sdk";
import { buildMyNidoModel, type MyNidoRow } from "./myNidoModel";
import { nidoRowHref, accountShareUrl } from "./accountLinks";
import { resolveMissingNames } from "./resolveMyNidoNames";
import { fetchXlmBalance } from "./balance";
import { cachedRead, xlmBalanceKey } from "./pageCache";
import { avatarBackground } from "./avatarStyle";
import { shortAddr } from "./address";
import { formatXlm } from "./money";
import { createNido } from "./createNido";
import { migrateOriginList, ownAccount, requestBridgeSync } from "./nidoSharedStorage";
import { RPC_URL, NETWORK_PASSPHRASE } from "./network";
import { allowAccountCreation, INVITE_URL } from "./allowAccountCreation";
import { noteOnApex, onApex, removeOnApex, startProofOnApex, syncApexList } from "./registry/apexRegistry";
import type { Entry } from "@nidohq/registry/types";
import { registryError } from "./registry/core";
import { accountDeployed, verifyNewNidoAccount } from "./newAccount/verifyNewAccount";
import { dropUnfinishableSetups } from "./pendingCleanup";
import { existingNidoTarget } from "./existingNido";


// Every "create a Nido" entry point this switcher offers (first-time setup
// and "create another") shows a "Coming soon" state on hostnames
// account creation isn't open on yet (see allowAccountCreation.ts).
const creationOpen = allowAccountCreation(window.location.hostname);

// Resolve the name-registry contract id once per page load (memoized promise),
// shared across switcher instances. Only fetched if some row needs an on-chain
// name.
let nameRegistryIdPromise: Promise<string> | null = null;
export function nameRegistryId(): Promise<string> {
  return (nameRegistryIdPromise ??= fetchRegistryAddress("name-registry", {
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK_PASSPHRASE,
  }));
}

const esc = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

// On the apex: the registry's live entries once this page has synced them.
// Until then, and on every other origin, the menu shows the lists the apex
// projects from the registry (registry/apexList.ts).
let apexEntries: Entry[] | null = null;
const apex = onApex();

function menuLists(): { accounts: string[]; known: string[]; pending: { contractId: string; setupKey?: string }[] } {
  if (!apex || !apexEntries) {
    return { accounts: loadAccounts(), known: [], pending: loadUnfinishedAccounts() };
  }
  const secrets = new Map(loadUnfinishedAccounts().map((p) => [p.contractId, p.setupKey]));
  const of = (...states: Entry["state"][]) => apexEntries!.filter((e) => states.includes(e.state));
  return {
    accounts: of("owned-here").map((e) => e.key.address),
    known: of("known").map((e) => e.key.address),
    pending: of("pending", "unfinished").map((e) => {
      const setupKey = e.state === "pending" ? secrets.get(e.key.address) : undefined;
      return setupKey ? { contractId: e.key.address, setupKey } : { contractId: e.key.address };
    }),
  };
}

function removeHtml(row: MyNidoRow): string {
  if (!apex) return "";
  const label = esc(row.name ?? shortAddr(row.contractId, 6, 6));
  const confirm = row.status === "active" ? ` data-confirm="${label}"` : "";
  return `<button class="mn-remove" type="button" data-remove="${esc(row.contractId)}"${confirm}
    aria-label="Remove ${label} from this device">×</button>`;
}

function rowHtml(row: MyNidoRow): string {
  const av = `<span class="mn-av" style="background:${avatarBackground(row.contractId)}"><span class="st"></span></span>`;
  const title = esc(row.name ?? "Your Nido");
  const href = esc(nidoRowHref(window.location.host, row));
  if (row.status === "pending") {
    // Without its secret (expired) the setup is no longer in progress, but it
    // can still be finished if the account was created with this passkey.
    const meta = row.resumeKey ? "Finishing setup…" : "Setup not finished";
    return `<div class="mn-item"><a class="mn-row mn-pending" role="menuitem" href="${href}">${av}
      <span class="mn-main"><span class="mn-name">${title}</span><span class="mn-meta">${meta}</span></span>
      <span class="mn-chev">›</span></a>${removeHtml(row)}</div>`;
  }
  // A known account opens like any other, but this device can't sign for it
  // yet, so no dApp is offered it until its passkey shows it can
  // (lib/registry/proofFlow.ts).
  const known = row.status === "known";
  const meta = known ? "Not set up on this device" : esc(shortAddr(row.contractId, 6, 6));
  const prove = known && apex
    ? `<button class="mn-prove btn soft sm" type="button" data-prove="${esc(row.contractId)}">Set up here</button>`
    : "";
  return `<div class="mn-item"><a class="mn-row${known ? " mn-known" : ""}" role="menuitem" href="${href}" data-balance-for="${esc(row.contractId)}">${av}
    <span class="mn-main"><span class="mn-name">${title}</span><span class="mn-meta">${meta}</span></span>
    <span class="mn-bal"><span class="skeleton">&nbsp;</span></span>
    <span class="mn-chev">›</span></a>${prove}${removeHtml(row)}</div>`;
}

function existingNidoFormHtml(): string {
  return `<div class="mn-div"></div>
    <form class="mn-existing" novalidate>
      <div class="mn-existing-label">Already have a Nido?</div>
      <div class="mn-existing-row">
        <input class="input mono mn-existing-input" name="address" aria-label="Your Nido's C… address"
               placeholder="C… address" autocomplete="off" spellcheck="false" />
        <button class="btn acc sm" type="submit">Open</button>
      </div>
      <div class="mn-existing-err" role="status" aria-live="polite"></div>
    </form>`;
}

// Minimal inline Nest mark (matches Nest.astro: dashed coral + honey rings, teal dot).
function nestSvg(size: number): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 120 120" aria-hidden="true">
    <circle cx="60" cy="60" r="46" fill="none" stroke="var(--coral)" stroke-width="7" stroke-dasharray="14 9" stroke-linecap="round"/>
    <circle cx="60" cy="60" r="31" fill="none" stroke="var(--honey)" stroke-width="7" stroke-dasharray="11 8" stroke-linecap="round"/>
    <circle cx="60" cy="60" r="11" fill="var(--teal)"/></svg>`;
}

// Every mounted switcher registers here so ONE set of document-level listeners
// (outside-click, Escape) serves all instances, opening one closes the others,
// and a background promotion can refresh whichever panel happens to be open.
interface SwitcherInstance {
  root: HTMLElement;
  btn: HTMLElement;
  close: () => void;
  refreshIfOpen: () => void;
}
const instances: SwitcherInstance[] = [];
let globalListenersAttached = false;
let panelIdSeq = 0;
let sharedStorageSyncStarted = false;
let verifiedPending = false;
let pendingVerificationPromise: Promise<boolean> | null = null;
let rerunPendingVerification = false;

function refreshOpenSwitchers() {
  for (const inst of instances) inst.refreshIfOpen();
}

// Promote a pending account once it is deployed as this device's own: the
// account create_account makes for the passkey this origin registered for it.
// A contract at the address proves nothing by itself (anyone who has the setup
// secret can deploy there first), and without the passkey there is nothing to check,
// so such an account stays pending; resuming it on its own page settles it.
// The setup secret isn't needed for this, so a setup whose secret expired is
// promoted the same way. One whose secret expired and whose address holds no
// account can never finish, and is dropped first (pendingCleanup.ts).
async function verifyPendingAccounts(): Promise<boolean> {
  // The apex's own pass over its list finishes and drops setups there.
  if (apex) return false;
  let changed = await dropUnfinishableSetups({
    unfinished: loadUnfinishedAccounts,
    deployed: accountDeployed,
    remove: removePendingAccount,
  });
  const pending = loadUnfinishedAccounts();
  if (pending.length === 0) return changed;
  const active = new Set(loadAccounts());
  for (const { contractId } of pending) {
    if (active.has(contractId)) continue;
    const stored = loadCredential(contractId);
    if (!stored) continue;
    try {
      await verifyNewNidoAccount(contractId, hex2buf(stored.publicKey));
      activateAccount(contractId);
      changed = true;
    } catch {
      /* not deployed yet, unreadable, or not this passkey's account */
    }
  }
  return changed;
}

function queuePendingVerification(force = false) {
  if (pendingVerificationPromise) {
    if (force) rerunPendingVerification = true;
    return;
  }
  if (verifiedPending && !force) return;
  verifiedPending = true;
  pendingVerificationPromise = verifyPendingAccounts()
    .then((changed) => {
      if (!changed) return false;
      refreshOpenSwitchers();
      void requestBridgeSync();
      return true;
    })
    .finally(() => {
      pendingVerificationPromise = null;
      if (rerunPendingVerification) {
        rerunPendingVerification = false;
        queuePendingVerification(true);
      }
    });
}

// Once per page: sync with the apex's list (requestBridgeSync keeps retrying
// while the apex hasn't confirmed this origin's own account), and on the apex
// itself run the list's one-time migration.
function queueSharedStorageSync() {
  if (sharedStorageSyncStarted) return;
  sharedStorageSyncStarted = true;
  if (apex) {
    const sync = (again: boolean) =>
      syncApexList(again)
        .then(({ entries }) => {
          apexEntries = entries;
          refreshOpenSwitchers();
        })
        .catch(() => { });
    void sync(false);
    // The storage bridge, in a frame of this origin, adds what an account
    // origin hands the apex: take it into the registry.
    window.addEventListener("storage", (e) => {
      if (e.key === null || e.key.startsWith("nido:")) void sync(true);
    });
    return;
  }
  if (migrateOriginList(ownAccount(window.location))) refreshOpenSwitchers();
  void requestBridgeSync().then(({ changed }) => {
    if (changed) {
      refreshOpenSwitchers();
      queuePendingVerification(true);
    }
  });
}

function attachGlobalListeners() {
  if (globalListenersAttached) return;
  globalListenersAttached = true;
  // A click outside an open switcher closes it.
  document.addEventListener("click", (e) => {
    for (const inst of instances) {
      if (inst.root.classList.contains("mynido-open") && !inst.root.contains(e.target as Node)) {
        inst.close();
      }
    }
  });
  // Escape closes any open switcher and returns focus to its trigger.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    for (const inst of instances) {
      if (inst.root.classList.contains("mynido-open")) {
        inst.close();
        inst.btn.focus();
      }
    }
  });
}

export interface MountOptions {
  /** Only the primary instance (the landing pill) responds to `nido:open-menu`. */
  primary?: boolean;
}

export function mountNidoSwitcher(root: HTMLElement, opts: MountOptions = {}): void {
  const btn = root.querySelector<HTMLElement>("[data-mynido-trigger]");
  const panel = root.querySelector<HTMLElement>("[data-mynido-panel]");
  if (!btn || !panel) return;

  // Associate the trigger with the panel it opens (unique id per instance, so
  // multiple switchers on one page each reference their own panel).
  if (!panel.id) panel.id = `mynido-panel-${++panelIdSeq}`;
  btn.setAttribute("aria-controls", panel.id);

  function render() {
    const lists = menuLists();
    const model = buildMyNidoModel(lists.accounts, lists.pending, loadAccountName, lists.known);

    let content: string;

    if (model.state === "empty") {
      const pendingRows = model.rows.map(rowHtml).join("");
      const createBtn = creationOpen
        ? `<button class="btn acc cbtn mn-create-btn" type="button">Set up with your face</button>`
        : `<button class="btn acc cbtn mn-create-btn" type="button" disabled aria-disabled="true">Coming to Mainnet Soon!</button>
           <div class="s" style="margin:10px 0 0">Invite-only for now — <a class="link" href="${INVITE_URL}" target="_blank" rel="noopener">reach out for an invitation</a>.</div>`;
      content = `<div class="mn-create">
          <div style="display:grid;place-items:center;"><span class="mn-nest">${nestSvg(54)}</span></div>
          <div class="t">Create your Nido</div>
          <div class="s">A safe place for everything you own. Set up in seconds — just your face.</div>
          ${createBtn}
        </div>
        ${pendingRows ? `<div class="mn-div"></div><div class="mn-body">${pendingRows}</div>` : ""}
        `;
    } else {
      const header =
        model.state === "single"
          ? `<div class="mn-head"><span class="lockchip">Only you</span><div class="hl">Welcome back</div><div class="hs">Your Nido is ready</div></div>`
          : `<div class="mn-head"><div class="hl">Your Nidos</div><div class="hs">${model.rows.length} on this device</div></div>`;
      const createAnotherBtn = creationOpen
        ? `<button class="mn-foot mn-create-btn" type="button"><span class="pl">+</span> Create another Nido</button>`
        : `<a class="mn-foot" href="${INVITE_URL}" target="_blank" rel="noopener"><span class="pl">+</span> Mainnet is invite-only — request an invitation</a>`;
      content = `${header}
      <div class="mn-body">
        ${model.rows.map(rowHtml).join("")}
        <div class="mn-div"></div>
        ${createAnotherBtn}
      </div>`;
    }

    panel!.innerHTML = `<div class="mn-scroll">
        ${content}
        ${existingNidoFormHtml()}
        <div class="mn-err" style="display:none"></div>
      </div>`;
    wireCreate();
    wireExistingNidoForm();
    wireRemove();
    wireProve();
    if (model.state !== "empty") {
      loadBalances();
      void resolveNames(model.rows);
    }
  }


  // After the synchronous render, reverse-look-up each nameless active account
  // via the name registry, patch the row's name + (bare) href in place, and
  // persist the hit so later renders are instant. Mirrors loadBalances().
  async function resolveNames(rows: MyNidoRow[]) {
    const lookup = async (contractId: string) =>
      lookupName(RPC_URL, await nameRegistryId(), contractId, NETWORK_PASSPHRASE);
    const resolved = await resolveMissingNames(rows, lookup, saveAccountName);
    resolved.forEach((name, contractId) => {
      const rowEl = panel!.querySelector<HTMLAnchorElement>(
        `.mn-row[data-balance-for="${CSS.escape(contractId)}"]`,
      );
      if (!rowEl) return;
      const nameEl = rowEl.querySelector(".mn-name");
      if (nameEl) nameEl.textContent = name;
      rowEl.href = accountShareUrl(window.location.host, name);
    });
  }

  function wireExistingNidoForm() {
    const form = panel!.querySelector<HTMLFormElement>(".mn-existing");
    if (!form) return;
    const input = form.querySelector<HTMLInputElement>(".mn-existing-input")!;
    const err = form.querySelector<HTMLElement>(".mn-existing-err")!;

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const target = existingNidoTarget(window.location.host, input.value);
      if (!target) {
        err.textContent = "That doesn't look like a Nido address (it starts with C and is 56 characters).";
        return;
      }
      err.textContent = "";
      if (!apex) {
        window.location.href = target;
        return;
      }
      // On the apex the account is listed as known first, and only when an
      // account is deployed at the address.
      const address = input.value.trim().toUpperCase();
      noteOnApex(address)
        .then((entry) => {
          if (entry) window.location.href = target;
          else err.textContent = "We couldn't check that address just now. Try again in a moment.";
        })
        .catch((e) => {
          err.textContent =
            registryError(e)?.tag === "not-deployed"
              ? "There's no Nido at that address."
              : "We couldn't check that address just now. Try again in a moment.";
        });
    });
  }

  function wireRemove() {
    panel!.querySelectorAll<HTMLButtonElement>("[data-remove]").forEach((button) => {
      button.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const owned = button.dataset.confirm;
        if (
          owned !== undefined &&
          !window.confirm(
            `Remove ${owned} from this device? Apps won't be offered it here until you set it up here again.`,
          )
        ) {
          return;
        }
        button.disabled = true;
        void removeOnApex(button.dataset.remove!)
          .then(() => syncApexList(true))
          .then(({ entries }) => {
            apexEntries = entries;
            refreshOpenSwitchers();
          })
          .catch(() => {
            button.disabled = false;
          });
      });
    });
  }
  // "Set up here": this account's passkey shows this device can sign for it,
  // on the account's own sign page, and the menu's page is where it returns.
  function wireProve() {
    panel!.querySelectorAll<HTMLButtonElement>("[data-prove]").forEach((button) => {
      button.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        button.disabled = true;
        const back = { kind: "apex" as const, path: `${window.location.pathname}${window.location.search}` };
        void startProofOnApex(button.dataset.prove!, back)
          .then((url) => window.location.assign(url))
          .catch(() => {
            button.disabled = false;
            const err = panel!.querySelector<HTMLElement>(".mn-err");
            if (err) {
              err.textContent = "We couldn't start that just now. Try again in a moment.";
              err.style.display = "block";
            }
          });
      });
    });
  }

  function wireCreate() {
    const cbtn = panel!.querySelector<HTMLButtonElement>(".mn-create-btn");
    if (!cbtn || cbtn.disabled) return;
    cbtn.addEventListener("click", (e) => {
      e.stopPropagation();
      cbtn.disabled = true;
      cbtn.textContent = "Opening setup…";
      window.location.href = createNido(window.location.host);
    });
  }


  async function loadBalances() {
    const rows = panel!.querySelectorAll<HTMLElement>("[data-balance-for]");
    rows.forEach(async (rowEl) => {
      const id = rowEl.dataset.balanceFor!;
      const balEl = rowEl.querySelector(".mn-bal")!;
      try {
        await cachedRead(xlmBalanceKey(id), () => fetchXlmBalance(id, RPC_URL), (raw) => {
          balEl.innerHTML = `${formatXlm(raw)} <small>XLM</small>`;
        });
      } catch {
        balEl.innerHTML = `<small>—</small>`;
      }
    });
  }

  function refreshIfOpen() {
    if (root.classList.contains("mynido-open")) render();
  }
  function open() {
    // Keep switchers mutually exclusive (defensive: today the responsive CSS
    // shows only one trigger per breakpoint, but this future-proofs it).
    for (const inst of instances) {
      if (inst.root !== root) inst.close();
    }
    render();
    root.classList.add("mynido-open");
    btn!.setAttribute("aria-expanded", "true");
    panel!.setAttribute("aria-hidden", "false");
    // Move focus into the menu for keyboard users (preventScroll avoids a jump).
    // Both render() states put an .mn-row or .mn-create-btn first; the create
    // buttons carry .mn-create-btn, so no bare `button` fallback is needed.
    panel!
      .querySelector<HTMLElement>("a.mn-row, .mn-create-btn")
      ?.focus({ preventScroll: true });
  }
  function close() {
    root.classList.remove("mynido-open");
    btn!.setAttribute("aria-expanded", "false");
    panel!.setAttribute("aria-hidden", "true");
  }
  function toggle() {
    root.classList.contains("mynido-open") ? close() : open();
  }

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    toggle();
  });

  // Arrow-key navigation inside the open menu (ARIA menu pattern).
  panel.addEventListener("keydown", (e) => {
    const menuEl = panel;
    switch (e.key) {
      case "ArrowDown": {
        e.preventDefault();
        const items = [...menuEl.querySelectorAll<HTMLElement>('[role="menuitem"]')];
        const idx = items.indexOf(document.activeElement as HTMLElement);
        items[(idx + 1) % items.length]?.focus();
        break;
      }
      case "ArrowUp": {
        e.preventDefault();
        const items = [...menuEl.querySelectorAll<HTMLElement>('[role="menuitem"]')];
        const idx = items.indexOf(document.activeElement as HTMLElement);
        items[(idx - 1 + items.length) % items.length]?.focus();
        break;
      }
      case "Home": {
        e.preventDefault();
        menuEl.querySelectorAll<HTMLElement>('[role="menuitem"]')[0]?.focus();
        break;
      }
      case "End": {
        e.preventDefault();
        const items = [...menuEl.querySelectorAll<HTMLElement>('[role="menuitem"]')];
        items[items.length - 1]?.focus();
        break;
      }
    }
  });

  instances.push({ root, btn, close, refreshIfOpen });
  attachGlobalListeners();
  queueSharedStorageSync();

  // Hero / CTA-band buttons dispatch `nido:open-menu` on the landing page only;
  // the primary (landing) instance handles it. Defer to the next tick so the
  // originating click settles past the document "click outside closes" handler.
  if (opts.primary) {
    window.addEventListener("nido:open-menu", () => {
      window.scrollTo({ top: 0, behavior: "smooth" });
      setTimeout(open, 0);
    });
  }

  queuePendingVerification();
}
