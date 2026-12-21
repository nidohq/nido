# nido-invite

Invitation-code service for in-person demo events (see `demo-plan.md` at the
repo root for the full flow diagram). Four roles in one process:

- **Builder** — `POST /codes`: generates a fresh code and returns it to the client (the local Demo Server) to
  print on a QR code.
- **Checker** — `POST /codes/:code/check` (body `{ address }`): the dApp calls
  this before proceeding with account creation. Validates the code and
  atomically binds `address` (the setup-key-predicted C-address, known before
  `create_account` runs — see `contracts/factory`) to it in the same call, so
  two concurrent requests can't bind two different addresses to one code.
- **Poller** — background loop, no HTTP surface: watches the chain directly
  for each claimed code's bound address to be both **deployed and funded**
  (`src/chain.ts`'s `accountExists` + `isFunded`), and marks the code `used`
  only once both are true. Deployment alone isn't enough — it goes true the
  moment `create_account` confirms, well before the separate, sometimes-slow
  async funding step finishes, which used to print the confirmation receipt
  before the account was actually ready. This confirms completion
  independently of the browser — a crashed tab or an unreported failure just
  leaves the code `expired`, not falsely `used`. Stays remote deliberately —
  it's the one piece that needs chain access, and the local Demo Server (on a
  laptop, possibly behind NAT) is a worse place for that than this
  already-public, already-deployed service.
- **PendingPrint** — `GET /pending-print/next` + `POST /pending-print/:code/ack`:
  the local Demo Server's receipt-printing poller pulls from this instead of
  the remote service trying to reach back into the local machine (which
  generally can't be reached from the outside at all). `next` is read-only
  and returns the oldest `used`-but-unprinted code (FIFO by `usedAt`); `ack`
  marks it delivered only *after* the local printer confirms the job
  completed. Splitting those into two calls means a local-server crash
  between them just reprints the same receipt next time — a rare duplicate
  is far better than a silently dropped one.

A code moves `issued` → `claimed` → `used`, or → `expired` if the TTL
(`CODE_TTL_MS`, default 1 week) lapses first. `used` codes also carry a
`deliveredAt`, set once PendingPrint's `ack` fires.

## Store

`src/storeFactory.ts` picks the backend from `DATABASE_URL`:

- **Unset (local dev)** — `MemoryStore` (`src/memoryStore.ts`), a plain `Map`.
  Every code is lost when the process restarts; that's fine for iterating
  locally.
- **Set (deployed)** — `PostgresStore` (`src/postgresStore.ts`), plain `pg`
  against one `codes` table, created on boot if missing.

## Auth

Two keys, sent as the `x-api-key` header (`src/auth.ts`):

| Key | Routes | Who holds it |
| --- | --- | --- |
| `API_KEY` (public) | `POST /codes/:code/check`, `GET /codes/:code` | the frontend, inside its JS bundle |
| `ADMIN_API_KEY` (secret) | `POST /codes`, `GET /codes`, `/pending-print/*`, `POST /codes/:code/requeue-print` | whoever issues invitations: `infra/demo-service`'s `INVITE_ADMIN_API_KEY` |

`API_KEY` is a soft gate, not a real access boundary: it has to ship inside
the frontend's JS bundle for the (static, backend-less) dApp to call this
service at all, so anyone can read it out of the page source — the same
caveat `infra/relayer/Caddyfile` documents for its own key. That's acceptable
for its two routes, which each act on one code, and a code is a random UUID.

`ADMIN_API_KEY` must never go in the frontend. With the public key alone,
anyone could otherwise create invitations, or list every unclaimed code and
claim it.

Each key works only on its own routes: the admin key is refused on the
public routes, so it can't stand in for the frontend's key. Only `/health`
is open. There is no "keys off" mode: the service refuses to start if
either key is missing, or if the two are the same.

### Issuing a code by hand

```bash
curl -s -X POST https://nido-invite-mainnet.fly.dev/codes -H "x-api-key: $ADMIN_API_KEY"
# → {"code":"<code>","expiresAt":...}; the invitation link is
#   https://nido.fyi/demo/start?invitationCode=<code>
```

Or `npm run invites` in `infra/demo-service`, which prints the link.

## Funded invitations

`POST /codes/:code/fund` (public key, body `{ "feeAccount": "G…" }`) sends a new account's fee account its starting XLM ([nidohq/nido#453](https://github.com/nidohq/nido/issues/453)). The dApp calls it during onboarding, after `/check` has claimed the code.

- **Who pays:** the account whose secret is in `FUNDER_SECRET` (a Fly secret, never in `[env]`). It uses `createAccount` when the fee account doesn't exist yet, otherwise a payment.
- **How much:** `FUND_AMOUNT_XLM` (default `16`: above what Nido's "Fund your Nido" step asks for, about 12.99 XLM for a passkey-only account and 15.45 XLM for a hybrid one with one-step setup (#491), so an invitation covers either. Keep it above the frontend's minimum).
- **Once per code:** the code must be claimed. The fee account is reserved before anything is sent, so a code funds one fee account even when requests race. A retry for the same fee account returns the earlier hash.
- **Failures:** if the payment definitely wasn't sent, the code is released to try again. If the outcome is unknown (e.g. a timeout while confirming), the code stays reserved and the route answers `funding_unconfirmed` (502). Check it by hand rather than risk paying twice.
- **Off by default:** without `FUNDER_SECRET`, the route answers `funding_disabled` (503).

The secret stays on this service. A funded secret key in the invitation link itself could be swept by anyone who saw the link.

## Known spike limitations

- No rate limiting.
- `PostgresStore` hasn't been exercised against a real database yet — only
  type-checked and covered indirectly by `MemoryStore`'s tests (both
  implement the same `CodeStore` interface). Worth a manual pass against a
  real Postgres before the first real demo event.

## Local dev

```bash
npm install
API_KEY=dev ADMIN_API_KEY=dev-admin npm run dev   # tsx watch src/index.ts
npm test
```

Both keys are required, even locally. Use the same throwaway values in the
callers: the frontend's `PUBLIC_INVITE_SERVICE_API_KEY=dev`, and
`infra/demo-service`'s `INVITE_ADMIN_API_KEY=dev-admin`.

## Deploy

```bash
fly postgres create                  # one-time, if nido-invite's Postgres doesn't exist yet
fly postgres attach <postgres-app>   # injects DATABASE_URL as a secret
fly secrets set API_KEY=$(openssl rand -hex 32)        # public: also goes in the frontend build
fly secrets set ADMIN_API_KEY=$(openssl rand -hex 32)  # secret: keep a copy, Fly secrets are write-only
fly deploy
```
