# PENDING-PERCH-PIN: the any-contract admin rule

This branch moves Nido onto Perch's any-contract admin rule
(stellar-registry/perch#235, account interface 5). The Perch pin it needs
does not exist yet, so the pin is left pending:

| Pin | Value on this branch | Moves to |
| --- | --- | --- |
| `vendor/perch` and the Perch git revs in `Cargo.toml` | unchanged (`aeb9cdb`) | the `deploy(testnet)` merge that ships interface 5 |
| `@stellar-registry/perch` in `packages/passkey-sdk/package.json` | `0.5.0` | the perch-js release that adds `RuleBuilder.anyContract()` and decodes a `Default` context rule as `contract: null` |

Until both move:

- The TypeScript code here calls perch-js APIs that npm's `0.5.0` lacks
  (`anyContract()`, the `any-contract` rule scope, `Default` decoding), so the
  SDK and frontend type checks and suites fail against the published package.
  They pass against perch-js built from stellar-registry/perch#235.
- The Rust tests in `crates/integration-tests/tests/it/any_contract_admin.rs`
  are `#[ignore]`d with a `PENDING-PERCH-PIN` reason: against the current pin
  the account's constructor still installs a self-admin rule 0.

## Steps

1. stellar-registry/perch#235 merges, then its release PR, then the
   `deploy(testnet)` PR that publishes the interface-5 account.
2. `scripts/repin-perch.sh <deploy(testnet) merge sha> --network testnet`,
   and review what it regenerates (bindings, SDK pins, the factory's account
   pin, the validate-differential corpus and the new-account reads).
3. Bump `@stellar-registry/perch` in `packages/passkey-sdk/package.json` to
   the released version and refresh `package-lock.json` with `npm install`.
4. Remove the `#[ignore]` attributes in `any_contract_admin.rs` and run
   `cargo test -p nido-integration-tests --test it`.
5. Delete this file.
