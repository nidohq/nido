# Nido

**Passkey-native smart accounts for Stellar.**

Nido is an open-source account abstraction stack for Stellar: a browser wallet,
Soroban smart contracts, and developer tooling that help users move from
classic Stellar G-addresses to passkey-secured smart accounts (C-addresses).

The goal is simple: make a Stellar smart account feel like a modern app login.
Users create or recover an account with a passkey, dApps can request signatures
through standard wallet flows, and every passkey authorization is verified
on-chain.

> The hosted wallet currently targets Stellar testnet. Do not use it for real
> funds.

## Highlights

- **Passkey-secured C-addresses:** WebAuthn/P-256 signatures are verified by
  Soroban contracts, not by a custodial backend.
- **Smart-account onboarding:** The factory contract deploys a Perch smart
  account at an address fixed by a random setup key, with the user's passkey
  as its admin.
- **Nido wallet app:** An Astro frontend for account creation, account
  management, sending, transaction signing, recovery, and scoped delegation.
- **Developer SDK:** TypeScript helpers for WebAuthn parsing, smart-account
  authorization hashes, signature injection, deployment, recovery, and session
  key workflows.
- **Wallet selector integration:** A Stellar Wallets Kit module lets dApps add
  Nido next to Freighter, xBull, Albedo, and other Stellar wallets.
- **Policy-ready accounts:** Recovery, session keys, spending limits, name
  registry support, and example dApp integrations are included in the repo.

## Live Links

