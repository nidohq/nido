/**
 * Calls `infra/invite`'s funded invitation (`POST /codes/:code/fund`,
 * nidohq/nido#453): once `/demo/start` has claimed the code (`/check`), the
 * service sends the new account's fee account (F) its starting XLM, so
 * "Fund your Nido" can go on without a deposit. Best effort: when it fails,
 * the person funds F themselves as usual.
 */
export type FundInvitationResult =
  | { ok: true; hash: string }
  | {
      ok: false;
      /** The service's reason (`already_funded`, `funding_disabled`,
       *  `funding_unconfirmed`, ...), or `service_error` when it gave none. */
      reason: string;
    };

/** The session-storage key the invitation code is kept under for `account`
 *  between the account's own pages (`/new-account` on its subdomain). */
export function invitationStorageKey(account: string): string {
  return `nido:invitation:${account}`;
}

export async function fundFromInvitation(
  serviceUrl: string,
  apiKey: string,
  code: string,
  feeAccount: string,
): Promise<FundInvitationResult> {
  if (!serviceUrl) return { ok: false, reason: "service_error" };
  let resp: Response;
  try {
    resp = await fetch(`${serviceUrl}/codes/${encodeURIComponent(code)}/fund`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(apiKey ? { "x-api-key": apiKey } : {}),
      },
      body: JSON.stringify({ feeAccount }),
    });
  } catch {
    return { ok: false, reason: "service_error" };
  }
  const body = await resp.json().catch(() => null);
  if (resp.ok && typeof body?.hash === "string") return { ok: true, hash: body.hash };
  return { ok: false, reason: typeof body?.reason === "string" ? body.reason : "service_error" };
}

/** What to tell the person when the invitation didn't fund F. */
export function invitationFundProblem(reason: string): string {
  switch (reason) {
    case "funding_unconfirmed":
    case "funding_in_progress":
      return "Your invitation's XLM may still be on its way. If it doesn't arrive, send XLM to the address below.";
    case "already_funded":
      return "This invitation has already funded another Nido. Send XLM to the address below to continue.";
    default:
      return "Your invitation couldn't fund this Nido. Send XLM to the address below to continue.";
  }
}
