/**
 * The throwaway Perch test stack, and the labs setting that opts into it.
 *
 * `perch-test-stack.testnet.json` describes a separate, labelled Perch
 * deployment on testnet with its own throwaway registry root: Perch account
 * 0.6.0 and its factory, and the protocol-30 ML-DSA verifier published in
 * the stack's own verifiers registry. It is not Perch's testnet release and
 * nothing of the wallet's runs on it: the wallet's deployment is
 * `perch.TESTNET` (or `PUBLIC_PERCH_DEPLOYMENT`), unchanged.
 *
 * Only the labs ML-DSA page reads it, and only when all of these hold:
 * - the build is a testnet build (`LABS_BUILD`): a mainnet build compiles the
 *   loader to `null`, so the config is not in its bundle;
 * - the person turned the labs setting on in this browser. It is off until
 *   they do.
 */

import { nidoKey } from "@nidohq/passkey-sdk/storage";
import { StrKey } from "@stellar/stellar-sdk";

/** Labs exist in testnet builds only. Compared with the raw build variable so
 *  that a mainnet build folds the loader below to `return null` and drops the
 *  config's chunk. */
export const LABS_BUILD: boolean = import.meta.env.PUBLIC_STELLAR_NETWORK === "testnet";

const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

/** The setting's storage key: `nido:testnet:labs:perch-test-stack`. */
export function testStackSettingKey(): string {
  return nidoKey("labs:perch-test-stack");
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

/** Whether the person opted into the test stack in this browser. Off unless
 *  they turned it on, and always off outside a testnet build. */
export function testStackEnabled(store: ReadStore | null = defaultStore(), labsBuild: boolean = LABS_BUILD): boolean {
  if (!labsBuild || store === null) return false;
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

/** The fields of the stack's config the demo uses. */
export interface TestStack {
  /** Says what the stack is: throwaway, testnet only, its date and Perch commit. */
  label: string;
  network: string;
  rpcUrl: string;
  /** Perch's 0.6.0 account factory, built for the stack's registry. */
  factory: string;
  accountWasmHash: string;
  docCompiler: string;
  /** The stack's own verifiers registry, where `verifier-name`s resolve. */
  verifiersRegistry: string;
  webauthnVerifier: string;
  webauthnVerifierName: string;
  mldsaVerifier: string;
  mldsaVerifierName: string;
}

const CONTRACTS = ["factory", "docCompiler", "verifiersRegistry", "webauthnVerifier", "mldsaVerifier"] as const;
const NAMES = ["webauthnVerifierName", "mldsaVerifierName"] as const;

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
  if (!/^https:\/\//.test(str("rpcUrl"))) throw new Error("test stack: rpcUrl is not https");
  for (const k of CONTRACTS) {
    if (!StrKey.isValidContract(str(k))) throw new Error(`test stack: ${k} is not a contract`);
  }
  for (const k of NAMES) {
    if (!/^[a-z][a-z0-9-]*@\d+\.\d+\.\d+$/.test(str(k))) throw new Error(`test stack: ${k} is not <name>@<version>`);
  }
  if (!/^[0-9a-f]{64}$/.test(str("accountWasmHash"))) throw new Error("test stack: accountWasmHash is not 32-byte hex");
  return {
    label: str("label"),
    network: str("network"),
    rpcUrl: str("rpcUrl"),
    factory: str("factory"),
    accountWasmHash: str("accountWasmHash"),
    docCompiler: str("docCompiler"),
    verifiersRegistry: str("verifiersRegistry"),
    webauthnVerifier: str("webauthnVerifier"),
    webauthnVerifierName: str("webauthnVerifierName"),
    mldsaVerifier: str("mldsaVerifier"),
    mldsaVerifierName: str("mldsaVerifierName"),
  };
}

export interface LoadTestStackOptions {
  store?: ReadStore | null;
  /** Loads the config module; the default is the committed JSON, as its own
   *  chunk. */
  importConfig?: () => Promise<{ default: unknown }>;
}

/** The test stack, or `null` when this build or this browser has not opted
 *  in. Imports the config only after both checks pass. */
export async function loadTestStack(options: LoadTestStackOptions = {}): Promise<TestStack | null> {
  // A bare build constant: a mainnet build folds this to `return null`.
  if (!LABS_BUILD) return null;
  if (!testStackEnabled(options.store === undefined ? defaultStore() : options.store)) return null;
  const load = options.importConfig ?? (() => import("./perch-test-stack.testnet.json"));
  return parseTestStack((await load()).default);
}
