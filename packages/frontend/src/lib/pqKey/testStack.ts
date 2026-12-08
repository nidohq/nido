/**
 * The throwaway Perch test stack's ML-DSA verifier, for PR previews only.
 *
 * `perch-test-stack.testnet.json` describes a separate, labelled Perch
 * deployment on testnet with its own throwaway registry root, where the
 * protocol-30 ML-DSA verifier is published in the stack's own verifiers
 * registry. A real Nido account names verifiers in its document only from the
 * real `perch/verifiers`, so the test verifier can back a grant only: a rule
 * for calls on other contracts, never one over the account itself. It is a
 * way to try the key before the real verifier is published, not a backup.
 *
 * The wallet reads the config only when all of these hold:
 * - the build is a testnet build (`TEST_STACK_BUILD`): a mainnet build folds
 *   the loader to `return null`, so the config is not in its bundle;
 * - the page is a PR preview (`<N>.test.nido.fyi`, `<C…>--<N>.…`) or a local
 *   development host (`*.localhost`), never test.nido.fyi itself;
 * - the person turned the setting on in this browser. It is off until they do.
 */

import { nidoKey } from "@nidohq/passkey-sdk/storage";
import { splitHost } from "@nidohq/passkey-sdk/url";
import { StrKey } from "@stellar/stellar-sdk";

/** Compared with the raw build variable so that a mainnet build folds the
 *  loader below to `return null` and drops the config's chunk. */
export const TEST_STACK_BUILD: boolean = import.meta.env.PUBLIC_STELLAR_NETWORK === "testnet";

const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

/** The setting's storage key: `nido:testnet:labs:perch-test-stack`. */
export function testStackSettingKey(): string {
  return nidoKey("labs:perch-test-stack");
}

/** Whether `host` (`location.host`) may offer the test verifier: a PR
 *  preview, or local development. */
export function isPreviewHost(host: string): boolean {
  const { apex, preview } = splitHost(host);
  return preview !== null || /(^|\.)localhost(:\d+)?$/.test(apex);
}

type ReadStore = Pick<Storage, "getItem">;
type WriteStore = Pick<Storage, "setItem" | "removeItem">;

function defaultStore(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function currentHost(): string {
  return globalThis.location?.host ?? "";
}

/** Whether this page may offer the setting at all: a testnet build on a
 *  preview host. */
export function testStackOffered(host: string = currentHost(), build: boolean = TEST_STACK_BUILD): boolean {
  return build && isPreviewHost(host);
}

/** Whether the person opted into the test verifier in this browser. Off
 *  unless they turned it on, and always off where it is not offered. */
export function testStackEnabled(
  store: ReadStore | null = defaultStore(),
  host: string = currentHost(),
  build: boolean = TEST_STACK_BUILD,
): boolean {
  if (!testStackOffered(host, build) || store === null) return false;
  try {
    return store.getItem(testStackSettingKey()) === "on";
  } catch {
    return false;
  }
}

export function setTestStackEnabled(on: boolean, store: WriteStore | null = defaultStore()): void {
  if (store === null) return;
  if (on) store.setItem(testStackSettingKey(), "on");
  else store.removeItem(testStackSettingKey());
}

/** The fields of the stack's config the wallet uses. */
export interface TestStack {
  /** Says what the stack is: throwaway, testnet only, its date and Perch commit. */
  label: string;
  network: string;
  /** The stack's own verifiers registry, where the verifier is published. */
  verifiersRegistry: string;
  mldsaVerifier: string;
  mldsaVerifierName: string;
}

/** Validate a config. Throws on a missing or malformed field, a network other
 *  than testnet, or a label that does not say the stack is a throwaway. */
export function parseTestStack(value: unknown): TestStack {
  if (typeof value !== "object" || value === null) throw new Error("test stack: expected an object");
  const v = value as Record<string, unknown>;
  const str = (k: string): string => {
    const x = v[k];
    if (typeof x !== "string" || x.length === 0) throw new Error(`test stack: ${k} is not set`);
    return x;
  };
  if (str("network") !== TESTNET_PASSPHRASE) throw new Error("test stack: not a testnet stack");
  if (!/THROWAWAY/.test(str("label"))) throw new Error("test stack: the label does not say it is a throwaway");
  for (const k of ["verifiersRegistry", "mldsaVerifier"]) {
    if (!StrKey.isValidContract(str(k))) throw new Error(`test stack: ${k} is not a contract`);
  }
  if (!/^[a-z][a-z0-9-]*@\d+\.\d+\.\d+$/.test(str("mldsaVerifierName"))) {
    throw new Error("test stack: mldsaVerifierName is not <name>@<version>");
  }
  return {
    label: str("label"),
    network: str("network"),
    verifiersRegistry: str("verifiersRegistry"),
    mldsaVerifier: str("mldsaVerifier"),
    mldsaVerifierName: str("mldsaVerifierName"),
  };
}

export interface LoadTestStackOptions {
  store?: ReadStore | null;
  host?: string;
  /** Loads the config module; the default is the committed JSON, as its own
   *  chunk. */
  importConfig?: () => Promise<{ default: unknown }>;
}

/** The test stack, or `null` where it is not offered or not opted into.
 *  Imports the config only after every check passes. */
export async function loadTestStack(options: LoadTestStackOptions = {}): Promise<TestStack | null> {
  // A bare build constant: a mainnet build folds this to `return null`.
  if (!TEST_STACK_BUILD) return null;
  const store = options.store === undefined ? defaultStore() : options.store;
  if (!testStackEnabled(store, options.host ?? currentHost())) return null;
  const load = options.importConfig ?? (() => import("./perch-test-stack.testnet.json"));
  return parseTestStack((await load()).default);
}
