/**
 * The demo's transactions on the test stack, submitted from a throwaway,
 * Friendbot-funded testnet key held in this browser.
 *
 * Nido's relayer sponsors transactions for Nido's own deployment; the demo
 * does not send test-stack calls through it. The throwaway key pays fees and
 * signs only the transaction envelope; the account's authorization comes from
 * the signers on its auth entry (the passkey or the ML-DSA key), as with
 * every Perch call.
 *
 * Every authorized call is simulated twice: in recording mode, to learn the
 * account's auth entry, then, once signed, in enforce mode, which runs the
 * account's `__check_auth` and its verifier and prices the transaction. The
 * second simulation's figures are the cost the page shows.
 */

import { Buffer } from "buffer";
import { buildAuthHashAt, credentialAddress, injectAuthPayloadXdr } from "@nidohq/passkey-sdk";
import { authPayloadXdr, signingDigest, type SignerKey } from "@stellar-registry/perch";
import {
  Address,
  Keypair,
  nativeToScVal,
  Operation,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";

export const FRIENDBOT_URL = "https://friendbot.stellar.org";
/** Seconds a built transaction stays valid: after that it cannot land. */
export const TX_TIMEOUT_SECONDS = 300;
/** Ledgers an auth entry's signature stays valid: about ten minutes. */
export const SIGNATURE_LEDGERS = 120;

export interface Chain {
  server: rpc.Server;
  passphrase: string;
}

export function chainFor(stack: { rpcUrl: string; network: string }): Chain {
  return { server: new rpc.Server(stack.rpcUrl), passphrase: stack.network };
}

/** Fund a new throwaway testnet key from Friendbot. */
export async function fundThrowaway(kp: Keypair, fetchImpl: typeof fetch = fetch): Promise<void> {
  const resp = await fetchImpl(`${FRIENDBOT_URL}?addr=${kp.publicKey()}`);
  if (!resp.ok) throw new Error(`Friendbot did not fund the fee payer (${resp.status}).`);
}

function bytes(b: Uint8Array): xdr.ScVal {
  return xdr.ScVal.scvBytes(Buffer.from(b));
}

async function build(chain: Chain, payer: Keypair, contract: string, fn: string, args: xdr.ScVal[]): Promise<Transaction> {
  const source = await chain.server.getAccount(payer.publicKey());
  return new TransactionBuilder(source, { fee: "10000000", networkPassphrase: chain.passphrase })
    .addOperation(Operation.invokeContractFunction({ contract, function: fn, args }))
    .setTimeout(TX_TIMEOUT_SECONDS)
    .build();
}

function simError(sim: rpc.Api.SimulateTransactionResponse): string | null {
  return rpc.Api.isSimulationError(sim) ? sim.error : null;
}

/** A read: the simulated return value of `contract.fn(args)`, decoded. */
export async function view(chain: Chain, payer: Keypair, contract: string, fn: string, args: xdr.ScVal[] = []): Promise<unknown> {
  const sim = await chain.server.simulateTransaction(await build(chain, payer, contract, fn, args));
  const err = simError(sim);
  if (err) throw new Error(`${fn} failed: ${err}`);
  const ok = sim as rpc.Api.SimulateTransactionSuccessResponse;
  return ok.result ? scValToNative(ok.result.retval) : undefined;
}

export interface Landed {
  hash: string;
  ledger: number;
  /** What the transaction paid in all, in stroops. */
  feeCharged: bigint;
}

/** A signed transaction that did not take effect and no longer can: it was
 *  never sent, the network turned it away, or it landed and failed. Any other
 *  error leaves its outcome unknown. */
export class NotLanded extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotLanded";
  }
}

/** Submit and wait for the result. Throws `NotLanded` when the transaction
 *  certainly took no effect. */
export async function sendAndWait(chain: Pick<Chain, "server">, tx: Transaction): Promise<Landed> {
  const sent = await chain.server.sendTransaction(tx);
  if (sent.status === "ERROR") {
    throw new NotLanded(`The network refused the transaction: ${sent.errorResult?.result.type ?? "unknown"}`);
  }
  if (sent.status === "TRY_AGAIN_LATER") throw new NotLanded("The network is busy and did not take the transaction.");
  if (sent.status !== "PENDING") throw new Error(`The network answered ${sent.status} for ${sent.hash}.`);
  let got = await chain.server.getTransaction(sent.hash);
  for (let i = 0; got.status === "NOT_FOUND" && i < 40; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    got = await chain.server.getTransaction(sent.hash);
  }
  if (got.status === "FAILED") throw new NotLanded(`Transaction ${sent.hash} FAILED.`);
  if (got.status !== "SUCCESS") throw new Error(`Transaction ${sent.hash} ${got.status}.`);
  return { hash: sent.hash, ledger: got.ledger, feeCharged: BigInt(String(got.resultXdr.feeCharged)) };
}

