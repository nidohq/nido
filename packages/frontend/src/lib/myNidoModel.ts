export type MyNidoRow = {
  contractId: string;
  name: string | null;
  /** `known`: an account that exists, which this device has not shown it can
   *  sign for (added through "Already have a Nido?"). It opens like any other
   *  but is never offered to a dApp. */
  status: "active" | "known" | "pending";
  /** present only for pending rows → resume at /new-account/#salt=<resumeKey> */
  resumeKey?: string;
};

export type MyNidoModel = {
  state: "empty" | "single" | "multi";
  rows: MyNidoRow[];
};

export type PendingAccount = { contractId: string; secretKey?: string; setupKey?: string };

/**
 * Derive the My Nido menu model from localStorage-backed account state.
 * Pure: no DOM, no network. `state` is `"empty"` when there are no active
 * accounts (pending rows may still appear); `"single"` when there is exactly
 * one active account and no pending rows; `"multi"` when there are two or more
 * active accounts, or one active plus pending. Known accounts (`known`, apex
 * only) follow the active ones and count as accounts; pending accounts are
 * appended as rows after those.
 */
export function buildMyNidoModel(
  accounts: string[],
  pending: PendingAccount[],
  nameOf: (id: string) => string | null,
  known: string[] = [],
): MyNidoModel {
  const activeRows: MyNidoRow[] = accounts.map((contractId) => ({
    contractId,
    name: nameOf(contractId),
    status: "active",
  }));

  const activeSet = new Set(accounts);
  const knownRows: MyNidoRow[] = known
    .filter((contractId) => !activeSet.has(contractId))
    .map((contractId) => ({ contractId, name: nameOf(contractId), status: "known" }));
  for (const row of knownRows) activeSet.add(row.contractId);
  const pendingRows: MyNidoRow[] = pending
    .filter((p) => !activeSet.has(p.contractId))
    .map((p) => ({
      contractId: p.contractId,
      name: nameOf(p.contractId),
      status: "pending",
      resumeKey: p.setupKey ?? p.secretKey,
    }));

  const activeCount = accounts.length + knownRows.length;
  const hasPending = pendingRows.length > 0;
  const state: MyNidoModel["state"] =
    activeCount === 0
      ? "empty"
      : activeCount === 1 && !hasPending
        ? "single"
        : "multi";

  return { state, rows: [...activeRows, ...knownRows, ...pendingRows] };
}
