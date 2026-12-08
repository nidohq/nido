/**
 * The labs ML-DSA demo, step by step, on the throwaway Perch test stack:
 *
 * 1. Create a Perch 0.6.0 account from the stack's factory, administered by
 *    a new passkey (`createDemoAccount`).
 * 2. Enrol an ML-DSA-65 key as a second signer: an `apply_doc` the passkey
 *    signs, adding the `pq-backstop` rule (`enrolMlDsa`). The same passkey
 *    ceremony yields the PRF secret that encrypts the key's seed.
 * 3. Make one call authorized by the ML-DSA key alone and submit it
 *    (`callWithMlDsa`), and the same call with the passkey for comparison
 *    (`callWithPasskey`).
 *
 * Its state (the throwaway fee payer, the passkey's public half, the account,
 * the key record) lives in this browser under the labs namespace, apart from
 * the wallet's own.
 */

import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { webAuthnSigDataBytes } from "@nidohq/passkey-sdk";
import { nidoKey } from "@nidohq/passkey-sdk/storage";
import { Keypair } from "@stellar/stellar-sdk";
import type { TestStack } from "../testStack";
import {
  applyDocArgs,
  authorizedCall,
  chainFor,
  createAccount,
  executeArgs,
  fundThrowaway,
  readAccount,
  NotLanded,
  ruleId,
  TX_TIMEOUT_SECONDS,
  type CallResult,
  type SignerPart,
} from "./chain";
import { devRawRecord, newPrfSalt, parseKeyRecord, prfRecord, recordSeed, seedToMnemonic, type KeyRecord } from "./custody";
import { ADMIN_RULE, backstopDoc, docBytes, PQ_RULE } from "./doc";
import { keyFromSeed, newSeed, signSigData } from "./key";
import { assertDemoPasskey, createDemoPasskey } from "./passkey";

/** The demo's call: `execute(<the stack's factory>, version, [])`, the
 *  account calling a read-only function as itself. It changes nothing; the
 *  point is the account's authorization of it. */
export const DEMO_CALL_FN = "version";

/** How long after signing a pending enrolment may still land: the
 *  transaction's time bound and a minute's margin, in milliseconds. */
export const PENDING_WINDOW_MS = (TX_TIMEOUT_SECONDS + 60) * 1000;

export interface DemoState {
  v: 1;
  /** The stack this state belongs to (its factory); state from another stack
   *  is dropped. */
  factory: string;
  payerSecret?: string;
  passkey?: { credentialId: string; publicKey: string; prfAtCreation: boolean };
  account?: string;
  createTx?: string;
  enrolTx?: string;
  key?: KeyRecord;
  /** A key whose enrolment was signed but is not yet known to have landed,
   *  with the hash of the document that enrols it and the time (ms) after
   *  which its transaction can no longer land. */
  pendingKey?: KeyRecord;
  pendingDocHash?: string;
  pendingUntil?: number;
}

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function demoStateKey(): string {
  return nidoKey("labs:mldsa-demo:v1");
}

export function loadDemoState(stack: Pick<TestStack, "factory">, store: Store = localStorage): DemoState {
  try {
    const raw = store.getItem(demoStateKey());
    if (raw) {
      const s = JSON.parse(raw) as DemoState;
      if (s.v === 1 && s.factory === stack.factory) {
        if (s.key) s.key = parseKeyRecord(JSON.stringify(s.key)) ?? undefined;
        if (s.pendingKey) s.pendingKey = parseKeyRecord(JSON.stringify(s.pendingKey)) ?? undefined;
        if (!s.pendingKey || typeof s.pendingDocHash !== "string" || typeof s.pendingUntil !== "number") {
          clearPending(s);
        }
        return s;
      }
    }
  } catch {
    // An unreadable state starts over.
  }
  return { v: 1, factory: stack.factory };
}

function clearPending(state: DemoState): void {
  delete state.pendingKey;
  delete state.pendingDocHash;
  delete state.pendingUntil;
}

export function saveDemoState(state: DemoState, store: Store = localStorage): void {
  store.setItem(demoStateKey(), JSON.stringify(state));
}

export function forgetDemoState(store: Store = localStorage): void {
  store.removeItem(demoStateKey());
}

export type Progress = (message: string) => void;

async function payer(state: DemoState, progress: Progress): Promise<Keypair> {
  if (state.payerSecret) return Keypair.fromSecret(state.payerSecret);
  progress("Funding a throwaway testnet fee payer from Friendbot…");
  const kp = Keypair.random();
  await fundThrowaway(kp);
  state.payerSecret = kp.secret();
  return kp;
}

