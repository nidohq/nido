import express, { type Express, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import type { CodeStore } from "./codeStore.js";
import { issueCode } from "./builder.js";
import { checkAndClaim } from "./checker.js";
import { requireAdminKey, requireApiKey } from "./auth.js";
import { requestLogger } from "./requestLogger.js";
import { fundFeeAccount } from "./fundInvite.js";
import type { FeeFunder } from "./funder.js";

/** Funded invitations (nidohq/nido#453): who pays, and how much per code. */
export interface Funding {
  funder: FeeFunder;
  amountXlm: string;
}

// Express 4 doesn't catch a rejected promise from an async handler itself —
// without this, a DB error partway through a request just hangs it forever
// instead of answering with a 500.
function asyncHandler(handler: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next);
  };
}

/** The HTTP surface, separate from main() so tests can exercise each route's
 *  key without a database or the chain poller. */
export function createApp(store: CodeStore, codeTtlMs: number, funding?: Funding): Express {
  const app = express();
  app.use(requestLogger);
  app.use(express.json());

  // The dApp (a static site on its own origin, e.g. nido.fyi or nido.localhost:4321
  // in dev) calls the Checker directly from the browser. Wildcard is fine
  // here, same as infra/relayer/Caddyfile's own CORS block: there's no
  // cookie/session auth to leak cross-origin. The public x-api-key is a soft
  // gate that already ships inside that public bundle; the admin key never
  // does (see auth.ts).
  app.use((req, res, next) => {
    res.header("Access-Control-Allow-Origin", "*");
    res.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.header("Access-Control-Allow-Headers", "Content-Type, x-api-key");
    if (req.method === "OPTIONS") {
      res.sendStatus(204);
      return;
    }
    next();
  });

  app.get("/health", (_req, res) => res.json({ ok: true }));

  // Each route names its own key (auth.ts): the public key for the two
  // routes the frontend calls, the admin key for everything else.

  // Builder: called by the local Demo Server to mint a code for a visitor.
  app.post(
    "/codes",
    requireAdminKey,
    asyncHandler(async (_req, res) => {
      res.status(201).json(await issueCode(store, codeTtlMs));
    }),
  );

  // Checker: called by the dApp before it proceeds with account creation.
  app.post(
    "/codes/:code/check",
    requireApiKey,
    asyncHandler(async (req, res) => {
      const address = req.body?.address;
      if (typeof address !== "string" || !address) {
        res.status(400).json({ ok: false, reason: "missing_address" });
        return;
      }

      const result = await checkAndClaim(store, req.params.code, address);
      res.status(result.ok ? 200 : 409).json(result);
    }),
  );

  // Funded invitation (nidohq/nido#453): called by the dApp during
  // onboarding, after /check, with the new account's fee account (G…). Sends
  // that fee account its starting XLM, once per code. Public key like /check:
  // the claimed code is what limits it.
  app.post(
    "/codes/:code/fund",
    requireApiKey,
    asyncHandler(async (req, res) => {
      if (!funding) {
        res.status(503).json({ ok: false, reason: "funding_disabled" });
        return;
      }
      const feeAccount = req.body?.feeAccount;
      if (typeof feeAccount !== "string" || !feeAccount) {
        res.status(400).json({ ok: false, reason: "missing_fee_account" });
        return;
      }
      const result = await fundFeeAccount(store, funding.funder, req.params.code, feeAccount, funding.amountXlm);
      if (result.ok) {
        res.json(result);
        return;
      }
      const status =
        result.reason === "invalid_fee_account"
          ? 400
          : result.reason === "not_found"
            ? 404
            : result.reason === "funding_unconfirmed"
              ? 502
              : 409;
      res.status(status).json(result);
    }),
  );

  // Status lookup: used by the local InvitationHandler/Poller debugging, and
  // by the dApp if it wants to confirm its own code reached "used".
  app.get(
    "/codes/:code",
    requireApiKey,
    asyncHandler(async (req, res) => {
      const record = await store.get(req.params.code);
      if (!record) {
        res.status(404).json({ ok: false, reason: "not_found" });
        return;
      }
      res.json(record);
    }),
  );

  // Every code ever issued, including unclaimed ones: admin only, or anyone
  // holding the public key could claim them.
  app.get(
    "/codes",
    requireAdminKey,
    asyncHandler(async (_req, res) => {
      res.json(await store.all());
    }),
  );

  // Called by the local Demo Server's receipt poller. Read-only: returns the
  // oldest confirmed-but-unprinted code without marking anything, so a crash
  // between this call and the printer actually finishing just means the same
  // code comes back next time — missing a receipt is worse than a rare
  // duplicate, so this deliberately favors at-least-once over exactly-once.
  app.get(
    "/pending-print/next",
    requireAdminKey,
    asyncHandler(async (_req, res) => {
      const record = await store.nextPendingPrint();
      if (!record) {
        res.status(204).end();
        return;
      }
      res.json(record);
    }),
  );

  // Called only after the printer confirms the job actually completed.
  app.post(
    "/pending-print/:code/ack",
    requireAdminKey,
    asyncHandler(async (req, res) => {
      const record = await store.get(req.params.code);
      if (!record) {
        res.status(404).json({ ok: false, reason: "not_found" });
        return;
      }
      if (record.status !== "used") {
        res.status(409).json({ ok: false, reason: "not_pending_print" });
        return;
      }
      await store.put({ ...record, deliveredAt: Date.now() });
      res.json({ ok: true });
    }),
  );

  // Admin backdoor: put an already-delivered code BACK into the print
  // queue by clearing deliveredAt, so the next /pending-print/next poll
  // picks it up and reprints through the normal flow (the receipt's
  // content is derived fresh from the record's address every time, so
  // nothing else needs to change). For when a receipt began printing and
  // then failed physically (e.g. ran out of paper) but the driver still
  // reported success — `lp` exits 0 once CUPS accepts the job, not once
  // paper actually comes out, so ack already fired before the failure
  // was visible. Refuses anything that was never `used` in the first
  // place (a code stuck at `claimed`/`issued` was never printed to begin
  // with — this isn't the tool to force that).
  app.post(
    "/codes/:code/requeue-print",
    requireAdminKey,
    asyncHandler(async (req, res) => {
      const record = await store.get(req.params.code);
      if (!record) {
        res.status(404).json({ ok: false, reason: "not_found" });
        return;
      }
      if (record.status !== "used") {
        res.status(409).json({ ok: false, reason: "not_used" });
        return;
      }
      await store.put({ ...record, deliveredAt: undefined });
      res.json({ ok: true });
    }),
  );

  return app;
}
