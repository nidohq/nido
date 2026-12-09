// The registry core's three ports (crates/registry/wit/registry.wit) over the
// apex's localStorage. Pure over an injected store, so the tests run them
// against a fake.

import type { LedgerSnapshot, Stamp } from "@nidohq/registry/types";

type KeyValue = Pick<Storage, "getItem" | "setItem">;

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

/** Where the registry keeps its document and its stamper's state. */
export const registryKeys = (network: string) => ({
  document: `nido:${network}:registry`,
  device: `nido:${network}:registry:device`,
  counter: `nido:${network}:registry:counter`,
});

/**
 * `store`: the registry document under `key`, as UTF-8 JSON text. `swap`
 * writes only if the stored text is still what the core loaded; when it is
 * not, the core loads again and reruns its command. Reading and then writing
 * localStorage is not atomic across tabs, so on its own this narrows a race
 * rather than closing it: the apex runs every command under a Web Lock
 * (`underLock` in core.ts), which does.
 */
export function localStore(storage: KeyValue, key: string) {
  return {
    load(): Uint8Array | undefined {
      const text = storage.getItem(key);
      return text === null ? undefined : utf8.encode(text);
    },
    swap(expected: Uint8Array | undefined, next: Uint8Array): boolean {
      const current = storage.getItem(key);
      const wanted = expected === undefined ? null : fromUtf8.decode(expected);
      if (current !== wanted) return false;
      storage.setItem(key, fromUtf8.decode(next));
      return true;
    },
  };
}

/**
 * `stamper`: this browser's device id (random, made once) and a counter that
 * rises with every change, both kept beside the registry. Never wall-clock
 * time. The core raises a stamp further when the store has seen a higher one.
 */
export function localStamper(
  storage: KeyValue,
  keys: { device: string; counter: string },
  randomBytes: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n)),
) {
  return {
    next(): Stamp {
      let device = storage.getItem(keys.device);
      if (!device) {
        device = Array.from(randomBytes(16), (b) => b.toString(16).padStart(2, "0")).join("");
        storage.setItem(keys.device, device);
      }
      const last = Number.parseInt(storage.getItem(keys.counter) ?? "0", 10);
      const counter = (Number.isSafeInteger(last) && last >= 0 ? last : 0) + 1;
      storage.setItem(keys.counter, String(counter));
      return { device, counter: BigInt(counter) };
    },
  };
}

type Verdict =
  | { tag: "accepted" }
  | { tag: "refused"; val: string }
  | { tag: "needs-state"; val: Uint8Array[] };
type Check = (networkPassphrase: string, envelopeXdr: Uint8Array, snapshot: LedgerSnapshot) => Verdict;

/**
 * `verifier`: refuses every proof until a page checking one arms it with the
 * ownership-proof verifier (proofVerifier.ts), which that page loads only
 * then. `arm(null)` disarms it again.
 */
export function armableVerifier(): { check: Check; arm(verifier: { check: Check } | null): void } {
  let armed: { check: Check } | null = null;
  return {
    check(networkPassphrase, envelopeXdr, snapshot) {
      return armed
        ? armed.check(networkPassphrase, envelopeXdr, snapshot)
        : { tag: "refused", val: "no ownership proof is being checked" };
    },
    arm(verifier) {
      armed = verifier;
    },
  };
}
