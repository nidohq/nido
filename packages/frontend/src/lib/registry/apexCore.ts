// This apex page's registry core: one instance per page load, over the apex's
// localStorage. Only apex pages call this.

import { NETWORK_NAME } from "../network";
import { instantiateRegistry, underLock, type LockedCommands } from "./core";

let core: Promise<LockedCommands> | null = null;

/** The core, each command under the registry's Web Lock (see `underLock`). */
export function apexRegistry(): Promise<LockedCommands> {
  return (core ??= instantiateRegistry(NETWORK_NAME, localStorage).then((commands) =>
    underLock(commands, `nido:${NETWORK_NAME}:registry`),
  ));
}
