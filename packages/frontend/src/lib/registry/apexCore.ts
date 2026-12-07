// This apex page's registry core: one instance per page load, over the apex's
// localStorage. Only apex pages call this.

import { NETWORK_NAME } from "../network";
import { armableVerifier } from "./ports";
import { instantiateRegistry, type RegistryCommands } from "./core";

let core: Promise<RegistryCommands> | null = null;

/** The verifier port this page's core asks; a page checking an ownership
 *  proof arms it (apexRegistry.ts `proveOnApex`). */
export const apexVerifier = armableVerifier();

export function apexRegistry(): Promise<RegistryCommands> {
  return (core ??= instantiateRegistry(NETWORK_NAME, localStorage, undefined, apexVerifier));
}
