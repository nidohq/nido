# Status Message dApp — a stellar-scaffold template with Nido

A minimal [stellar-scaffold](https://github.com/theahaco/scaffold-stellar) dApp
(React + Vite) that demonstrates a third‑party app working with a **Nido passkey
smart account** through [`@nidohq/wallet-sdk`](../../packages/wallet-sdk/README.md),
next to the standard wallets (Freighter, xBull, Albedo, LOBSTR, Rabet, Hana) in
the [`@creit.tech/stellar-wallets-kit`](https://github.com/Creit-Tech/Stellar-Wallets-Kit)
selector.

The app reads and writes an on‑chain **status message** through an automatically
generated TypeScript contract client. Writing requires the author's
authorization: a classic wallet signs and the app submits, as usual; a Nido
account gets the `update_message` operation from the app, the user approves it
with their passkey in Nido's window, and Nido submits it.

## What's inside

| Path | Purpose |
| --- | --- |
| `contracts/status-message/` | The Soroban contract (one `String` per account). A self-contained copy of `contracts/status-message` from the Nido repo root, with the historical `udpate_message` typo fixed to `update_message`. |
| `environments.toml` | Tells Scaffold to build + deploy the contract and generate a TS client for `development` (local) and `testing` (testnet). |
| `src/util/wallet.ts` | The `NidoWallet` (connect with `getAddress`, disconnect) and the wallet selector for the standard wallets. |
| `src/lib/statusRequest.ts` | A status update the SEP-43 way: the operation, the `requestId`, and following it with `getOperationsStatus` (unit-tested in `statusRequest.test.ts`). |
| `src/components/StatusMessage.tsx` | The read/write UI, built on the generated client. |

## Prerequisites

- Node 20+, Rust (the pinned toolchain in `rust-toolchain.toml`), and the
  [`stellar`](https://developers.stellar.org/docs/tools/cli/install-cli) +
  `stellar-scaffold` CLIs.
- Install dependencies **from the repo root** (this example is a member of the
  repo's npm workspace, so it consumes the local `@nidohq/*` packages):

  ```bash
  cd <repo-root> && npm install
  ```

## Run it

```bash
cd examples/status-message-dapp
cp .env.example .env   # first run only
npm start
```

`npm start` runs `stellar scaffold watch --build-clients` next to Vite. Scaffold
builds the contract, deploys it to the network selected by `STELLAR_SCAFFOLD_ENV`
(`development` by default), and generates the client into `packages/status_message`
+ `src/contracts/status_message.ts`. Vite serves the app.

> **Committed client for the live demo.** So the GitHub Pages deployment can build with a plain
> `npm ci && vite build` (no Rust, no scaffold, no live RPC), the generated
> client for the deployed testnet contract is checked in: the `staging`
> environment binds `status_message` by id
> (`CBXVJXHPSYORSAHPX4I6NYPQMDJWK2STQCE6JTIM7FNV4OZSIDJFGNDM`) and
> `packages/status_message/` (source) + `src/contracts/status_message.ts` are
> tracked. Local `development`/`testing` runs still regenerate the client via
> `npm start`, overwriting it for the network you're on.
>
> **Staleness:** the committed client is pinned to that testnet id. If the
> contract is redeployed with an ABI change, the live demo silently breaks until
> the client is regenerated. To repoint the demo at a new deployment, update the
> `staging` id in `environments.toml` and re-run
> `STELLAR_SCAFFOLD_ENV=staging stellar scaffold build --build-clients`, then
> commit the refreshed `packages/status_message/` + `src/contracts/status_message.ts`.
> You can spot drift with
> `stellar contract info interface --network testnet --id <id>`.

### Local network (default)

`development` spins up a local Stellar container (`run-locally = true`). You'll
need Docker available.

### Testnet

Point at testnet by setting `STELLAR_SCAFFOLD_ENV=testing` in `.env` and
uncommenting the testnet `PUBLIC_STELLAR_*` block. Scaffold needs a funded
`testnet-user` identity:

```bash
stellar keys generate testnet-user --network testnet --fund
```

## Nido, through the wallet SDK

**Connect Nido** calls the SDK's `getAddress`, which opens Nido's account
picker; **Other wallets** opens the selector. Nido is a **hosted** wallet: the
passkey ceremony runs at the Nido deployment, not in this app. Set which
deployment via `.env`:

```dotenv
PUBLIC_NIDO_BASE="https://nido.fyi"
```

Saving a status from a Nido account (`src/lib/statusRequest.ts`):

1. The app builds one operation, `update_message(message, author)` with no
   authorization entries, and picks a `requestId`, which it stores first.
2. `submitOperations([operation], { address, requestId })` opens Nido's
   signing window at `<account>.<base>`. Nido simulates the call, the user
   approves it with their passkey, and Nido submits it from the account's fee
   account (turned on from the Fees page in Nido). The window stays open to
   follow the transaction.
3. Once Nido has the approval the call answers `{ requestId }`, and the card
   asks `getOperationsStatus(requestId)` every few seconds: **pending** while
   the transaction has not landed and the signed approval could still be
   used, then **succeeded** (with the transaction) or **failed**. A status
   read that fails keeps it pending; it is never reported failed while the
   approval could still land. After a reload, the stored `requestId` picks the
   request up again.

A refusal (the window closed, no fee account, a call Nido does not submit)
comes back from `submitOperations` as a SEP-43 error and shows as failed. See
the wallet SDK's README for the whole protocol and its error codes.

Tipping (the **Tip 1 XLM** button) is a separate flow: a session passkey made
at this app's origin, scoped to the XLM contract with a daily limit, signs the
transfer in the page (`src/lib/nidoSign.ts`).

> Passkeys require a secure context. Serve the Nido deployment over HTTPS (or,
> locally, at `nido.localhost`); an insecure `http://<hostname>` origin disables
> WebAuthn.

## Tests & checks

```bash
npm test        # vitest: the status request logic, delegation, balances, ...
npm run typecheck
npm run build
```

`tests/e2e/ui/example-dapp.spec.ts` (repo root) drives this app end to end in
the browser: it builds the app against a local Nido, connects through Nido's
account picker, saves a status, and follows it to pending, succeeded and
failed over a mocked Soroban RPC. Run it from the repo root after building the
wallet (`PUBLIC_STELLAR_NETWORK=testnet PUBLIC_PERCH_DEPLOYMENT=none npx astro build --root packages/frontend`):

```bash
npx playwright test tests/e2e/ui/example-dapp.spec.ts --project=chromium
```

## Using this outside the repo

This example links the local `@nidohq/*` packages through the repo's npm workspace.
To lift it into its own project, swap the `@nidohq/passkey-sdk` and
`@nidohq/wallet-sdk` dependencies from `"*"` to their published versions, add a `"workspaces": ["packages/*"]` field back to `package.json` (so
the generated contract client resolves), and run `npm install` in the project.