/** Simulate, assemble, sign as the payer, submit, and wait: for calls that
 *  need no account authorization. */
export async function submitPlain(chain: Chain, payer: Keypair, contract: string, fn: string, args: xdr.ScVal[]): Promise<Landed & { retval: unknown }> {
  const tx = await build(chain, payer, contract, fn, args);
  const sim = await chain.server.simulateTransaction(tx);
  const err = simError(sim);
  if (err) throw new Error(`${fn} failed in simulation: ${err}`);
  const ok = sim as rpc.Api.SimulateTransactionSuccessResponse;
  const assembled = rpc.assembleTransaction(tx, ok).build();
  assembled.sign(payer);
  const landed = await sendAndWait(chain, assembled);
  return { ...landed, retval: ok.result ? scValToNative(ok.result.retval) : undefined };
}

/** Create a Perch 0.6.0 account administered by `passkeyKey` through the
 *  stack's factory (`create_passkey`: permissionless; the address commits to
 *  the salt and the signer). */
export async function createAccount(
  chain: Chain,
  payer: Keypair,
  factory: string,
  passkeyKey: Uint8Array,
  salt: Uint8Array = crypto.getRandomValues(new Uint8Array(32)),
): Promise<Landed & { account: string }> {
  const out = await submitPlain(chain, payer, factory, "create_passkey", [bytes(salt), bytes(passkeyKey)]);
  if (typeof out.retval !== "string") throw new Error("The factory did not return an account address.");
  return { ...out, account: out.retval };
}

export interface AccountState {
  revision: bigint;
  /** Installed rules by name. */
  rules: { id: number; name: string }[];
  docHash: string | null;
  docCompiler: string;
}

/** The account's `configuration()` view: its revision and rules. */
export async function readAccount(chain: Chain, payer: Keypair, account: string): Promise<AccountState> {
  const c = (await view(chain, payer, account, "configuration")) as {
    revision: bigint;
    rules: { id: number; name: string }[];
    doc_hash?: Buffer | null;
    infra: { doc_compiler: string };
  };
  return {
    revision: BigInt(c.revision),
    rules: c.rules.map((r) => ({ id: Number(r.id), name: String(r.name) })),
    docHash: c.doc_hash ? Buffer.from(c.doc_hash).toString("hex") : null,
    docCompiler: c.infra.doc_compiler,
  };
}

export function ruleId(state: AccountState, name: string): number {
  const rule = state.rules.find((r) => r.name === name);
  if (!rule) throw new Error(`The account has no rule named ${name}.`);
  return rule.id;
}

/** One signer's part of the account's `AuthPayload`. */
export interface SignerPart {
  signer: SignerKey;
  /** `sig_data`: what the signer's verifier reads. */
  signature: Uint8Array;
}

/** What one authorized call cost, from its enforce-mode simulation. */
export interface CallCost {
  /** CPU instructions the transaction declares (the RPC's estimate, which
   *  includes `__check_auth` and the verifier). */
  instructions: number;
  /** The resource fee, in stroops. */
  resourceFee: bigint;
  /** Bytes of the signer's `sig_data`. */
  sigDataBytes: number;
  /** Bytes of the whole signed transaction envelope. */
  txBytes: number;
}

export interface CallResult extends CallCost {
  landed?: Landed;
}

export interface AuthorizedCall {
  account: string;
  contract: string;
  fn: string;
  args: xdr.ScVal[];
  /** The rule that authorizes the call, by id. */
  ruleId: number;
  /** Sign the account's auth digest (perch-js `signingDigest`). */
  sign(digest: Uint8Array): Promise<SignerPart>;
  /** Submit after the enforce-mode simulation passes (default), or stop
   *  there. */
  submit?: boolean;
}

/** Find the account's auth entry among a simulation's. */
function accountEntry(entries: xdr.SorobanAuthorizationEntry[], account: string): number {
  const i = entries.findIndex(
      (e) => {
        const address = credentialAddress(e);
        return address !== null && Address.fromScAddress(address).toString() === account;
      },
  );
  if (i < 0) throw new Error("The simulation asked for no authorization from the account.");
  return i;
}

