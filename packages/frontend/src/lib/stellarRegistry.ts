// Stellar Registry account names (stellar-registry/contracts). A Nido can ask
// for its Nido name in the registry's `nido` subregistry, so CLIs, explorers
// and rgstry.xyz resolve `nido/<name>` to it. This is separate from Nido's own
// name registry, which gives the subdomain.
//
// `nido` has a manager, so only the manager can register a name there. The
// wallet's part is consent: `preauthorize_account`, which the manager's
// `register_account` then consumes. The preauthorization expires after ~7 days.
import { Address, Contract, nativeToScVal, rpc, scValToNative } from "@stellar/stellar-sdk";
import { nidoKey } from "@nidohq/passkey-sdk";
import { NETWORK_NAME, RPC_URL } from "./network.js";
import { simulateView } from "./policyChainFetch.js";

/** The `nido` subregistry (`stellar registry fetch-contract-id nido`). None on
 *  a local network. */
const NIDO_SUBREGISTRY: Record<typeof NETWORK_NAME, string | null> = {
  testnet: "CDTMMWLBD2F4OCQXTJYNVUFXOWGAPA3OQBZPPZUINN7VITCKOAVXRG4T",
  mainnet: "CDPA3SYNH3V46LYCFM4ORMOUK42AY2N7V7GHPPMQUXCTNWVY2DH4Y5RQ",
  local: null,
};

export const STELLAR_REGISTRY_NIDO: string | null = NIDO_SUBREGISTRY[NETWORK_NAME];

/** How a registry name is written outside Nido, e.g. in the registry CLI. */
export function registryDisplayName(name: string): string {
  return `nido/${name}`;
}

/** The registry's `NoSuchAccountRegistered`. */
export function isNoSuchAccount(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Error\(Contract, #23\)/.test(msg);
}

export type RegistryNameState = "listed" | "available" | "taken";

export function classifyRegistryName(resolved: string | null, account: string): RegistryNameState {
  if (resolved === null) return "available";
  return resolved === account ? "listed" : "taken";
}

/** The address `name` resolves to in `nido`, or null if it's unregistered. */
export async function fetchRegistryAccountId(name: string): Promise<string | null> {
  if (!STELLAR_REGISTRY_NIDO) throw new Error("Stellar Registry isn't deployed on this network.");
  try {
    const retval = await simulateView(
      new rpc.Server(RPC_URL),
      new Contract(STELLAR_REGISTRY_NIDO),
      "fetch_account_id",
      nativeToScVal(name, { type: "string" }),
    );
    return scValToNative(retval) as string;
  } catch (err) {
    if (isNoSuchAccount(err)) return null;
    throw err;
  }
}

export async function registryNameState(name: string, account: string): Promise<RegistryNameState> {
  return classifyRegistryName(await fetchRegistryAccountId(name), account);
}

/** Args for `preauthorize_account(account_name, account_address, owner)`: the
 *  account consents to being named, with itself as the name's owner. */
export function preauthorizeAccountArgs(name: string, account: string) {
  const self = Address.fromString(account).toScVal();
  return [nativeToScVal(name, { type: "string" }), self, self];
}

// The registry has no read for a pending preauthorization, so the wallet
// remembers its own request until it would have expired.
const REQUEST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const requestKey = (account: string) => nidoKey(`registry-request:${account}`);

export function saveRegistryRequest(account: string, name: string, now = Date.now(), store: Storage = localStorage): void {
  store.setItem(requestKey(account), JSON.stringify({ name, at: now }));
}

/** Whether this account asked for `name` recently enough that it may still be pending. */
export function hasPendingRegistryRequest(
  account: string,
  name: string,
  now = Date.now(),
  store: Storage = localStorage,
): boolean {
  try {
    const saved = JSON.parse(store.getItem(requestKey(account)) ?? "null") as { name?: string; at?: number } | null;
    return saved?.name === name && typeof saved.at === "number" && now - saved.at < REQUEST_TTL_MS;
  } catch {
    return false;
  }
}
