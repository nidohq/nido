import { StrKey } from "@stellar/stellar-sdk";
import type { CodeStore } from "./codeStore.js";
import { FundingNotSent, type FeeFunder } from "./funder.js";

export type FundResult =
  | { ok: true; hash: string }
  | {
      ok: false;
      reason:
        | "invalid_fee_account"
        | "not_found"
        | "not_claimed"
        | "already_funded"
        | "funding_in_progress"
        | "funding_unconfirmed";
    };

/** A funded invitation (nidohq/nido#453): send `amountXlm` to the fee
 *  account of the account that claimed `code`, at most once per code.
 *
 *  The code must already be claimed (`POST /codes/:code/check`), so funding
 *  follows the same invitation that admitted the account. The fee account is
 *  reserved before anything is sent, so a code funds one fee account even
 *  under concurrent requests. A retry for the same fee account returns the
 *  earlier hash. If the payment definitely wasn't sent, the reservation is
 *  released so the code can try again. If the outcome is unknown, it stays
 *  reserved (`funding_unconfirmed`) for someone to check by hand rather than
 *  risk paying twice. */
export async function fundFeeAccount(
  store: CodeStore,
  funder: FeeFunder,
  code: string,
  feeAccount: string,
  amountXlm: string,
): Promise<FundResult> {
  if (!StrKey.isValidEd25519PublicKey(feeAccount)) return { ok: false, reason: "invalid_fee_account" };

  const record = await store.get(code);
  if (!record) return { ok: false, reason: "not_found" };
  if (record.status !== "claimed" && record.status !== "used") return { ok: false, reason: "not_claimed" };

  if (record.fundedFeeAccount) {
    if (record.fundedFeeAccount !== feeAccount) return { ok: false, reason: "already_funded" };
    if (record.fundTxHash) return { ok: true, hash: record.fundTxHash };
    return { ok: false, reason: "funding_in_progress" };
  }

  if (!(await store.reserveFunding(code, feeAccount, Date.now()))) {
    // Another request reserved it between our read and now.
    return fundFeeAccountRetry(store, code, feeAccount);
  }

  let hash: string;
  try {
    hash = await funder.fund(feeAccount, amountXlm);
  } catch (err) {
    const latest = (await store.get(code))!;
    if (err instanceof FundingNotSent) {
      await store.put({ ...latest, fundedFeeAccount: undefined, fundStartedAt: undefined });
      throw err;
    }
    console.error(`funding for ${code} unconfirmed:`, err);
    return { ok: false, reason: "funding_unconfirmed" };
  }

  const latest = (await store.get(code))!;
  await store.put({ ...latest, fundTxHash: hash, fundedAt: Date.now() });
  return { ok: true, hash };
}

async function fundFeeAccountRetry(store: CodeStore, code: string, feeAccount: string): Promise<FundResult> {
  const record = await store.get(code);
  if (record?.fundedFeeAccount !== feeAccount) return { ok: false, reason: "already_funded" };
  if (record.fundTxHash) return { ok: true, hash: record.fundTxHash };
  return { ok: false, reason: "funding_in_progress" };
}
