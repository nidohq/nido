/**
 * runSign — unified lifecycle engine for the /sign/ page.
 *
 * Branches on `req.operation.type`:
 *  - Non-raw-xdr (own actions): buildOperation → signAndSubmit → { hash }
 *  - raw-xdr (dApp): signTransactionXdr → the account's submit path
 *    (`submitPathFor`): its fee account (`feeAccountSubmitAndPoll`) when it
 *    has one in a build that turns it on, the relayer otherwise → { hash };
 *    or, in `sign-only` mode, the signed XDR unsubmitted → { signedXdr }
 *
 * Does NOT call postResultToOpener — that is the route's responsibility.
 */

import { Keypair, Transaction, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import type { SignRequest } from "./signRequest";
import { buildOperation } from "./operationBuilders";
import { signAndSubmit } from "../primaryPasskeySigner";
import { relayerSubmitAndConfirm } from "./submit";
import { signTransactionXdr } from "../walletSign.js";
import { NETWORK_PASSPHRASE, RPC_URL } from "../network.js";
import { submitPathFor } from "../submitPath";
import { enrolledFeeAccount, feeKeypairFor, feePrfSalt } from "../feeAccount/account";
import { feeAccountInvocation, feeAccountSubmitAndPoll } from "../feeAccount/submit";
import type { SignedAuth } from "./authSettle";

export interface RunSignHooks {
  onProgress?: (p: { phase: string; detail?: string }) => void;
  /** For a dApp transaction: the authorization tree the user reviewed
   *  (`previewTransactionAuth`'s `invocationXdr`). Required on that path. */
  reviewedInvocationXdr?: string;
  /** Handed the account's signed authorization before it is first sent
   *  anywhere, and awaited, so that a failure from then on can wait for it
   *  to die (`authSettle.ts`). Throw to stop before anything is sent. Not
   *  called in `sign-only` mode, where Nido does not submit. */
  onSigned?: (auth: SignedAuth) => void | Promise<void>;
}

/** The submitted transaction's hash, or (`sign-only`) the signed XDR. */
export type RunSignResult = { hash: string; signedXdr?: undefined } | { hash?: undefined; signedXdr: string };

export async function runSign(req: SignRequest, hooks?: RunSignHooks): Promise<RunSignResult> {
  if (req.operation.type !== "raw-xdr") {
    // Own-action path: build the op then sign+submit via primary passkey.
    const op = await buildOperation(req.operation, req.account);
    const res = await signAndSubmit({
      account: req.account,
      operation: op,
      onProgress: hooks?.onProgress,
      onSigned: hooks?.onSigned,
    });
    return { hash: res.hash };
  }

  // dApp raw-xdr path (submitMode: "return-to-dapp"): Nido signs and submits
  // (Model A), then returns the confirmed hash to the caller. The route is
  // responsible for postResultToOpener.
  const networkPassphrase = req.networkPassphrase ?? NETWORK_PASSPHRASE;
  if (!hooks?.reviewedInvocationXdr) {
    throw new Error("This transaction's authorization wasn't reviewed, so it can't be signed.");
  }

  const onStatus = (msg: string) => {
    hooks?.onProgress?.({ phase: "sign", detail: msg });
  };

  // Asked once, for the submit. In `sign-only` mode the signed XDR leaves
  // Nido for the dApp, which submits it however it likes, so it gets the
  // sign-only expiration and no fee account is asked for.
  const signOnly = req.submitMode === "sign-only";
  const path = signOnly ? "relayer" : submitPathFor(req.account);
  const payer = path === "fee-account" ? enrolledFeeAccount(req.account) : null;
  if (path === "fee-account" && !payer) throw new Error("unreachable: fee-account path without an enrolled fee account");
  // Set by the ceremony, from the same prompt (`signTransactionXdr`'s `fee`).
  let feeKey = null as Keypair | null;

  const signed = await signTransactionXdr({
    account: req.account,
    txXdr: req.operation.xdr,
    networkPassphrase,
    reviewedInvocationXdr: hooks.reviewedInvocationXdr,
    onStatus,
    signOnly,
    onSigned: signOnly ? undefined : hooks?.onSigned,
    fee: payer
      ? { salt: feePrfSalt(payer), use: (prfOutput) => void (feeKey = feeKeypairFor(payer, prfOutput)) }
      : undefined,
  });

  if (signOnly) return { signedXdr: signed };

  const tx = TransactionBuilder.fromXDR(signed, networkPassphrase);

  if (payer) {
    if (!feeKey) throw new Error("unreachable: fee-account path without its key");
    hooks?.onProgress?.({ phase: "confirm" });
    const { hash } = await feeAccountSubmitAndPoll(
      feeAccountInvocation(tx as Transaction, req.account, feeKey.publicKey()),
      feeKey,
      payer,
      new rpc.Server(RPC_URL),
    );
    return { hash };
  }

  const onPoll = (info: { status: import("./submit").RelayerStatus | null; attempt: number; maxAttempts: number }) => {
    hooks?.onProgress?.({
      phase: "confirm",
      detail: `poll ${info.attempt}/${info.maxAttempts} status=${String(info.status)}`,
    });
  };

  const { hash } = await relayerSubmitAndConfirm(tx as Parameters<typeof relayerSubmitAndConfirm>[0], { onPoll });
  return { hash };
}
