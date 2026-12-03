// This apex page's registry core: one instance per page load, over the apex's
// localStorage. Only apex pages call this.

import { NETWORK_NAME } from "../network";
import { instantiateRegistry, type RegistryCommands } from "./core";

let core: Promise<RegistryCommands> | null = null;

export function apexRegistry(): Promise<RegistryCommands> {
  return (core ??= instantiateRegistry(NETWORK_NAME, localStorage));
}
