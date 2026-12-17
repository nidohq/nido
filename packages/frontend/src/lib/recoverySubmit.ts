/**
 * Two submission strategies for recovery calls that are not the account's
 * own passkey-signed operations (those use `primaryPasskeySigner.ts`):
 *
 *   - `submitPermissionlessOp`: opening attempts, ZK evidence, baselines,
 *     and completions (the completion's auth entry selects the zero-signer
 *     recovery rule, so it carries no signature). Where the build has a
 *     relayer (mainnet), the relayer pays (nidohq/nido#456); otherwise a
 *     Friendbot-funded ephemeral G does, which only exists on testnet.
 *     Simulation runs with any pre-filled auth entries, so the footprint
 *     includes the account's `__check_auth`.
 *   - `submitGuardianOp`: a `G…` guardian's approval. The guardian is both
 *     source and signer of a classic transaction signed through the
 *     `walletConnect.ts` session; a `require_auth` of a G-address is
 *     satisfied by the envelope signature, so the envelope must authorize
 *     exactly the approval the guardian reviewed (`perch.guardianApprovalProblem`).
 */
import { rpc, TransactionBuilder, Transaction, xdr } from '@stellar/stellar-sdk';
import { operationWithoutAuth, perch } from '@nidohq/passkey-sdk';
import { RPC_URL, NETWORK_PASSPHRASE, RELAYER_SIM_SOURCE } from './network.js';
import { getSubmitter } from './primaryPasskeySigner.js';
import { relayerEnabled } from './relayerClient.js';
import { relayerSubmitAndConfirm } from './signing/submit.js';
import { signTransaction as walletSignTransaction } from './walletConnect.js';

/** Submit a PERMISSIONLESS operation (no on-chain `require_auth`) using a
 *  funded ephemeral G-address as fee-payer/source. Simulate → assemble →
 *  sign (submitter only) → send → poll. `authMode: 'enforce'` simulates with
 *  the operation's own, complete auth entries (a recovery completion, whose
 *  controller check only runs inside `__check_auth`). `retval` is the
 *  applied transaction's return value, never the simulation's: another
 *  transaction landing in between can change what the call returns. */
export async function submitPermissionlessOp(
  operation: xdr.Operation,
  authMode?: 'enforce',
  deps: { relayer?: boolean } = {},
): Promise<{ hash: string; retval: xdr.ScVal | undefined }> {
  const server = new rpc.Server(RPC_URL);
  if (deps.relayer ?? relayerEnabled()) return submitPermissionlessViaRelayer(server, operation, authMode);
  const submitter = await getSubmitter();
  const sourceAccount = await server.getAccount(submitter.publicKey());

  const opClone = xdr.Operation.fromXDR(operation.toXDR());
  const simTx = new TransactionBuilder(sourceAccount, {
    fee: '10000000',
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(opClone)
    .setTimeout(0)
    .build();

  // Classic address credentials, as before stellar-sdk 17 (whose default is v2).
  const sim = await server.simulateTransaction(simTx, undefined, authMode, false);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`Simulation failed: ${(sim as rpc.Api.SimulateTransactionErrorResponse).error}`);
  }
  const successSim = sim as rpc.Api.SimulateTransactionSuccessResponse;

  const assembled = rpc.assembleTransaction(simTx, successSim).build();
  assembled.sign(submitter);
  const sendResult = await server.sendTransaction(assembled);
  if (sendResult.status === 'ERROR') {
    throw new Error(`Submit rejected: ${sendResult.errorResult?.toXDR('base64') ?? 'unknown'}`);
  }
  const applied = await pollUntilDone(server, sendResult.hash);
  return { hash: sendResult.hash, retval: applied.returnValue };
}

/** The relayer path of `submitPermissionlessOp`: simulate from the
 *  relayer's simulation source (any account that exists; it signs nothing),
 *  then hand the host function and its auth entries to the relayer, which
 *  sources, pays for and submits the transaction. `retval` is read from the
 *  applied transaction, as on the classic path. */