/** Step 1: a passkey, and a 0.6.0 account it administers. */
export async function createDemoAccount(stack: TestStack, state: DemoState, progress: Progress): Promise<void> {
  const chain = chainFor(stack);
  const fee = await payer(state, progress);
  saveDemoState(state);
  if (!state.passkey) {
    progress("Creating a passkey for the test-stack account…");
    const pk = await createDemoPasskey(`Nido labs test-stack account ${new Date().toISOString().slice(0, 10)}`);
    state.passkey = {
      credentialId: bytesToHex(pk.credentialId),
      publicKey: bytesToHex(pk.publicKey),
      prfAtCreation: pk.prfAtCreation,
    };
    saveDemoState(state);
  }
  progress("Creating the account through the test stack's factory…");
  const created = await createAccount(chain, fee, stack.factory, hexToBytes(state.passkey.publicKey));
  state.account = created.account;
  state.createTx = created.hash;
  saveDemoState(state);
}

function passkeyPart(stack: TestStack, state: DemoState, signature: Parameters<typeof webAuthnSigDataBytes>[0]): SignerPart {
  return {
    signer: { kind: "external", verifier: stack.webauthnVerifier, key: hexToBytes(state.passkey!.publicKey) },
    signature: webAuthnSigDataBytes(signature),
  };
}

/** The passkey ceremony gave no PRF secret, and the dev fallback was not
 *  accepted: nothing was submitted. */
export class NoPrf extends Error {
  constructor() {
    super("This passkey gave no PRF secret, so it cannot encrypt the ML-DSA key.");
    this.name = "NoPrf";
  }
}

export interface Enrolment {
  /** The 24-word backup, shown once now. */
  phrase: string;
  result: CallResult;
  docHash: string;
}

/** Step 2: a new ML-DSA key, enrolled by an `apply_doc` the passkey signs.
 *  Without PRF the key is kept in clear only if `allowDevRaw`; otherwise
 *  this throws `NoPrf` before anything is submitted. */
export async function enrolMlDsa(
  stack: TestStack,
  state: DemoState,
  allowDevRaw: boolean,
  progress: Progress,
): Promise<Enrolment> {
  if (!state.account || !state.passkey) throw new Error("Create the test-stack account first.");
  const chain = chainFor(stack);
  const fee = await payer(state, progress);
  const seed = newSeed();
  const key = keyFromSeed(seed);
  const doc = backstopDoc({ stack, passkeyKey: hexToBytes(state.passkey.publicKey), mldsaCommitment: key.commitment });
  const { canonical, hash } = docBytes(doc);
  const before = await readAccount(chain, fee, state.account);
  const salt = newPrfSalt();
  let record: KeyRecord | undefined;

  progress("Approve with your passkey: it signs the document and unlocks storage for the new key…");
  const result = await authorizedCall(chain, fee, {
    account: state.account,
    contract: state.account,
    fn: "apply_doc",
    args: applyDocArgs(canonical, before.revision),
    ruleId: ruleId(before, ADMIN_RULE),
    sign: async (digest) => {
      const { signature, prfOutput } = await assertDemoPasskey({
        credentialId: hexToBytes(state.passkey!.credentialId),
        challenge: digest,
        prfSalt: salt,
      });
      if (prfOutput) {
        record = await prfRecord({
          seed,
          publicKey: key.publicKey,
          commitment: key.commitment,
          credentialId: hexToBytes(state.passkey!.credentialId),
          salt,
          prfOutput,
        });
      } else if (allowDevRaw) {
        record = devRawRecord({ seed, publicKey: key.publicKey, commitment: key.commitment });
      } else {
        throw new NoPrf();
      }
      state.pendingKey = record;
      state.pendingDocHash = hash;
      state.pendingUntil = Date.now() + PENDING_WINDOW_MS;
      saveDemoState(state);
      progress("Submitting the document…");
      return passkeyPart(stack, state, signature);
    },
  }).catch((err: unknown) => {
    if (err instanceof NotLanded) {
      clearPending(state);
      saveDemoState(state);
    }
    throw err;
  });
  state.key = record;
  state.enrolTx = result.landed?.hash;
  clearPending(state);
  saveDemoState(state);

  const after = await readAccount(chain, fee, state.account);
  ruleId(after, PQ_RULE);
  if (after.docHash !== hash) throw new Error("The account's applied document is not the one just signed.");
  return { phrase: seedToMnemonic(seed), result, docHash: hash };
}

