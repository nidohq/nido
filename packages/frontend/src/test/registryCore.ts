// The real registry core (packages/registry/dist, built from crates/registry)
// for unit tests, compiled from disk instead of fetched.
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { instantiateRegistry, type RegistryCommands, type RegistryVerifier } from "../lib/registry/core";

const dist = join(dirname(fileURLToPath(import.meta.url)), "../../../registry/dist");

export function testRegistry(
  network: "testnet" | "mainnet" | "local",
  storage: Pick<Storage, "getItem" | "setItem">,
  verifier?: RegistryVerifier,
): Promise<RegistryCommands> {
  return instantiateRegistry(
    network,
    storage,
    async (path) => WebAssembly.compile(await readFile(join(dist, path))),
    verifier,
  );
}