async function submitPermissionlessViaRelayer(
  server: rpc.Server,
  operation: xdr.Operation,
  authMode?: 'enforce',
): Promise<{ hash: string; retval: xdr.ScVal | undefined }> {
  if (!RELAYER_SIM_SOURCE) throw new Error('Relayer simulation source is not configured.');
  const sourceAccount = await server.getAccount(RELAYER_SIM_SOURCE);
  const simTx = new TransactionBuilder(sourceAccount, {
    fee: '10000000',
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(xdr.Operation.fromXDR(operation.toXDR()))
    .setTimeout(0)
    .build();

  // Classic address credentials, as on the classic path.
  const sim = await server.simulateTransaction(simTx, undefined, authMode, false);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`Simulation failed: ${(sim as rpc.Api.SimulateTransactionErrorResponse).error}`);
  }
  const assembled = rpc.assembleTransaction(simTx, sim as rpc.Api.SimulateTransactionSuccessResponse).build();
  const { hash } = await relayerSubmitAndConfirm(assembled);
  const applied = await pollUntilDone(server, hash);
  return { hash, retval: applied.returnValue };
}

/** Submit a GUARDIAN-authed operation: a plain classic transaction sourced
 *  by `guardianAddress`, signed via the connected wallet kit
 *  (`walletConnect.ts`). Fee-payer is the SAME guardian account (simplest
 *  correct thing for an experimental page — the guardian's account must be
 *  funded on testnet). The envelope goes to the wallet only if it
 *  authorizes exactly `approval`: the controller wrote its authorization
 *  tree at simulation, and the guardian's signature covers all of it. */
export async function submitGuardianOp(
  operation: xdr.Operation,
  guardianAddress: string,
  approval: perch.GuardianApproval,
): Promise<{ hash: string }> {
  const server = new rpc.Server(RPC_URL);
  const sourceAccount = await server.getAccount(guardianAddress);
  // The binding simulated from a placeholder source, so the entry it left
  // names the guardian by address credentials, which the envelope signature
  // does not satisfy. Record afresh with the guardian as the source.
  const opClone = operationWithoutAuth(operation);
  const tx = new TransactionBuilder(sourceAccount, {
    fee: '1000000',
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(opClone)
    .setTimeout(60)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`Simulation failed: ${(sim as rpc.Api.SimulateTransactionErrorResponse).error}`);
  }
  const envelope = rpc.assembleTransaction(tx, sim as rpc.Api.SimulateTransactionSuccessResponse).build().toXDR();
  const problem = perch.guardianApprovalProblem(envelope, guardianAddress, approval);
  if (problem) throw new Error(problem);

  const { signedTxXdr, submitted } = await walletSignTransaction(envelope, {
    networkPassphrase: NETWORK_PASSPHRASE,
    address: guardianAddress,
  });
  if (submitted) {
    // The Nido module relayer-submitted already; signedTxXdr is the tx hash.
    return { hash: signedTxXdr };
  }

  const signedTx = TransactionBuilder.fromXDR(signedTxXdr, NETWORK_PASSPHRASE) as Transaction;
  const sendResult = await server.sendTransaction(signedTx);
  if (sendResult.status === 'ERROR') {
    throw new Error(`Submit rejected: ${sendResult.errorResult?.toXDR('base64') ?? 'unknown'}`);
  }
  await pollUntilDone(server, sendResult.hash);
  return { hash: sendResult.hash };
}

async function pollUntilDone(
  server: rpc.Server,
  hash: string,
): Promise<rpc.Api.GetSuccessfulTransactionResponse> {
  let getResult = await server.getTransaction(hash);
  for (let i = 0; getResult.status === 'NOT_FOUND' && i < 30; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    getResult = await server.getTransaction(hash);
  }
  if (getResult.status !== 'SUCCESS') {
    throw new Error(`Tx ${hash} ${getResult.status}`);
  }
  return getResult;
}
