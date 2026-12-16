/// <reference types="vite/client" />
// Instantiates the registry core (@nidohq/registry, built from crates/registry)
// with the apex's ports. Only apex pages load it: the account origins read the
// projection the apex writes (apexRegistry.ts), and the storage-bridge page
// never imports this module.

import type * as Commands from "@nidohq/registry/commands";
import { armableVerifier, localStamper, localStore, registryKeys } from "./ports";

export type RegistryCommands = typeof Commands;

/** The verifier port a core is built with (ports.ts `armableVerifier`). */
export type RegistryVerifier = ReturnType<typeof armableVerifier>;

type CoreModules = (path: string) => Promise<WebAssembly.Module>;

/** The three core modules of the component, compiled from where the build put them. */
async function browserModules(): Promise<CoreModules> {
  const [core, core2, core3] = await Promise.all([
    import("@nidohq/registry/registry.core.wasm?url&no-inline"),
    import("@nidohq/registry/registry.core2.wasm?url&no-inline"),
    import("@nidohq/registry/registry.core3.wasm?url&no-inline"),
  ]);
  const urls: Record<string, string> = {
    "registry.core.wasm": core.default,
    "registry.core2.wasm": core2.default,
    "registry.core3.wasm": core3.default,
  };
  // Never inlined as data: URLs, so every module is fetched from this origin.
  // Compiled from the bytes rather than streamed: streaming needs an
  // application/wasm response.
  return async (path) => WebAssembly.compile(await (await fetch(urls[path]!)).arrayBuffer());
}

/**
 * A registry core over `storage` for `network`. `modules` compiles each core
 * module of the component; it defaults to fetching the built assets.
 * `verifier` is the port `prove` asks; it defaults to one that refuses every
 * proof until armed.
 */
export async function instantiateRegistry(
  network: string,
  storage: Pick<Storage, "getItem" | "setItem">,
  modules?: CoreModules,
  verifier: RegistryVerifier = armableVerifier(),
): Promise<RegistryCommands> {
  const { instantiate } = await import("@nidohq/registry");
  const keys = registryKeys(network);
  const ports = {
    store: localStore(storage, keys.document),
    stamper: localStamper(storage, keys),
    verifier,
    types: {},
  };
  // The bindings' types name each import with its version; the bindings
  // read it without one. Both are given.
  const imports = Object.fromEntries(
    Object.entries(ports).flatMap(([name, port]) => [
      [`nido:registry/${name}@0.2.0`, port],
      [`nido:registry/${name}`, port],
    ]),
  );
  const root = await instantiate(modules ?? (await browserModules()), imports as never);
  return root.commands;
}

/** The core's commands, each answering a promise because it runs under a lock. */
export type LockedCommands = {
  [K in keyof RegistryCommands]: RegistryCommands[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<R>
    : never;
};

/**
 * Runs every command under the Web Lock `name`, so commands from two tabs
 * never interleave: each command's load and swap of the store happen while
 * this tab holds the lock. A command is synchronous, so the lock is held only
 * for one command, never across a ledger read. With `locks` null (no Web
 * Locks API), commands run unlocked and the store's compare-and-swap is the
 * only guard.
 */
export function underLock(
  commands: RegistryCommands,
  name: string,
  locks: Pick<LockManager, "request"> | null = globalThis.navigator?.locks ?? null,
): LockedCommands {
  const run = <T>(fn: () => T): Promise<T> =>
    Promise.resolve().then(() => (locks ? (locks.request(name, () => fn()) as Promise<T>) : fn()));
  const locked: Record<string, unknown> = {};
  for (const [name_, command] of Object.entries(commands)) {
    if (typeof command === "function") {
      locked[name_] = (...args: unknown[]) => run(() => (command as (...a: unknown[]) => unknown)(...args));
    }
  }
  return locked as LockedCommands;
}

/** The WIT error a command threw: the bindings throw the error value, or an
 *  Error carrying it as `payload`. */
export function registryError(e: unknown): { tag: string; val?: unknown } | null {
  const value = (e as { payload?: unknown } | null)?.payload ?? e;
  return value && typeof value === "object" && typeof (value as { tag?: unknown }).tag === "string"
    ? (value as { tag: string; val?: unknown })
    : null;
}
