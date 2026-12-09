// This apex page's registry core: one instance per page load, over the apex's
// localStorage. Only apex pages call this.

import { NETWORK_NAME } from "../network";
import { armableVerifier } from "./ports";
import { instantiateRegistry, underLock, type LockedCommands } from "./core";

let core: Promise<LockedCommands> | null = null;

/** The verifier port this page's core asks; a page checking an ownership
 *  proof arms it (apexRegistry.ts `proveOnApex`). */
export const apexVerifier = armableVerifier();

/** The core, each command under the registry's Web Lock (see `underLock`). */
export function apexRegistry(): Promise<LockedCommands> {
  return (core ??= instantiateRegistry(NETWORK_NAME, localStorage, undefined, apexVerifier).then((commands) =>
    underLock(commands, `nido:${NETWORK_NAME}:registry`),
  ));
}
