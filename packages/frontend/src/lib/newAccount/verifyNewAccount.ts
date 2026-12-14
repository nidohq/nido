/**
 * The onboarding page's reads of a new account, against this build's Perch
 * deployment and the public RPC (never the relayer that submitted the setup).
 * `perch.verifyNewAccount` (passkey-sdk `perch/newAccount.ts`) says what an
 * acceptable account is.
 */

import { perch } from "@nidohq/passkey-sdk";
import { NETWORK_PASSPHRASE, RPC_URL } from "../network";
import type { MainKeyRecord } from "../pqKey/derive";
import { perchDeployment } from "../recovery/deployment.js";
import { checkHybridSetup, hybridRecordOnChain } from "./hybridSetup";

const chain = { rpcUrl: RPC_URL, networkPassphrase: NETWORK_PASSPHRASE };

/** Whether any contract is deployed at `account`. */
export async function accountDeployed(account: string): Promise<boolean> {
  return (await perch.readAccountCode({ ...chain, account })) !== null;
}

/** Resolve only if `account` is what a Nido setup leaves for `adminKey` on
 *  this build's deployment: the account `create_account` makes, or (unless
 *  `onlyFresh`) that account with its post-quantum first document applied,
 *  the key read from the account itself (`hybridRecordOnChain`,
 *  `checkHybridSetup`). Otherwise reject, with `perch.NewAccountRefused` for
 *  an account that is not it. A build without a deployment has nothing to
 *  check against, so it refuses.
 *
 *  The apex taking a hand-off and the account list promoting a finished
 *  setup hold no record of the setup's key, so they take either. The setup
 *  page passes `onlyFresh`: it tells a landed first document apart by its
 *  own record (`verifyHybridSetup`). */
export async function verifyNewNidoAccount(
  account: string,
  adminKey: Uint8Array,
  options: perch.VerifyNewAccountOptions & { onlyFresh?: boolean } = {},
): Promise<void> {
  const deployment = perchDeployment();
  if (!deployment) throw new Error("This build has no Perch deployment, so it cannot check a new account.");
  try {
    await perch.verifyNewAccount(chain, { account, adminKey, deployment }, options);
    return;
  } catch (err) {
    if (options.onlyFresh || !(err instanceof perch.NewAccountRefused) || err.problem !== "configured") throw err;
  }
  const reads = options.reads ?? perch.rpcNewAccountReads;
  const at = { ...chain, account };
  const code = await reads.code(at);
  if (code === null) throw new perch.NewAccountRefused("missing");
  const configuration = await reads.configuration(at);
  const record = hybridRecordOnChain(configuration, deployment);
  if (!record) throw new perch.NewAccountRefused("configured");
  const problem = checkHybridSetup(
    { account, adminKey, network: NETWORK_PASSPHRASE, deployment, record },
    code,
    configuration,
  );
  if (problem) throw new perch.NewAccountRefused(problem);
}

/** Resolve only if \`account\` is exactly what this device's setup left after
 *  its post-quantum document landed: \`create_account\`'s account for
 *  \`adminKey\` with the first document \`record\` describes applied, and
 *  nothing else (\`checkHybridSetup\`). Rejects with \`perch.NewAccountRefused\`
 *  otherwise. */
export async function verifyHybridSetup(
  account: string,
  adminKey: Uint8Array,
  record: Pick<MainKeyRecord, "commitment" | "verifier" | "verifierName">,
  reads: perch.NewAccountReads = perch.rpcNewAccountReads,
): Promise<void> {
  const deployment = perchDeployment();
  if (!deployment) throw new Error("This build has no Perch deployment, so it cannot check a new account.");
  const at = { ...chain, account };
  const code = await reads.code(at);
  if (code === null) throw new perch.NewAccountRefused("missing");
  if (code.wasmHash !== deployment.accountWasmHash) throw new perch.NewAccountRefused("code");
  const problem = checkHybridSetup(
    { account, adminKey, network: NETWORK_PASSPHRASE, deployment, record },
    code,
    await reads.configuration(at),
  );
  if (problem) throw new perch.NewAccountRefused(problem);
}

