/**
 * Builds an `xdr.Operation` from an `OperationDescriptor` (all kinds except
 * `raw-xdr`, which callers decode directly from the descriptor's `.xdr`
 * field).
 *
 * This module relocates the existing per-page op-build logic behind one switch
 * so the unified signing surface can construct the operation without
 * duplicating each page's binding usage. No new on-chain behavior is added —
 * every branch mirrors its source call site:
 *
 *   register          → account/index.astro runNameClaim (through the account's `execute`)
 *   registry-name-request → Stellar Registry `preauthorize_account` (lib/stellarRegistry)
 *   transfer          → lib/transfer/buildSend.ts buildSendOperation
 *   apply-policy-doc  → the ONE policy write (buildApplyDocTx); both
 *                       delegate pages and the policy builder route here
 *
 * DOC-ONLY: the add-context-rule / remove-context-rule descriptors THROW —
 * the account has no general rule mutators (add_context_rule is hard-gated
 * to the zk-recovery completion window), so a stale stashed request must
 * fail with guidance here rather than as Error(Contract, #19) on-chain.
 */

import { Address, Operation, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { buildApplyDocTx, parsePolicyDocJson } from "@nidohq/passkey-sdk";
import type { OperationDescriptor } from "./signRequest";
import { buildSendOperation } from "../transfer/buildSend.js";
import { fetchRegistryAddress } from "../policyChainFetch.js";
import { RPC_URL, NETWORK_PASSPHRASE } from "../network.js";
import { isClaimableName } from "../claimFlow.js";
import { STELLAR_REGISTRY_NIDO, preauthorizeAccountArgs } from "../stellarRegistry.js";
import { hybridEditProblem, recoveryEditProblem } from "../policy/docDraft.js";
import { fetchAppliedDocument, fetchDocLimits } from "../policy/docPolicyFetch.js";

/** `account.execute(target, fn, args)`: a new Nido's admin rule covers only
 *  calls on the account itself, so it refuses to sign a direct call. */
function viaExecute(account: string, target: string, fn: string, args: xdr.ScVal[]): xdr.Operation {
  return Operation.invokeContractFunction({
    contract: account,
    function: "execute",
    args: [Address.fromString(target).toScVal(), nativeToScVal(fn, { type: "symbol" }), xdr.ScVal.scvVec(args)],
  });
}

/**
 * Turn an `OperationDescriptor` (any kind except `raw-xdr`) into a concrete
 * `xdr.Operation` ready for the lifecycle engine to simulate, auth-inject, and
 * sign.
 *
 * @param d   The operation descriptor (must not be `{ type: "raw-xdr" }`).
 * @param account  The smart-account contract id (C-address) that will execute
 *                 the operation.
 */
export async function buildOperation(
  d: Exclude<OperationDescriptor, { type: "raw-xdr" }>,
  account: string,
): Promise<xdr.Operation> {
  switch (d.type) {
    case "register": {
      if (!isClaimableName(d.name)) throw new Error(`"${d.name}" can't be claimed as a name.`);
      const nameRegistryId = await fetchRegistryAddress("name-registry");
      return viaExecute(account, nameRegistryId, "register", [
        Address.fromString(account).toScVal(),
        nativeToScVal(d.name, { type: "string" }),
      ]);
    }

    case "registry-name-request": {
      if (!isClaimableName(d.name)) throw new Error(`"${d.name}" can't be requested as a name.`);
      if (!STELLAR_REGISTRY_NIDO) throw new Error("Stellar Registry isn't deployed on this network.");
      return viaExecute(account, STELLAR_REGISTRY_NIDO, "preauthorize_account", preauthorizeAccountArgs(d.name, account));
    }

    case "transfer": {
      // Mirror: transfer/index.astro onReview + lib/transfer/buildSend.ts.
      // The smart account's execute(token, "transfer", [from, to, amount])
      // wrapper — identical to buildSendOperation.
      return buildSendOperation({
        smartAccount: account,
        tokenContractId: d.token,
        destination: d.to,
        amount: BigInt(d.amountRaw),
      });
    }

    case "add-context-rule": {
      // DOC-ONLY: the account has no general add_context_rule (it is
      // hard-gated to the zk-recovery completion window — DocOnlyWritePath,
      // Error(Contract, #19) on-chain). Session grants are policy-document
      // updates: /security/delegate/ composes them via
      // buildSessionGrantOperation → apply-policy-doc. Reaching this branch
      // means a STALE stashed SignRequest from before the doc-only rewrite.
      throw new Error(
        "doc-only: session grants are policy-document updates (apply_doc), not add_context_rule — restart the delegation from the dApp",
      );
    }

    case "apply-policy-doc": {
      // Mirror: components/PolicyBuilder.ts submit. The doc is parsed fresh
      // from the canonical JSON in the descriptor (never trusted as a live
      // object) and applied through the account's `apply_doc` surface —
      // the ONLY policy write path (doc-only ruling; the per-rule
      // add_context_rule lowering for docs is gone).
      // The request MUST name the revision it was composed from. Refuse
      // offline (before any parse or network read) a request that omits it,
      // rather than rebinding it to the revision read at signing time — that
      // rebinding would let an older stashed document overwrite intervening
      // rule changes while still passing the stale-revision check.
      if (typeof d.expectedRevision !== "string" || d.expectedRevision.length === 0) {
        throw new Error(
          "apply-policy-doc request is missing expected_revision; rebuild it from the current configuration",
        );
      }
      const doc = parsePolicyDocJson(d.docJson);
      // A request never reconfigures recovery: that is the recovery page's,
      // with whatever approval the account's profile needs.
      // Nor does it give a post-quantum account an admin rule its
      // post-quantum key does not co-sign.
      const applied = await fetchAppliedDocument(account);
      const current = applied.json === undefined ? null : parsePolicyDocJson(applied.json);
      const editProblem = recoveryEditProblem(current, doc) ?? hybridEditProblem(current, doc);
      if (editProblem !== undefined) throw new Error(editProblem);
      // The apply lands only at the revision the request was composed from.
      const tx = await buildApplyDocTx(doc, {
        account,
        rpcUrl: RPC_URL,
        networkPassphrase: NETWORK_PASSPHRASE,
        expectedRevision: BigInt(d.expectedRevision),
        // The account's own limits: an over-limit request is refused here,
        // with the reason, before anything is simulated.
        limits: await fetchDocLimits(account),
      });
      return tx.operations[0]!;
    }

    case "remove-context-rule": {
      // DOC-ONLY: the account no longer exports remove_context_rule
      // — apply_doc is the sole policy write path. Revoking a rule means
      // composing the account's current policy document WITHOUT it and
      // applying that (readPolicy → edit doc → buildApplyDocTx), a flow this
      // UI has not been rebuilt on yet.
      throw new Error(
        `doc-only: rule ${d.ruleId} cannot be removed per-rule; apply an updated policy document instead (buildApplyDocTx)`,
      );
    }
  }
}