/** What to do with a pending enrolment, given the account's applied document:
 *  promote its key if that document is the one applied, drop it once its
 *  transaction can no longer land, and wait until then. */
export function settlePending(
  pending: { docHash: string; until: number },
  appliedDocHash: string | null,
  now: number,
): "promote" | "drop" | "wait" {
  if (appliedDocHash === pending.docHash) return "promote";
  return now > pending.until ? "drop" : "wait";
}

/** Finish an enrolment whose outcome was never seen (the page closed, or the
 *  wait for the transaction failed), by reading the account. */
export async function resumeEnrolment(stack: TestStack, state: DemoState, progress: Progress): Promise<void> {
  if (!state.pendingKey || !state.account) return;
  progress("Checking whether the last enrolment landed…");
  const account = await readAccount(chainFor(stack), await payer(state, progress), state.account);
  const outcome = settlePending(
    { docHash: state.pendingDocHash!, until: state.pendingUntil! },
    account.docHash,
    Date.now(),
  );
  if (outcome === "wait") return;
  if (outcome === "promote") state.key = state.pendingKey;
  clearPending(state);
  saveDemoState(state);
}

/** The enrolled key's seed: a passkey ceremony for a PRF record, none for
 *  the dev fallback. */
export async function unlockSeed(state: DemoState): Promise<Uint8Array> {
  const record = state.key;
  if (!record) throw new Error("No ML-DSA key is enrolled.");
  if (record.custody.kind === "dev-raw") return recordSeed(record);
  const { prfOutput } = await assertDemoPasskey({
    credentialId: hexToBytes(record.custody.credentialId),
    challenge: crypto.getRandomValues(new Uint8Array(32)),
    prfSalt: hexToBytes(record.custody.salt),
  });
  if (!prfOutput) throw new Error("The passkey gave no PRF secret this time, so the key stays locked.");
  return recordSeed(record, prfOutput);
}

function demoCall(stack: TestStack, state: DemoState) {
  return { account: state.account!, contract: state.account!, fn: "execute", args: executeArgs(stack.factory, DEMO_CALL_FN) };
}

/** Step 3: the demo call, authorized by the ML-DSA key alone. `tamper` flips
 *  one signature bit and only simulates, to show the refusal. */
export async function callWithMlDsa(
  stack: TestStack,
  state: DemoState,
  seed: Uint8Array,
  progress: Progress,
  tamper = false,
): Promise<CallResult> {
  if (!state.account || !state.key) throw new Error("Enrol an ML-DSA key first.");
  const chain = chainFor(stack);
  const fee = await payer(state, progress);
  const key = keyFromSeed(seed);
  if (bytesToHex(key.commitment) !== state.key.commitment) throw new Error("This seed is not the enrolled key.");
  const account = await readAccount(chain, fee, state.account);
  progress(tamper ? "Simulating a tampered signature…" : "Signing with the ML-DSA key and submitting…");
  return authorizedCall(chain, fee, {
    ...demoCall(stack, state),
    ruleId: ruleId(account, PQ_RULE),
    submit: !tamper,
    sign: async (digest) => {
      const signature = signSigData(key, digest);
      // A byte inside the 3,309-byte signature: the last 3 bytes of the XDR
      // are padding, and the key comes first.
      if (tamper) signature[signature.length - 1000]! ^= 1;
      return { signer: { kind: "external", verifier: stack.mldsaVerifier, key: key.commitment }, signature };
    },
  });
}

/** The same call, authorized by the passkey under `admin`, for comparison. */
export async function callWithPasskey(stack: TestStack, state: DemoState, progress: Progress): Promise<CallResult> {
  if (!state.account || !state.passkey) throw new Error("Create the test-stack account first.");
  const chain = chainFor(stack);
  const fee = await payer(state, progress);
  const account = await readAccount(chain, fee, state.account);
  progress("Approve with your passkey to make the same call…");
  return authorizedCall(chain, fee, {
    ...demoCall(stack, state),
    ruleId: ruleId(account, ADMIN_RULE),
    sign: async (digest) => {
      const { signature } = await assertDemoPasskey({
        credentialId: hexToBytes(state.passkey!.credentialId),
        challenge: digest,
      });
      progress("Submitting…");
      return passkeyPart(stack, state, signature);
    },
  });
}
