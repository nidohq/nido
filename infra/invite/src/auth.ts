import { timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

/** Two keys, because they protect very different things.
 *
 *  - `API_KEY` (public): the Nido frontend's key, for `POST /codes/:code/check`
 *    and `GET /codes/:code`. It cannot actually stop a determined caller: it
 *    has to ship inside the frontend's JS bundle (a static site, no backend of
 *    its own), so anyone can read it out of the page source, the same way
 *    `infra/relayer/Caddyfile`'s own API key is public. It only raises the bar
 *    past casual/automated scanning. That's acceptable for these two routes:
 *    each acts on one code, and a code is a random UUID nobody can guess.
 *  - `ADMIN_API_KEY` (secret): for creating codes, listing them, and the demo
 *    printer routes. It must never be put in the frontend. Only the people
 *    issuing invitations (`infra/demo-service`'s `INVITE_ADMIN_API_KEY`) hold
 *    it. Anyone with the public key could otherwise mint invitations, or list
 *    every unclaimed code and claim it.
 *
 *  Each key works only on its own routes: the admin key is refused on the
 *  public routes, so it can never stand in for the frontend's key. Both keys
 *  are required and must differ, or the service won't start (`checkKeyConfig`);
 *  a route whose key is somehow unset still refuses every request. There is no
 *  "keys off" mode: local dev sets throwaway values (README "Local dev").
 *  Only `/health` is open. */

function matches(given: string | undefined, expected: string | undefined): boolean {
  if (!given || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function unauthorized(res: Response): void {
  res.status(401).json({ ok: false, reason: "unauthorized" });
}

/** Public routes: only `API_KEY`, never the admin key. */
export function requireApiKey(req: Request, res: Response, next: NextFunction): void {
  if (matches(req.header("x-api-key"), process.env.API_KEY)) {
    next();
    return;
  }
  unauthorized(res);
}

/** Admin routes: only `ADMIN_API_KEY`, never the public key. */
export function requireAdminKey(req: Request, res: Response, next: NextFunction): void {
  if (matches(req.header("x-api-key"), process.env.ADMIN_API_KEY)) {
    next();
    return;
  }
  unauthorized(res);
}

/** Startup check: every problem that should stop the service from starting.
 *  Empty means the keys are usable. */
export function checkKeyConfig(env: NodeJS.ProcessEnv = process.env): string[] {
  const publicKey = env.API_KEY;
  const adminKey = env.ADMIN_API_KEY;
  const errors: string[] = [];
  if (!publicKey) errors.push("API_KEY is not set (the frontend's key for checking codes)");
  if (!adminKey) errors.push("ADMIN_API_KEY is not set (the secret key for creating and listing codes)");
  if (publicKey && adminKey && publicKey === adminKey) {
    errors.push("ADMIN_API_KEY must differ from API_KEY: API_KEY ships in the public frontend bundle");
  }
  return errors;
}