/** The enforce-mode simulation of a signed call failed: the account, or its
 *  verifier, did not accept the signature. Nothing was submitted. */
export class SignatureRefused extends NotLanded {
  constructor(simulationError: string) {
    super(`The account refused the signature: ${simulationError}`);
    this.name = "SignatureRefused";
  }
}

/** Call `contract.fn(args)` authorized by one signer of `account`, and report
 *  its cost. An enforce-mode simulation that refuses the signature throws
 *  `SignatureRefused`; any other failure between signing and sending throws
 *  `NotLanded`. */
export async function authorizedCall(chain: Chain, payer: Keypair, call: AuthorizedCall): Promise<CallResult> {
  const tx = await build(chain, payer, call.contract, call.fn, call.args);
  const recorded = await chain.server.simulateTransaction(tx, undefined, undefined, false);
  const err = simError(recorded);
  if (err) throw new Error(`${call.fn} failed in simulation: ${err}`);
  const ok = recorded as rpc.Api.SimulateTransactionSuccessResponse;
  const entries = ok.result?.auth ?? [];
  const at = accountEntry(entries, call.account);

  const expiration = ok.latestLedger + SIGNATURE_LEDGERS;
  // injectAuthPayloadXdr signs the first entry: the account's must be it.
  if (at !== 0) throw new Error("The account's authorization is not the call's first.");
  const payload = buildAuthHashAt(entries[at]!, chain.passphrase, expiration);
  const digest = signingDigest(call.account, payload, [call.ruleId]);
  const part = await call.sign(digest);
  const { assembled, cost } = await prepare(chain, payer, call, entries, ok.latestLedger, part).catch(
    (err: unknown) => {
      throw err instanceof NotLanded ? err : new NotLanded(err instanceof Error ? err.message : String(err));
    },
  );
  if (call.submit === false) return cost;
  return { ...cost, landed: await sendAndWait(chain, assembled) };
}

/** The signed, priced transaction for an authorized call, and its cost. */
async function prepare(
  chain: Chain,
  payer: Keypair,
  call: AuthorizedCall,
  entries: xdr.SorobanAuthorizationEntry[],
  latestLedger: number,
  part: SignerPart,
): Promise<{ assembled: Transaction; cost: CallCost }> {
  const source = await chain.server.getAccount(payer.publicKey());
  const unsignedTx = new TransactionBuilder(source, { fee: "10000000", networkPassphrase: chain.passphrase })
    .addOperation(
      Operation.invokeContractFunction({ contract: call.contract, function: call.fn, args: call.args, auth: entries }),
    )
    .setTimeout(TX_TIMEOUT_SECONDS)
    .build();
  // A stellar-sdk 17 transaction is immutable: this returns the signed copy.
  const signedTx = injectAuthPayloadXdr(
    unsignedTx,
    authPayloadXdr({ contextRuleIds: [call.ruleId], signers: [part] }),
    latestLedger,
    SIGNATURE_LEDGERS,
  );
  const enforced = await chain.server.simulateTransaction(signedTx, undefined, "enforce", false);
  const refused = simError(enforced);
  if (refused) throw new SignatureRefused(refused);
  const final = enforced as rpc.Api.SimulateTransactionSuccessResponse;
  const assembled = rpc.assembleTransaction(signedTx, final).build();
  assembled.sign(payer);

  const data = final.transactionData.build();
  const cost: CallCost = {
    instructions: data.resources.instructions,
    resourceFee: BigInt(String(data.resourceFee)),
    sigDataBytes: part.signature.length,
    txBytes: assembled.toEnvelope().toXDR().length,
  };
  return { assembled, cost };
}

/** `apply_doc(doc_json, 0, Some(expected_revision))`. */
export function applyDocArgs(canonical: Uint8Array, expectedRevision: bigint): xdr.ScVal[] {
  return [bytes(canonical), xdr.ScVal.scvU32(0), nativeToScVal(expectedRevision, { type: "u64" })];
}

/** `execute(target, fn, [])`: a call the account makes as itself. */
export function executeArgs(target: string, fn: string): xdr.ScVal[] {
  return [Address.fromString(target).toScVal(), xdr.ScVal.scvSymbol(fn), xdr.ScVal.scvVec([])];
}
