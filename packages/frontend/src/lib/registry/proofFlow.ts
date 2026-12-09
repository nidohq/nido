// The apex's half of an ownership proof (ownershipProof.ts), pure over its
// dependencies so the tests run it with the real core.
//
// Start: the apex's core issues a challenge for the account and keeps it in
// this browser's apex storage. The apex keeps where to return after the
// proof under the challenge's nonce, and sends the browser to the account's
// own sign page with only the nonce and the expiry. Finish: the sign page
// returns the signed entry in a fragment of the apex's /prove/ page; any site
// can link there, so the entry counts only through the core's `prove`, which
// accepts a nonce this browser issued, once, before it expires.

import { accountUrl } from "@nidohq/passkey-sdk/url";
import type { AccountKey, Entry, LedgerSnapshot, Network } from "@nidohq/registry/types";
import { registryError, type RegistryCommands, type RegistryVerifier } from "./core";
import { bytesToHex, hexToBytes, PROVE_SIGN_PATH, proveSignQuery } from "./ownershipProof";
import type { ProofVerifier } from "./proofVerifier";

/** A command as the core's bindings give it, or under the apex's Web Lock
 *  (core.ts `underLock`), which answers the same value as a promise. */
type Command<K extends keyof RegistryCommands> = RegistryCommands[K] extends (...a: infer A) => infer R
  ? (...a: A) => R | Promise<R>
  : never;

/** Where the apex returns once a proof is accepted: one of its own pages, by
 *  path, or the account's own wallet page, carrying the account origin's
 *  sign-in list nonce (nidoSharedStorage.ts `takeSignInListReturn`). */
export type ProofBack = { kind: "apex"; path: string } | { kind: "account"; nonce: string | null };

/** At most this many return targets are kept, as the core keeps 16 challenges. */
const MAX_BACKS = 16;

const backsKey = (network: Network) => `nido:${network}:prove:back`;

type Backs = { nonce: string; account: string; back: ProofBack }[];

function readBacks(store: Pick<Storage, "getItem">, network: Network): Backs {
  try {
    const raw = JSON.parse(store.getItem(backsKey(network)) ?? "[]");
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

const APEX_BASE = "https://apex.invalid";

/** The apex path and query `path` names as a browser resolves it, or the
 *  home page for one that leaves the apex's origin. */
function apexPath(path: string): string {
  if (!path.startsWith("/")) return "/";
  let url: URL;
  try {
    url = new URL(path, APEX_BASE);
  } catch {
    return "/";
  }
  const resolved = `${url.pathname}${url.search}`;
  if (url.origin !== APEX_BASE || resolved.startsWith("//")) return "/";
  return resolved;
}

export interface ProofStartDeps {
  network: Network;
  commands: { issueChallenge: Command<"issueChallenge"> };
  store: Pick<Storage, "getItem" | "setItem">;
  /** The apex page's location, for the account page's URL. */
  location: Pick<Location, "protocol" | "host">;
  latestLedger(): Promise<number>;
  entropy?(n: number): Uint8Array;
}

/** Issue a challenge for `account` and answer the account sign page's URL. */
export async function startProof(deps: ProofStartDeps, account: string, back: ProofBack): Promise<string> {
  const entropy = deps.entropy ?? ((n: number) => crypto.getRandomValues(new Uint8Array(n)));
  const key: AccountKey = { network: deps.network, address: account };
  const challenge = await deps.commands.issueChallenge(key, entropy(32), await deps.latestLedger());
  const nonce = bytesToHex(challenge.nonce);
  const backs = readBacks(deps.store, deps.network).filter((b) => b.nonce !== nonce);
  backs.push({ nonce, account, back: back.kind === "apex" ? { kind: "apex", path: apexPath(back.path) } : back });
  deps.store.setItem(backsKey(deps.network), JSON.stringify(backs.slice(-MAX_BACKS)));
  return `${deps.location.protocol}${accountUrl(deps.location.host, account, PROVE_SIGN_PATH)}${proveSignQuery(nonce, challenge.expirationLedger)}`;
}

/** Take (and forget) where the proof started with `nonce` returns to. Null
 *  for a nonce this apex never started. */
export function takeProofBack(
  store: Pick<Storage, "getItem" | "setItem">,
  network: Network,
  nonce: string,
): { account: string; back: ProofBack } | null {
  const backs = readBacks(store, network);
  const found = backs.find((b) => b.nonce === nonce) ?? null;
  if (found) store.setItem(backsKey(network), JSON.stringify(backs.filter((b) => b !== found)));
  return found && { account: found.account, back: found.back };
}

export type ProofOutcome =
  /** The account is owned here. */
  | { kind: "owned"; entry: Entry }
  /** No challenge this browser issued and has not used has this nonce. */
  | { kind: "unknown-challenge" }
  /** The proof was checked and refused; the challenge is used up. */
  | { kind: "refused"; reason: string }
  /** The proof could not be checked (the chain could not be read); the
   *  challenge stays unused, so trying again may work. */
  | { kind: "unchecked"; reason: string };

export interface ProofFinishDeps {
  commands: { prove: Command<"prove"> };
  /** The port the core asks, armed with `verifier` while the proof is checked. */
  port: RegistryVerifier;
  verifier: Pick<ProofVerifier, "prepare" | "check">;
  readLedger(keys: Uint8Array[]): Promise<LedgerSnapshot>;
}

/** How many times `prove` may ask for more ledger entries: the rule set
 *  takes one read; the rest is slack. */
const MAX_READS = 4;

/** Check the signed entry `entryXdr` against the challenge `nonceHex`. */
export async function finishProof(deps: ProofFinishDeps, nonceHex: string, entryXdr: Uint8Array): Promise<ProofOutcome> {
  await deps.verifier.prepare(entryXdr);
  deps.port.arm(deps.verifier);
  try {
    const nonce = hexToBytes(nonceHex);
    const keys = new Map<string, Uint8Array>();
    let snapshot: LedgerSnapshot = { protocolVersion: 0, sequence: 0, closeTime: 0n, entries: [], absentKeys: [] };
    for (let round = 0; round <= MAX_READS; round++) {
      const outcome = await deps.commands.prove(nonce, { entryXdr }, snapshot);
      if (outcome.tag === "done") return { kind: "owned", entry: outcome.val };
      if (round === MAX_READS) break;
      for (const k of outcome.val) keys.set(bytesToHex(k), k);
      try {
        snapshot = await deps.readLedger([...keys.values()]);
      } catch (e) {
        return { kind: "unchecked", reason: e instanceof Error ? e.message : String(e) };
      }
    }
    return { kind: "unchecked", reason: "the account's rules could not be read" };
  } catch (e) {
    const err = registryError(e);
    if (err?.tag === "unknown-challenge") return { kind: "unknown-challenge" };
    if (err?.tag === "not-proven") return { kind: "refused", reason: String(err.val) };
    if (err?.tag === "malformed") return { kind: "refused", reason: String(err.val) };
    return { kind: "unchecked", reason: err ? `${err.tag}${err.val ? `: ${String(err.val)}` : ""}` : String(e) };
  } finally {
    deps.port.arm(null);
  }
}