| Link | Purpose |
| --- | --- |
| [nido.fyi](https://nido.fyi) | Hosted testnet wallet |
| [Architecture](./ARCHITECTURE.md) | Detailed system design, data flows, and security model |
| [Deployments](./DEPLOYED.md) | Current testnet contract addresses |
| [Audit scope](./docs/AUDIT_SCOPE.md) | Start of the audit package: scope, threat model, invariants, runbooks |

## How It Works

1. **Create an account:** The wallet makes a random setup key that fixes the
   account's C-address.
2. **Create a passkey:** The browser runs a WebAuthn ceremony on the account's
   own subdomain and extracts the user's P-256 public key.
3. **Deploy:** The factory deploys a [Perch](https://github.com/stellar-registry/perch)
   smart account whose admin is the passkey, and the testnet funding moves in.
4. **Set up recovery:** Friends, a recovery kit (a zero-knowledge proof), or
   both, declared in the account's policy document and installed with one
   `apply_doc`.
5. **Sign with intent:** dApps request signatures through Nido, the Stellar
   Wallets Kit module, or direct handoff URLs.
6. **Verify on-chain:** The account checks the passkey through the WebAuthn
   verifier contract during `__check_auth`, then applies its rules and
   policies before the transaction executes.

This keeps private key material out of the app, binds passkeys to account
subdomains, and gives each account an extensible policy layer for recovery and
limited-scope signing.

## What's Included

| Area | Path | Description |
| --- | --- | --- |
| Wallet frontend | `packages/frontend/` | Astro app for Nido account creation, signing, sending, security, and activity views |
| Passkey SDK | `packages/passkey-sdk/` | WebAuthn, Soroban auth, deployment, storage, policy, recovery, and session-key helpers |
| Wallets Kit module | `packages/stellar-wallets-kit-module/` | `@creit.tech/stellar-wallets-kit` module for dApp wallet selectors |
| Wallet SDK | `packages/wallet-sdk/` | SEP-43 for Nido accounts on a dApp's page, answered by the signing window ([README](./packages/wallet-sdk/README.md)) |
| Contract bindings | `packages/contract-bindings/` | Generated TypeScript clients for the Soroban contracts |
| Smart contracts | `contracts/` | Factory, name registry, status message, and pre-Perch policy contracts |
| Perch | `vendor/perch/` | Submodule: the account, WebAuthn verifier, recovery controller, ZK pool and adapter, doc compiler, and the testnet deployment manifest Nido builds on |
| Account registry | `crates/registry/`, `packages/registry/` | Rust core of the wallet's account list (record format, state machine, merge rule, no I/O), built as a WebAssembly component with JavaScript bindings. Only the wallet's apex pages load it (`packages/frontend/src/lib/registry/`) |
| Integration tests | `crates/integration-tests/` | Cross-contract Rust tests with synthetic WebAuthn assertions |
| End-to-end tests | `tests/` | Browser, support, and testnet test harnesses |
| Example dApp | `examples/status-message-dapp/` | React/Vite dApp on the wallet SDK, with the wallet selector for classic wallets |

## Smart Contracts

| Contract | Purpose |
| --- | --- |
| Factory | Deploys Perch accounts with a passkey admin at deterministic C-addresses |
| Name Registry | Human-readable account name registry |
| Multisig, Spending Limit, Pre-auth Sweep policies | Pre-Perch OZ policies; a Perch document can't attach them |
| Status Message | Small demo contract used by the example dApp |
| Perch account (`vendor/perch`) | The user's account: one policy document, `apply_doc`, seven-day upgrades |
| Perch WebAuthn verifier (`vendor/perch`) | P-256/WebAuthn verifier every passkey names; no admin |
| Perch recovery, ZK pool, ZK adapter (`vendor/perch`) | Guardian, ZK, or combined recovery under the `Loss` or `Protected` profile |

Accounts build on
[OpenZeppelin Stellar Contracts](https://docs.openzeppelin.com/stellar-contracts/accounts/smart-account)
through Perch, and Soroban's native authorization model.

## Quick Start

### Prerequisites

- Node.js 20+
- Rust and Cargo
- [`just`](https://github.com/casey/just)
- [Stellar CLI](https://developers.stellar.org/docs/tools/developer-tools/cli/install-cli)
  with `curl` and `jq` (for `just perch-infra`; it falls back to another
  testnet RPC while the manifest's is down, see
  [docs/RUNBOOKS.md](./docs/RUNBOOKS.md) "RPC endpoints")
- `stellar-scaffold` for scaffold-based contract workflows

Fetch the Perch submodule and its build inputs, then install dependencies from
the repo root:

```bash
git submodule update --init
just perch-infra
npm install
```

[docs/RUNBOOKS.md](./docs/RUNBOOKS.md) §1 has the full build and test
sequence, including regenerating the real proof fixtures.

### Common Commands

```bash
just dev              # Build the SDK, then run the Nido frontend locally
just build-astro      # Build the Astro frontend
just build-ts         # Build the passkey SDK
just build-contracts  # Build and optimize Soroban contracts
just test             # Run Rust workspace tests
just check            # cargo fmt --check + clippy
just fmt              # Format Rust code
```

Package-level checks are also available through npm workspaces:

```bash
npm run build -w packages/passkey-sdk
npm test -w packages/passkey-sdk
npm run build -w packages/stellar-wallets-kit-module
npm test -w packages/stellar-wallets-kit-module
npm run test -w packages/frontend
```

### Local development

`just dev` serves Nido at **http://nido.localhost:4321**. An account lives one
label below it, at `http://<c-address>.nido.localhost:4321`, as `nido.fyi` and
`<c-address>.nido.fyi` do in production. The dev server redirects
`localhost:4321`, `127.0.0.1:4321` and `<c-address>.localhost:4321` to the same
path on `nido.localhost`. It redirects nothing else: a name-style address on
the old layout, such as `alice--24.localhost:4321`, is not moved, and
`dapp.localhost:4321` stays a different site from the wallet.

`astro preview` doesn't redirect at all. A local build opened on plain
`localhost:<port>` shows the mainnet invite gate instead of account creation,
and an account address, `<c-address>.localhost:<port>`, is read as a main site
with no account. If you see either, open `nido.localhost:<port>` instead.

Plain `localhost` doesn't work as the apex. It has no registrable domain, so
each `<c-address>.localhost` is a site of its own. Chrome and Firefox partition
the storage bridge's iframe by site, so an account set up on its own address
never reaches the main site's list, which keeps showing "Finishing setup…".
`nido.localhost` and its subdomains are one site. Chrome and Firefox resolve
every `*.localhost` name to loopback without DNS and treat it as a secure
context, so passkeys work over plain http.

Nothing carries over from plain `localhost`. Browser storage is per origin, so
accounts and setup keys made on `localhost` or `<c-address>.localhost` stay
there. A passkey belongs to the hostname it was created on (its relying party
is the account's own hostname, now `<c-address>.nido.localhost`), so dev
passkeys made on `<c-address>.localhost` can't sign on the new address. Create
new testnet accounts.

Safari resolves host names through the operating system. On macOS 26.5 the
system resolver answers every `*.localhost` name with loopback, and Safari
needs no setup. Where `dscacheutil -q host -a name nido.localhost` returns
nothing, list the hosts you open in `/etc/hosts`, which has no wildcards:

```text
127.0.0.1  nido.localhost <c-address>.nido.localhost
::1        nido.localhost <c-address>.nido.localhost
```

## Run the Example dApp

The status-message example demonstrates a third-party dApp working with a Nido
account through `@nidohq/wallet-sdk`: it connects with `getAddress`, saves a
status with `submitOperations` and follows it with `getOperationsStatus`.
Classic wallets connect through the Stellar Wallets Kit picker.

```bash
cd examples/status-message-dapp
cp .env.example .env
npm start
```

See [examples/status-message-dapp/README.md](./examples/status-message-dapp/README.md)
for local network, testnet, and GitHub Pages deployment details.

## Security Model

- **No custody:** The wallet does not hold a server-side signing key.
- **On-chain passkey verification:** WebAuthn assertions are checked by the
  verifier contract during Soroban authorization.
- **Per-account credential isolation (browser):** Account subdomains scope
  WebAuthn RP IDs, so a browser offers an account's passkey only on that
  account's origin. This is a WebAuthn-client property, not an on-chain one:
  the verifier does not enforce account-specific RP IDs or origins. Soroban
  authorization binds an assertion to the exact challenge and key, so a
  credential enrolled on more than one account can authorize each.
- **Ephemeral testnet funding:** On testnet, a throwaway G-address funded by
  Friendbot moves its balance into the new account, then is discarded.
- **Policy enforcement:** The account compiles its policy document into
  context rules on chain; rules, caps, and recovery are enforced by the
  account and Perch's policies.
- **Recovery without a custodian:** Friends approve from their own accounts
  and a recovery kit proves knowledge of a secret; a recovery waits out a
  delay before it completes. Under the `Loss` profile the owner can cancel it
  in that window; under `Protected`, cancelling takes the enrolled guardians
  or kit.

Known limits, each described in the [threat model](./docs/THREAT_MODEL.md)
or the [deferral register](./docs/DEFERRED.md): until an account exists,
whoever holds its setup key, including the relayer that submits the setup,
can claim the address first; `Protected` without an enrolled baseline gives
weaker protection against a stolen passkey; a `Protected` freeze blocks new
authorizations by the account, not token allowances it granted earlier;
replacing a capped rule resets its spending window; and the wallet does not
restore archived recovery state on its own.

For deeper implementation details, read [ARCHITECTURE.md](./ARCHITECTURE.md).

## Documentation

- [Architecture](./ARCHITECTURE.md)
- [Current deployments](./DEPLOYED.md)
- Audit package, starting from [the audit scope](./docs/AUDIT_SCOPE.md) and
  its reading order: [threat model](./docs/THREAT_MODEL.md),
  [security invariants](./docs/SECURITY_INVARIANTS.md),
  [deferred work](./docs/DEFERRED.md), [supply chain](./docs/SUPPLY_CHAIN.md),
  [runbooks](./docs/RUNBOOKS.md), [mainnet readiness](./docs/MAINNET_READINESS.md)
- [Perch recovery specification](https://github.com/stellar-registry/perch/blob/7c635e8f9c29a63550817136023e20fb62de651f/docs/recovery/spec.md)
  (`vendor/perch/docs/recovery/spec.md`)
- [Status Message dApp guide](./examples/status-message-dapp/README.md)
- [Wallets Kit module guide](./packages/stellar-wallets-kit-module/README.md)

Project history, not a description of the current system: the
[SCF funding application](./docs/APPLICATION.md) and the
[SCF request it answered](./docs/REQUIREMENTS.md). The application describes
Nido-owned account and verifier contracts that are not part of the current
design; [ARCHITECTURE.md](./ARCHITECTURE.md) describes the system as it is.

## License

Apache-2.0
