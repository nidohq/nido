# Runbooks

Build, deploy, operate, and respond. Commands run from the repo root.

## 1. Build and test from source

```bash
git clone --recurse-submodules https://github.com/nidohq/nido.git && cd nido
# or, in an existing clone:
git submodule update --init

just perch-infra       # Perch's deployed wasm and pin cache, by the hashes in
                       # vendor/perch/deployments/testnet.json (Stellar CLI,
                       # curl, jq; endpoint choice: "RPC endpoints" below)
just build-contracts   # Nido's contracts; the factory compiles in the pin
                       # just perch-infra wrote (contracts/factory/wasm/)
just test              # cargo test --workspace: integration tests replay the
                       # committed proofs
just check-vendor-drift  # vendor/perch at its pin, consumed wasm = the manifest's
npm install            # workspaces; postinstall builds the packages
```

Regenerate the real proofs after anything that changes a statement (a test's
setup, the controller, the circuit). The toolchain is checksum-pinned and
installed under the submodule:

```bash
just gen-zk-fixtures
# Zero-knowledge proving is randomized: proof bytes change, the metadata must not.
git diff --exit-code -- 'crates/integration-tests/fixtures/zk/*/fixture.json'
```

To keep the toolchain outside the submodule, set
`PERCH_ZK_TOOLCHAIN_DIR=<dir>` first.

Front end:

```bash
just test-e2e                                              # UI tier, no chain
PUBLIC_STELLAR_NETWORK=testnet \
PUBLIC_RELAYER_URL=https://nido.fly.dev \
PUBLIC_RELAYER_SIM_SOURCE=GCYVFKNTVZA5AY3KJWPW4NU4247UDDFFOCT4C3WCOKUDQQABIZRZ46I3 \
  npx astro build --root ./packages/frontend
npx playwright test --project=testnet-chromium perch-recovery account-policy-doc-apply
```

The UI tier builds with `PUBLIC_PERCH_DEPLOYMENT=none`, so the recovery pages
say recovery is not deployed and nothing reaches a chain. The testnet specs
run against `perch.TESTNET` (Perch's deployment and Nido's factory) with real
passkey signatures (the test authenticator), real in-page proofs, and the
contracts' own authorization.

On builds without the fee account, onboarding is sponsored by the hosted
relayer. (On testnet builds with `PUBLIC_FEE_ACCOUNT=true`, the account's fee
account pays for creation and for the account's own actions, the dApp
transactions it signs on `/sign/` included, and the relayer is not used for
them.) When the relayer is unavailable, build
without it and let the specs create accounts from Node
(`tests/support/directDeploy.ts`: a Friendbot-funded payer calls the
testnet factory's `create_account` (no manager, so only a fresh setup key
signs), and the passkey is seeded into the
account's origin); every recovery step still runs through the wallet:

```bash
PUBLIC_STELLAR_NETWORK=testnet npx astro build --root ./packages/frontend
NIDO_E2E_DIRECT_DEPLOY=1 npx playwright test --project=testnet-chromium perch-recovery account-policy-doc-apply
```

### RPC endpoints

`just perch-infra`, `just check-factory`, `scripts/deploy-factory.sh`, and
`scripts/publish-factory.sh` read the chain through the
endpoint `scripts/stellar-rpc.sh` chooses. It is the one place the fallback
list lives, and it has the same variables as Perch's helper of the same name
(and defers to it once vendor/perch carries it):

| Variable | Meaning |
| --- | --- |
| `RPC_URL`, else `STELLAR_RPC_URL` | Override. Used as given: never probed, never fallen back from. |
| `PERCH_RPC_FALLBACKS` | Ordered, space-separated fallbacks. Unset: testnet uses Gateway.fm (`https://soroban-rpc.testnet.stellar.gateway.fm`); mainnet and every other network have none. Empty: none. |
| `PERCH_RPC_MAX_LAG` | Ledgers a fallback may trail the newest other source (default 10). |
| `PERCH_HORIZON_URL` | Freshness reference (default horizon-testnet / horizon; empty disables). |
| `PERCH_RPC_PROBE_ATTEMPTS`, `PERCH_RPC_CALL_ATTEMPTS`, `PERCH_RPC_TIMEOUT` | Probe tries (3), per-call tries before moving (3), curl timeout in seconds (10). |

Without an override, the manifest's `rpc_url` is used while it answers
`getNetwork` with the manifest's passphrase and `getLatestLedger`. Only while
it is down (no response, HTTP 5xx) is a fallback considered, and only one on
the manifest's network whose ledger is within `PERCH_RPC_MAX_LAG` of another
source (another candidate or Horizon). A stale fallback, a wrong-network one,
or one nothing can vouch for is refused. A primary that answers wrongly is
reported, not routed around. Hash, content-address, and contract errors never
cause a fallback. Each choice and call logs its endpoint on stderr (`rpc: ...`).

`just perch-infra` and `just check-factory` move to the next fallback mid-run
when a read fails at the endpoint after its own retries. `deploy-factory.sh` and
`publish-factory.sh` choose once, before they submit anything, and never move
mid-run. CI's Contracts job passes the repository variable `RPC_URL` to
`just perch-infra` and `just check-factory`, so an outage that also takes the
default fallback down can be routed around without a code change.

## 2. Deploying

Contract deploys are manual and follow audit sign-off; CI deploys only the
front end and workers, and publishes the factory's wasm to the testnet
registry (§2.5), which deploys nothing. Record the commit, the `stellar-cli`
version, and every wasm hash in [DEPLOYED.md](../DEPLOYED.md).

### 2.1 Perch's stack

Perch deploys its compiler, interpreter, spending limit, WebAuthn verifier,
controller, pool, and adapter, installs the account wasm, and writes the
manifest (`deployments/<network>.json` in Perch). Nido doesn't deploy them.
Before using a manifest:

1. Run Perch's
   [`scripts/verify-deployment.sh`](https://github.com/stellar-registry/perch/blob/7c635e8f9c29a63550817136023e20fb62de651f/scripts/verify-deployment.sh)
   (`vendor/perch/scripts/verify-deployment.sh`) against it: by hash and
   address only, it checks each contract at its content address, its code
   hash, the registry's records, the account installed, and what consumers
   resolve.
2. Run `just perch-infra` (refuses any byte that doesn't match) and the
   integration tests against the fetched stack.
3. Update `perch.TESTNET` (or the network's equivalent) and DEPLOYED.md;
   `deployment.test.ts` fails until `TESTNET` matches the manifest.

### 2.2 Nido's factory

`VERSION=<nido-factory version> ADMIN=<admin account> MANAGER=<manager account> scripts/deploy-factory.sh <identity> [network]`
(or `just deploy-factory`) deploys a published `nido-factory` release from
the network's `nido` registry as the named contract `nido/factory`, and does
steps 1–7 and checks each (the commands for
the 0.2.1 factory are under "Deploying the 0.2.1 factory" below):

1. Check that the staged account wasm (from `just perch-infra`) is the
   manifest's `perch-account` (`accountWasmHash`), install it, and read the
   installed code back from the ledger by that hash. The factory carries
   only the hash, so `create_account` fails until this exact code is
   installed.
2. Fetch the published `nido-factory` `VERSION`'s hash from the network's
   `nido` registry (root → nido), download it, and check it hashes to that
   and carries the manifest's account hash, so a release built for another
   network or Perch commit is refused before anything is deployed. Nothing
   is built locally: releases are the attested builds §2.5 publishes.
3. Know the address in advance. The registry deploys a named contract from
   itself with salt `sha256(<name>)`, so the address is
   `from_address(<nido registry>, sha256("factory"))` on the network, the
   script's `EXPECTED_FACTORY` (see "Deploying the 0.2.1 factory").
4. `stellar registry deploy` the release as `nido/factory` with the paying
   identity as its admin, Perch's WebAuthn verifier pinned, and `MANAGER`,
   if set, as the address that must authorize every `create_account` (none
   by default; testnet keeps none, so creation stays permissionless there).
   All three are constructor arguments, and the factory consults no
   registry for any of them (F5). The registry registers
   the name, owned by the paying identity; the script checks the address is
   `EXPECTED_FACTORY` and that `nido/factory` resolves to it.
5. Read the verifier pin, the manager, and the account hash the factory
   deploys (`account_wasm_hash`) back, and check the hash against the
   manifest. Read `create_and_enroll_version` too: 2 from 0.2.1 on, where
   `create_and_enroll` carries the fee account's grant; 1 for a release
   without the view. Then pin the network's fee budget (`pin_fee_budget`; `FEE_BUDGET`,
   default testnet's `CBZB3ZGE…ZUOH` or mainnet's `CDCSYF3K…GFJV`, `none` to
   skip) while the paying identity is still admin, and read it back
   (`fee_budget`), so `create_and_enroll` works from the first account.
6. Hand the factory to `ADMIN` (`set_admin` needs only the current admin, so
   the multisig doesn't sign during the deploy) and read the admin back.
   Without `ADMIN` the paying identity stays admin, which is fine only on
   testnet.
7. Write the factory record,
   `packages/passkey-sdk/src/perch/factory.<network>.json`: the address, the
   release (registry, name, `nido-factory` version, wasm hash), the pin,
   manager, fee budget, `create_and_enroll` version, and account hash read
   back in step 5, the admin, and the commits it was deployed from.

If any step after 4 fails, the script stops and names the factory and the
step. `nido/factory` already names it, so it can't be deployed again: run
the same command again. The script sees the name resolve to
`EXPECTED_FACTORY`, skips the deploy, and does only the steps whose read-back
differs (fee budget, admin) before writing the record. The same holds when
the deploy call itself fails after its transaction landed.

Two checks hold the record to the truth. `deployment.test.ts` fails unless
the record's account and verifier are the manifest's `perch-account` and
`perch-webauthn-verifier`, so a re-pin that moves either can't merge until
the factory is upgraded to a `nido-factory` release with the new pin (§2.5,
§3) and the record committed with it. A factory that is `nido/factory` can't
be redeployed: `just deploy-factory` deploys the name once, and stops if the
name already runs another release. `just check-factory` (run in CI) reads
the factory's instance storage (including its fee budget) and simulates its
`account_wasm_hash` and `create_and_enroll_version` over RPC, and fails
unless they match the record and the account hash is the manifest's (a
factory built at an earlier Perch commit than
`vendor/perch` is reported instead, since `deployment.test.ts` already
holds it).

Not done by the script:

8. Set the factory in `perch.<NETWORK>` (and DEPLOYED.md). The wallet uses
   the deployment's factory; `nido/factory` is for upgrades (§2.5) and
   off-chain discovery. **Wallet first:** this step, or a
   `PUBLIC_PERCH_DEPLOYMENT` change, is what serves the factory, and before
   a factory at 0.2.1 or later is served the wallet build that reads
   `create_and_enroll_version` must be live in production: an older wallet
   sends the five-argument `create_and_enroll`, a 0.2.1 factory refuses it,
   and account creation fails. Registering `nido/factory` in step 4 serves
   nothing to the wallet, whose registry fallback reads only the bare
   `factory` name.
9. A factory deployed with `FEE_BUDGET=none`, or one from before the script
   pinned it, has no fee budget: `create_and_enroll` is refused and the
   wallet keeps the stepped setup (`packages/frontend/src/lib/feeAccount/onestep.ts`
   `steppedReason`, which also needs no manager) until the admin pins one
   (`pin_fee_budget`, below).
10. **Smoke test:** create an account and check its `infra()` and admin rule,
   then run §1's testnet specs. On a version 2 factory with a fee budget, a
   one-step setup is one transaction from the fee account. Afterwards the
   native token's `allowance(<fee account>, <account>)` is the grant
   (`2^62`), set in the same transaction as `create_and_enroll`.

#### Deploying the 0.2.1 factory

The factory's address is known before the deploy: a named deploy from the
`nido` registry lands at `from_address(<nido registry>, sha256("factory"))`.

| Network | `nido` registry (root → nido) | `nido/factory` will be |
| --- | --- | --- |
| testnet | `CDTMMWLBD2F4OCQXTJYNVUFXOWGAPA3OQBZPPZUINN7VITCKOAVXRG4T` | `CDBBWEHI5EGPOBWUJOCD2HVJVV7ID5GLMDCCO2C3QZX5LWHACAHDAKKI` |
| mainnet | `CDPA3SYNH3V46LYCFM4ORMOUK42AY2N7V7GHPPMQUXCTNWVY2DH4Y5RQ` | `CBLI7MQOMRXPWNHV2I6VG2BUOWHGDARYTYEXQBGTNKTKWZPWDGT5Y7L5` |

The same derivation gives the testnet `nido` registry itself from the root
registry (`CAAXJETK…`) and `"nido"`. Each registry's manager (`GAMPJROH…`)
must authorize a new name, so run the deploy with that identity.

##### Publishing `nido-factory` 0.2.1

`nido-factory` is bound to the Nido author smart account in each `nido`
registry, so only that account can publish a version of it. Two of the
account's rules can authorize a publish on that registry:

| Network | Nido author | `admin-registry` (rule 2): `GAMPJROH…` key through the ed25519 verifier | `ci-publish` (rule 1): delegate key, ends at ledger |
| --- | --- | --- | --- |
| testnet | `CA5XA53MUPHG44ABIGU5F6RG6Y3RCWYO4H6WZHXKMRM7ZL7IGF6LIXCY` | verifier `CBV6XVWKCCQ6QKRB4VKSKKRSNUVPBFWKSBMKDLPXEMKTYH5CJ3N52264` | `GCYKIEDE4YNEPLSSS5THRX4NOQDWYVZH7U6QL2WLAXQECSDTD7AX2X7C`, 6,999,998 |
| mainnet | `CAYA6GYN4W2IKNYTUNDVJJNATHJL4NO2OYI2ZWTZGAOL6OEDJHZY2XGP` | verifier `CBOMBLOC5AB7YEHCEVMRFUFXV6UBEOP6IZJKA2PIWV32N3SSGS35AS6P` | `GCU2TBV6HOCGBEOJSXHLI3LQWIMGMN7KFMI6YIH74RMMQB6VQGT6RXHE`, 71,429,999 |

0.2.1 is published by hand, once, signed with the author's admin key under
`admin-registry`, as a one-time exception to publishing through the release
workflow. That's why it has no CI publish receipt; the publish script writes a
receipt for the hand publish instead. Every later release publishes through
`release.yml` under `ci-publish`. 0.2.0 is not published to either registry.

0.2.1 must be merged and released first (tag `nido-factory-v0.2.1`, with its
attested asset on the GitHub release): the steps below publish and deploy
that asset.

`scripts/publish-factory.sh` (`just publish-factory <network> <version>`)
publishes a release this way. It:
- downloads the attested release asset and runs `gh attestation verify` on
  it;
- checks its sha256 against the release's asset digest, and that it
  carries the manifest's account hash;
- reads the author's rule 2 back from the chain and checks it;
- preflights `fetch_hash`: the same bytes already published is a no-op, and
  other bytes refuse;
- publishes with `perch-deploy publish --rule-id 2 --verifier <admin
  verifier>`, signing with the admin key from `PERCH_CI_KEY`. If the
  variable is unset, it prompts without echo. The key is never an argument.

The version is explicit, so the release's `binver` meta plays no part.
`--plan` simulates the publish, prints its fee and submits nothing. With
`PERCH_CI_KEY` set it also simulates the signed authorization (`perch-deploy
publish --dry-run`). Either run prints a JSON summary; a real publish also
writes the receipt CI would have attached. **Before publishing, compare the
`--plan` fee with the balance of the author's admin key account
(`GAMPJROH…`, which pays), and stop if the fee looks wrong.**

The factory wasm is the same on both networks. 0.2.1 compiles in no
registry or other network-specific address: the verifier is a required
constructor argument. Its only pin is the account hash (`284d940a…`), the
account both Perch manifests name, and that code is installed on both
networks. So the one attested 0.2.1 asset is published to both `nido`
registries, with no separate mainnet build.

**Testnet.** Run from a checkout of `main`, after `git submodule update
--init`:

```sh
just publish-factory testnet 0.2.1 --plan   # verifies the asset and the rule, prints the fee, sends nothing
just publish-factory testnet 0.2.1          # prompts for GAMPJROH…'s seed, publishes, reads it back
gh release upload nido-factory-v0.2.1 nido-factory-v0.2.1-testnet-publish-receipt.json --repo nidohq/nido
```

Then deploy it as `nido/factory`, as the registry's manager (`GAMPJROH…`):

```sh
STELLAR_NETWORK=testnet just perch-infra
VERSION=0.2.1 just deploy-factory <GAMPJROH identity> testnet
stellar registry fetch-contract-id nido/factory --source-account <GAMPJROH identity> --network testnet
# CDBBWEHI5EGPOBWUJOCD2HVJVV7ID5GLMDCCO2C3QZX5LWHACAHDAKKI
just check-factory testnet
```

The deploy pins the verifier as a constructor argument, pins the fee budget
(`CBZB3ZGEFD3VFXPNKVNUIDUHQXHR7HJFAI3XSPMSUXRAEXX2LHWZZUOH`), reads
everything back and writes `factory.testnet.json`. If a step fails, run the
same command again. Then do step 8 and commit the record.

**Mainnet.** The steps are the same, with the same asset. `vendor/perch`
must be at the Perch mainnet stack (7c635e8, as on `main`) or later: its
mainnet manifest names the account `284d940a…`; an older pin names another,
and the script refuses the asset against it. `ADMIN`/`MANAGER` are set as §3
requires:

```sh
just publish-factory mainnet 0.2.1 --plan
just publish-factory mainnet 0.2.1
gh release upload nido-factory-v0.2.1 nido-factory-v0.2.1-mainnet-publish-receipt.json --repo nidohq/nido
STELLAR_NETWORK=mainnet just perch-infra
VERSION=0.2.1 ADMIN=<admin account> MANAGER=<manager account, or omit> just deploy-factory <GAMPJROH identity> mainnet
just check-factory mainnet   # lands at CBLI7MQOMRXPWNHV2I6VG2BUOWHGDARYTYEXQBGTNKTKWZPWDGT5Y7L5, fee budget CDCSYF3K…GFJV
```

The mainnet nido registry is ready:
- `nido-factory` is bound to the author at `0.0.0`;
- the author's rules match testnet's;
- `nido/factory` is unregistered;
- `GAMPJROH…` pays.

**Later releases, through CI.** This is one-time setup in the repository
settings:
1. Set the repository variable `NIDO_AUTHOR_ADDRESS` to
   `CA5XA53MUPHG44ABIGU5F6RG6Y3RCWYO4H6WZHXKMRM7ZL7IGF6LIXCY`.
2. Create the `testnet` environment, with deployment branches limited to
   `main`. It holds the secret `NIDO_CI_PUBLISH_SECRET_KEY`, the
   `GCYKIEDE…` delegate's seed.
3. Keep the delegate funded: it pays for every publish. It holds about
   9,086 testnet XLM.
4. Watch the `ci-publish` rule's expiry, ledger 6,999,998 (about 36 days
   from ledger 6,371,007).
   - Renew it by re-applying the author's policy document with a later
     `not-after-ledger` on `ci-publish`. The admin key signs:
     `PERCH_ADMIN_KEY=… vendor/perch/target/release/perch-deploy --rpc-url
     https://soroban-testnet.stellar.org --network-passphrase "Test SDF
     Network ; September 2015" apply --account
     CA5XA53MUPHG44ABIGU5F6RG6Y3RCWYO4H6WZHXKMRM7ZL7IGF6LIXCY --doc
     <author doc>.json` (`--dry-run` first).
   - The document is the one the Perch registry bootstrap applied
     (`create-author --project nido`).

Then `release.yml` publishes each new `nido-factory` release on merge, with
a receipt. As set up today it would refuse every release: the pinned
`registry-publish.yml` checks the wasm's `binver` meta against the version,
and the scaffold build (0.2.1's included) embeds no `binver`. CI publishing
works only once the release build embeds it, through `builder: stellar` in
`release.yml` or a fix to the shared build workflow. Either is a workflow
change.

The script pins the verifier (a constructor argument, as today) and the fee
budget, and reads both back. To pin either on a factory that already exists,
the admin signs:

```sh
# testnet
stellar contract invoke --id <factory> --source-account <admin identity> --network testnet \
  -- pin_verifier --verifier <perch-webauthn-verifier>
stellar contract invoke --id <factory> --source-account <admin identity> --network testnet \
  -- pin_fee_budget --fee_budget CBZB3ZGEFD3VFXPNKVNUIDUHQXHR7HJFAI3XSPMSUXRAEXX2LHWZZUOH
# mainnet: the CLI's built-in `mainnet` network has no RPC URL, so name one
M=(--rpc-url <mainnet RPC> --network-passphrase "Public Global Stellar Network ; September 2015")
stellar contract invoke --id <factory> --source-account <admin identity> "${M[@]}" \
  -- pin_verifier --verifier <perch-webauthn-verifier>
stellar contract invoke --id <factory> --source-account <admin identity> "${M[@]}" \
  -- pin_fee_budget --fee_budget CDCSYF3K4P4T7HFKJILNX4D23MYYI6MBJNPNFPYOW2PQRIZQYN7GGFJV
```

Then update the factory record to match (§3 step 5): `just check-factory`
fails while the record and the chain disagree.

Production builds pay from a fee account too (`deploy-production.yml` sets
`PUBLIC_FEE_ACCOUNT=true`), so the mainnet pin is used as soon as the
production build names a factory that has it.

#### Rolling out the 0.2.1 factory

Testnet first, so the wallet on test.nido.fyi and every PR preview set
accounts up in one step, then mainnet. Until step 3, PR previews already
build against a 0.2.0 test factory through the `PUBLIC_PERCH_DEPLOYMENT_PREVIEW`
repository variable, which `preview.yml` prefers over `PUBLIC_PERCH_DEPLOYMENT`.

1. **Publish and deploy the testnet factory** with the admin identity
   (testnet commands above). It lands at `CDBBWEHI…DAKKI`, pins the verifier
   and the fee budget, and writes `factory.testnet.json`.
2. **Point testnet at it.** Set `perch.TESTNET.factory`
   (`packages/passkey-sdk/src/perch/deployment.ts`) to that address,
   and commit it with the record and DEPLOYED.md (step 8). Once that merges,
   `deploy-testnet.yml` rebuilds test.nido.fyi with it, and every preview
   built without an override uses it too. To switch the sites before that
   merges, set the `PUBLIC_PERCH_DEPLOYMENT` repository variable to the
   manifest JSON with the new `factory`. Clear it again once the record is
   on `main`, or it keeps overriding `perch.TESTNET`.
3. **Retire the preview override.** Once main's testnet build names the new
   factory, delete the `PUBLIC_PERCH_DEPLOYMENT_PREVIEW` variable
   (`gh variable delete PUBLIC_PERCH_DEPLOYMENT_PREVIEW --repo nidohq/nido`).
   Previews then fall back to the same deployment as main. The fallback line
   in `preview.yml` stays, for the next time a preview needs its own factory.
4. **Smoke test testnet:** create a hybrid and a passkey-only account on
   test.nido.fyi. Each takes two passkey prompts, and the explorer shows one
   transaction from the fee account: `create_and_enroll` on the new factory,
   with the fee account's `approve` of the new account (the grant) inside it
   and no separate grant transaction after it. The console line
   `[nido] setting up in steps, not one call: …` means the build still
   points elsewhere.
5. **Mainnet:** publish and deploy with the mainnet commands above; the
   factory lands at `CBLI7MQO…Y7L5`. Set
   `perch.MAINNET.factory` and commit `factory.mainnet.json` (step 8), then
   run `just check-factory mainnet`. The production build takes its
   deployment from the `PUBLIC_PERCH_DEPLOYMENT_MAINNET` repository variable,
   so set that manifest's `factory` to the new address too. Production
   deploys only through `deploy-production.yml`'s manual dispatch (§2.3),
   which reads the variable at build time. Dispatch it from a `main` that
   includes the 0.2.1 wallet (#495): that build switches the wallet and the
   factory together, as §2.2 step 8 requires. A dispatch from an older ref
   after the variable changes would serve 0.2.1 to a wallet that can't call
   it.

### 2.3 Front end

A push to `main` auto-deploys test.nido.fyi (`deploy-testnet.yml`); nido.fyi
is a separate, manual `workflow_dispatch` (`deploy-production.yml`), so a
production cutover is never a side effect of a merge. Both build with
`perch.TESTNET` by default unless the `PUBLIC_PERCH_DEPLOYMENT` repository
variable overrides it with a manifest JSON or `none`; mainnet builds have no
default deployment until a `PUBLIC_PERCH_DEPLOYMENT` manifest for mainnet
exists (`lib/recovery/deployment.ts`). An override is not checked against
Perch's manifest (THREAT_MODEL 9).

**Order matters.** The deployment a wallet build names must exist before the
build reaches `main`. Accounts minted by an older factory are not migrated;
they keep the code and verifier they were minted with
([DEPLOYED.md](../DEPLOYED.md#compatibility-appendix)).

### 2.4 Mainnet relayer — first deploy

Merging `infra/relayer/fly.mainnet.toml` and `deploy-relayer-mainnet.yml`
does not create a running mainnet relayer by itself — nothing deploys
automatically. Do these in order:

1. Create both Fly apps (`fly deploy` does not create them for you):
   ```
   fly apps create nido-mainnet
   fly apps create nido-mainnet-redis
   ```
2. Deploy Redis first — the relayer needs it to already exist. `--config`
   resolves relative to the positional working-directory arg, so it must be
   the bare filename, not prefixed with `infra/relayer-redis/` again (that
   form fails with "config file not found" — confirmed directly):
   ```
   fly deploy infra/relayer-redis --config fly.mainnet.toml
   ```
3. Set up Turnkey for mainnet, then generate and set the relayer's secrets
   (these are Fly secrets, not `fly.toml` values — see
   `infra/relayer/README.md`'s "Secret Handling" section for how to
   generate each one):
   ```
   fly secrets set -a nido-mainnet \
     API_KEY=... \
     STORAGE_ENCRYPTION_KEY=... \
     PLUGIN_ADMIN_SECRET=... \
     TURNKEY_API_PRIVATE_KEY=...
   ```
4. Pick real `FEE_LIMIT` and `FUNDER_TOPUP_STROOPS` values and update
   `infra/relayer/fly.mainnet.toml` — the committed values are testnet's,
   carried over only as placeholders (real money needs its own numbers).
5. Deploy the relayer (or trigger `deploy-relayer-mainnet.yml` in GitHub
   Actions instead). Same `--config`-resolves-relative-to-the-working-directory
   gotcha as Redis above — bare filename, not prefixed:
   ```
   fly deploy infra/relayer --config fly.mainnet.toml
   ```
6. Fund and activate the channel accounts, same process as testnet's (see
   `infra/relayer/README.md`'s channel-activation section). A deployed but
   unactivated relayer can't relay anything yet.

Only after all six steps does a mainnet relayer actually work.

### 2.5 Factory releases through the registry (testnet)

The factory's wasm is released with
[stellar-registry/actions](https://github.com/stellar-registry/actions), the
same reusable workflows Perch releases with. The workflows cover testnet
only.

**Release.** Bump `version` in `contracts/factory/Cargo.toml` in a PR. Once
Tests passes on `main`, `release.yml` tags `nido-factory-v<version>`, builds
it (`contract-release`: an attested build under the `contract` profile,
attached to a GitHub release), and publishes it as `nido-factory` in the
testnet `nido` registry (`CDTMMWLB…`), authored by the Nido author smart
account and signed by its `ci-publish` delegate. Publishing changes no
deployed contract. The build compiles in the committed account pin
(`contracts/factory/wasm/perch-account.sha256`), which since the Perch
mainnet stack is the same account on both networks, so one release serves
both: `scripts/publish-factory.sh` publishes the same attested asset to the
mainnet `nido` registry (§2.2).

To publish an existing tag again (a transient RPC failure, or a release that
merged before the secrets existed), dispatch `release.yml` with
`publish_tag`. It builds and tags nothing. 0.2.1 is published by hand
instead, under a one-time exception, and CI publishing first needs a
release build that embeds `binver`. §2.2 "Publishing `nido-factory` 0.2.1"
has both.

**Upgrade.** Dispatch `upgrade-factory.yml` with a published version (empty
for the latest). It runs `registry-upgrade`: the registry's
`upgrade_contract("factory", "nido-factory", version)` needs the factory
admin's authorization, then calls the factory's `upgrade`. A dispatch is a
dry run until `dry_run` is cleared, and it runs in the `testnet-upgrade`
environment.

**Wallet first.** Upgrading a factory in place to 0.2.1 or later serves it
to the wallet too, so the ordering rule in §2.2 step 8 applies before the
dispatch.

**One-time setup.** Already on chain, from Perch's
[`scripts/bootstrap-registry.sh`](https://github.com/stellar-registry/perch/blob/main/scripts/bootstrap-registry.sh)
(its step 8, `create-author --project nido` and `names --project nido`):

- The Nido author, `CA5XA53MUPHG44ABIGU5F6RG6Y3RCWYO4H6WZHXKMRM7ZL7IGF6LIXCY`
  (`deployer(GAMPJROH…, sha256("nido-author"))`). Its `ci-publish` rule lets
  a delegate sign `publish` and `publish_hash` on the `nido` registry; §2.2
  "Publishing `nido-factory` 0.2.1" names the delegate, the ledger the rule
  ends at, and how to renew it.
- `nido-factory` bound to that author at version `0.0.0`, so the first
  release needs no manager signature.

Still to do, in the repository settings and on chain:

1. For publishing, the setup in §2.2 "Later releases, through CI". The
   publish leg is skipped until `NIDO_AUTHOR_ADDRESS` is set.
2. For upgrades, the testnet factory must be `factory` in the `nido`
   registry. A factory deployed by `scripts/deploy-factory.sh` (§2.2) is
   registered by its deploy; an older one needs the registry's manager
   (`GAMPJROH…`) to sign `register_contract --contract_name factory
   --contract_address <factory> --owner <owner>`.
3. Environment `testnet-upgrade` (`main` only, a required reviewer), holding
   `NIDO_CI_UPGRADE_SECRET_KEY`: a key that signs for the factory's admin.
   The testnet factory's admin is the Aha deploy key `GAMPJROH…`, which
   doesn't belong in GitHub. Either hand the factory (`set_admin`) to the
   Nido author and give the author a rule that lets a CI delegate sign the
   registry's `upgrade_contract`, or hand it to a testnet-only key kept in
   this environment.

## 3. Governance

Who can change what Nido's users depend on, at this revision:

| What changes | Who | How | Delay | What to watch |
| --- | --- | --- | --- | --- |
| The account code new accounts get (the `perch-account` whose hash the factory pins) | Factory admin | `upgrade(<factory wasm hash>)`; the new factory wasm brings its own pinned account hash | None in the factory; the admin account's (below) | Factory event `upgraded` |
| The verifier new accounts' passkeys name | Factory admin | `pin_verifier(<verifier>)` | The admin account's | Factory event `verifier_pinned` |
| The fee budget `create_and_enroll` enrolls new accounts in | Factory admin | `pin_fee_budget(<perch-fee-budget>)` | The admin account's | Factory event `fee_budget_pinned`; `fee_budget()` |
| Who may create an account | Factory admin | `set_manager(<manager>)`, or `set_manager(None)` to let anyone | The admin account's | Factory event `manager_changed`; `manager()` |
| Who the factory admin is | Factory admin | `set_admin` | The admin account's | Factory event `admin_changed` |
| Which accounts are created | The manager, if one is set | Its authorization of each `create_account` or `create_and_enroll` | None | Factory event `account_created` |
| Whose passkey an account gets | Only the holder of that account's setup key | The setup key's signature over the passkey (F6) | n/a | `account_created` carries the setup key and passkey |
| An existing account's code, rules, or verifier | Only that account | Its own `schedule_upgrade` / `execute_upgrade` and `apply_doc` | Seven days for an upgrade (U1) | The account's own events |
| The registry's `verifier` and `factory` names, and the registry itself | The registry owner key | The registry's own entry points | None in Nido's control | Registry address changes (B2). Off the account-creation path: the factory consults no registry (F5) |
| The name service (`contracts/name-registry`) | Name-registry admin | `admin-sep` `set_admin` / `upgrade` | None: its `upgrade` takes effect at once | Its admin and wasm hash (B2) |
| Nido's pre-Perch policies | Each policy's admin | `admin-sep` `set_admin` / `upgrade` | None | D6 decides whether they stay |
| Perch's verifier, controller, pool, adapter, compiler, and policies | Nobody: no admin, no upgrade entry point | A new deployment at a new address | n/a | Perch's manifest |
| The passkey checks of accounts minted by pre-Perch factories (testnet only) | The admin of Nido's former WebAuthn verifier | That verifier's own upgrade | None | THREAT_MODEL 7 |

**The factory takes every admin call at once.** It calls only
`admin.require_auth()`, and each change emits its event in the same
transaction. Any delay, quorum, or cancellation belongs to the admin, which on
mainnet is a smart account that enforces a 24-hour delay (17,280 ledgers at
five seconds) between announcing a factory change and making it
(MAINNET_READINESS B1). Keeping that out of the factory keeps the factory
small, and lets the delay mechanism change without a factory redeploy. Deploy
with `ADMIN=<the admin account's C-address>`, or rotate an existing factory
with `set_admin`. `factory_governance.rs` drives a factory whose admin is a
Nido account authorizing through a rule its document scopes to the factory.
On testnet the factory admin is a single throwaway key (DEPLOYED.md).

Candidate mechanisms for the admin account's delay; none is built or chosen
yet:

- **An OpenZeppelin timelock as the admin.** OZ's `stellar-governance` crate,
  at the rev Nido pins, has a `Timelock` module (schedule, execute, cancel,
  a minimum delay in ledgers) and a `timelock-controller` example with
  proposer, executor, and canceller roles. The factory admin would be such a
  controller with a 17,280-ledger minimum delay, and its roles held by a
  multisig Perch account. Needs: deploying and reviewing the controller (an
  OZ example, not part of Perch's deployment), and a runbook for its roles.
- **A delay policy on the admin's Perch account.** The admin account's rule
  scoped to the factory would carry a policy that lets a call through only
  if the same call was announced at least 17,280 ledgers earlier. Perch
  documents attach only its interpreter and spending-limit policies today,
  and neither keeps an announcement queue, so this needs a new policy
  contract that Perch's document format can name, and its review.
- **Tansu.** Tansu's DAO contract holds a proposal open for at least 24 hours
  and then waits another 24 hours before it can execute, and runs an
  approved proposal's outcome call through a stateless executor whose own
  authority is deliberately worthless. The factory admin would be an adapter
  contract, like Tansu's own `registry-tansu-manager`, that makes the
  factory call only for a proposal Tansu marked approved and executed.
  Needs: that adapter for the factory's four admin calls, a Tansu project
  for Nido, and a decision on who votes.

**What to watch.** Alert on every `upgraded`, `verifier_pinned`,
`manager_changed`, and `admin_changed`, and on the admin account's own
announcement of a factory change; outside a planned change, any of them means
the admin key is in use without a reason. The delay only helps if someone is
watching and the admin account can cancel: a compromised admin can announce,
and the same admin can act once the delay passes. Watch `account_created`
for volume against invites issued, and for setup keys and passkeys that
don't match what the wallet submitted.

**The manager.** The manager decides only whether an account is created:
the setup-key signature, checked by the factory itself, decides whose passkey
it gets, so a compromised manager can admit accounts it shouldn't but can't
claim anyone's address. On mainnet the manager is a Perch account whose
`onboard` rule, scoped to the factory's `create_account`, has one signer: a
relayer key checked by Perch's Ed25519 verifier, with the relayer checking
invites off-chain. Changing how admission works (rotating that key, adding
a voucher rule, an emergency rule) is a document change on the manager, not
a factory change; changing which account is the manager is `set_manager`,
behind the admin's delay. Neither the manager account nor its document is
deployed yet.

A factory change, before mainnet and after:

1. Issue and review, with the new factory wasm's hash and source diff, the
   new verifier's address and manifest entry, or the new manager. For an
   upgrade, install the new factory wasm and the account wasm whose hash it
   pins (`stellar contract upload`); the next `create_account` fails until
   the account wasm is installed.
2. The admin account announces the change and starts its delay. Publish the
   change and when it can be made.
3. Wait out the delay. Anyone can check the announced wasm, verifier, or
   manager. Cancel through the admin account if review finds a problem.
   Wallets that should not create accounts under the coming change stop
   before it lands.
4. The admin account makes the call. From the next invocation, accounts
   are deployed from the account hash the new wasm pins.
5. Verify the factory's wasm hash, `pinned_verifier()`, `manager()`,
   `fee_budget()`, `account_wasm_hash()` and `create_and_enroll_version()`,
   then mint one account and check its code and admin rule. Update the
   factory record
   (`packages/passkey-sdk/src/perch/factory.<network>.json`: `wasm_hash`,
   `release.version`, `account_wasm_hash`, `pinned_verifier`, `manager`,
   `fee_budget`, `create_and_enroll_version`) and DEPLOYED.md, and run
   `just check-factory`, which checks the record against the chain and the
   account hash against the manifest. An upgrade from a factory without
   `create_and_enroll_version` to 0.2.1 turns it from 1 to 2, and the check
   fails until the record says so.

Nido can't upgrade a user's account. Only its owner can, through the
seven-day `schedule_upgrade` path (plus the recovery condition under
`Protected`).

## 4. Key rotation

- **Deploy identity (`ci-publisher-testnet` on testnet, and its mainnet
  counterpart):** rotate yearly and after team changes.
  Keep it in the shared vault, never in CI secrets.
- **Relayer sponsor and channel keys:** move to KMS/HSM (MAINNET_READINESS A3).
  Rotate by provisioning a new key, updating the relayer config, funding it,
  and retiring the old one.
- **Multisig signers:** keep a roster; rotate through the multisig itself.

## 5. Relayer incidents

The relayer (`infra/relayer`, Fly.io) sponsors and submits transactions. For
an existing account it can't forge authorization, so there the worst case is
censorship or a drained sponsor budget. For an account being set up it is
different: the relayer sees the setup public key and the user's passkey
before the account exists, and can withhold the setup, but can't bind
another passkey to the address (THREAT_MODEL 10). On a factory with a
manager whose signer the relayer holds, a compromised host can also admit
accounts it shouldn't.

**Defences in place.** A per-IP token bucket in Caddy (30 relays per minute
per `Fly-Client-IP`) under the relayer's global 20 req/s; the channels
plugin's `FEE_LIMIT` (one global bucket per 24 h; the amount is in
`infra/relayer/fly.toml` for testnet and `fly.mainnet.toml`); Prometheus metrics
on `:8081`, scraped by Fly.

Alert definitions (configure them in Fly's Grafana; confirm the metric names
against `/debug/metrics/scrape` before relying on them):

| Alert | Condition | Action |
| --- | --- | --- |
| Relayer down | `/api/v1/health` fails 3 checks in a row | Outage, below |
| Budget at 80% | Sponsor spend ≥ 80% of `FEE_LIMIT` in the window | Investigate before raising |
| Error rate | Relayed-transaction failures > 5% over 5 min | Check RPC and channels |
| Rate-limit spike | Sustained 429s from one IP | Abuse or burst; tighten if abuse |
| Channel unregistered | A channel relayer missing or paused | Re-register or unpause |

A passing health check does not show that onboarding works: the relayer can
pass it while refusing account setups ("Too many transactions queued",
MAINNET_READINESS D7). After any relayer change, create one account through
it.

**Procedure.** Detect (alert or report; `fly logs -a nido`), classify
(outage, drain, abuse, key compromise), contain (lower `FEE_LIMIT` or pause a
relayer for drains, redeploy via `deploy-relayer.yml` for outages, rotate keys
for compromise), confirm recovery, and write a post-mortem outside this
runbook.

**Host compromise.** A factory with the setup-key binding (this tree's)
installs only the passkey the setup key signed, so the relayer can't claim
the accounts it relays; contain the host, rotate the manager's relayer key
through a manager document change, and review `account_created` for
admissions nobody invited. For accounts created by a factory that predates
the binding (testnet's deployed factory, DEPLOYED.md), treat every account
set up through the relayer during the window as possibly claimed. A wallet build with the new-account check
refuses a claimed address before activating or funding it
(SECURITY_INVARIANTS W11), so its users see setup stop and start again on a
new address; the check below is still needed for accounts older builds
activated, and the claims themselves (a denial of setup) continue until the
relayer is contained. Stop onboarding first (pause the relayer, or
ship a wallet build without `PUBLIC_RELAYER_URL`, which refuses setup). Then
check each account created in the window on chain.

The admin key matching the passkey its user registered (with the deployment's
verifier) is **necessary but not sufficient** to clear an account. A
front-runner who created the address with its own key can authorize a document
that names the user's key as admin while keeping an attacker-controlled
ordinary rule or recovery configuration: `apply_doc` authenticates with the
account's *current* configuration and never requires the newly-named admin's
signature (the setup race, THREAT_MODEL 5, 10). Such an account passes an
admin-key-only check while still carrying retained attacker authority. Before
its first document the admin key is in the constructor's rule
(`get_context_rule(0)`); after, it is the admin signer in `applied_doc()` — but
read the **complete** rule set and controller state, not only the admin entry.

To clear an account, verify its full provenance against the user's intended
state: the creation transaction, the authorized-document history, the actual
account code (wasm hash), every current rule and signer, the recovery
configuration, and any pending upgrades. If that provenance cannot be
established, classify the address as affected rather than clearing it on the
admin-key check alone. Tell the owner of any account that fails the check — or
whose provenance cannot be established — to send nothing to it and to set up a
new Nido.

## 6. Recovery operations

### Keeping recovery state alive

Recovery state lives in persistent storage. Anyone can extend it to the
network maximum, no authorization needed (T2):

| Contract | Call |
| --- | --- |
| Controller | `renew(account)`, `renew_nullifier(account, nullifier)` |
| Pool | `renew_tree(tree_id)`, `renew_root(tree_id, root)`, `renew_leaves(tree_id, start, count)`, `renew_enrollment(account, enrollment_id)` |
| Account | `renew(fingerprints, enrollment_ids)` |

Nothing calls these on a schedule, and the wallet never calls them
(MAINNET_READINESS D3). Each account's records live at its own controller
(`recovery_controller()`) and the pool its document names. For an account
enrolled before a Perch redeploy, those are not the current manifest's
(THREAT_MODEL, "Several Perch generations").

These calls renew the controller, pool, and account recovery records. They do
**not** extend the account's OZ context-rule, signer, and policy entries or the
installed-rule records (spec §3.6): OZ bumps such an entry's TTL only when it
reads it (to 30 days when fewer than 29 remain), so an idle account's rule
entries can still archive. Restoring those is part of the restoration procedure
below, not these `renew` calls — so permissionless renewal alone does not keep
an account recoverable (SECURITY_INVARIANTS T2, THREAT_MODEL 11/L6).

### Recovering an account whose state was archived

An archived entry is unavailable until restored, never reset (T1). A
transaction restores it in one of two ways: explicitly, with a
`RestoreFootprint` operation, or automatically, when the transaction's Soroban
data marks the archived entry for restoration. Either way, restored entries
count as writes. Restoring all of an account's recovery state inside the
recovery transaction itself exceeds the 132,096-byte per-transaction write
limit (`TX_MAX_WRITE_BYTES` in `crates/integration-tests/tests/it/costs.rs`;
about 169,208 bytes in a one-off measurement with the archival test, which no
test asserts). So restore first, one bounded group per transaction, then
recover.

Simulate each call below and act on the response:

- **Automatic restoration:** the simulation succeeds and its `transactionData`
  marks archived entries for restoration. Submit the call with that
  `transactionData` and its `minResourceFee`; it restores the entries and
  runs.
- **Explicit restore:** the simulation returns a `restorePreamble`. Submit a
  `RestoreFootprint` operation with the preamble's `transactionData` and
  `minResourceFee`, then simulate the call again and act on the new response.
- **Error:** stop and read the error; submit nothing.

1. Controller `renew(account)`.
2. Pool `renew_tree(tree_id)`, then `renew_enrollment(account, enrollment_id)`.
3. Account `renew([], [enrollment_id])`.
4. Any adapter read (for example `circuit_id`) and a `compile_doc` of the
   applied document, submitted as transactions, to bring back their code and
   instances.
5. Then `begin_lost_key` as usual. Treat every later transaction of the
   recovery (guardian approvals, ZK evidence, the completion) the same way.

This is the order `archived_recovery_state_is_restored_not_reset` follows.
The test host restores entries on access, so the test exercises neither RPC
response; no run of this procedure on a live network is recorded.

**The wallet does not implement this procedure.** Its submit paths
(`packages/frontend/src/lib/recoverySubmit.ts`, `primaryPasskeySigner.ts`,
`signing/submit.ts`) check only for a simulation error and then assemble the
call with whatever `transactionData` the simulation returned. A call whose
simulation marks entries for automatic restoration is submitted with those
markings, so it restores them if it fits the write limit. The wallet never
checks for a `restorePreamble` and never submits a `RestoreFootprint`
operation: when a simulation asks for an explicit restore, the call goes out
without it. With the hosted relayer, the channels plugin re-simulates and
builds the footprint itself; how it handles restoration is the upstream
plugin's and is not tested here. The new-account page refuses a restore
response ("restore needed"), and the SDK's deploy helper throws it to its
caller. Until the wallet handles both responses (MAINNET_READINESS D1), an
operator runs the steps above, with the Stellar CLI or any client, before the
user starts a recovery.

### User support

- **New device, no passkey on it:** if the passkey synced (iCloud Keychain,
  Google Password Manager), open `/security/` on the account's address and
  choose "New device? Use your synced passkey". No recovery is needed.
- **Lost passkey:** from a new device, open `/security/recover/` on the
  account's address and follow it.
- **A recovery the owner didn't start:** `Loss` owners cancel it on
  `/security/recovery/`. `Protected` owners need their guardians or kit to
  cancel; once the attempt is authorized, the account stays frozen until it
  is cancelled, completes, or expires.
- **"Already holds 8 keys" or "already has 11 rules":** Perch caps a document
  at 8 declared signers, 11 rules, and 8192 bytes. After the founding
  passkey, added devices and app-grant keys share 7 signer slots, and each
  takes a rule. Remove a device or revoke an app grant to make room.
- **Guardian approval:** the guardian opens the link on their own Nido. If
  the page refuses the link, the guardian should not approve, and should
  confirm with their friend by another channel. A reconfiguration that hands
  recovery to a new controller, proof checker, pool, circuit, friend, or kit
  is called out in red above the settings; the guardian should approve only
  if their friend names each one (a move to a new Perch release, §7, shows
  the new controller this way). The first approval for an account on a
  controller the guardian has no rule for adds one; a guardian keeps one
  rule per controller.
- **Recovery set up before a Perch redeploy:** it keeps working at the
  controller it enrolled with. `/security/recovery/` offers "Move my
  recovery", which keeps every setting. Under `Protected` the guardians or the
  recovery kit approve the move first. A ZK mode on an earlier pool needs a
  new recovery kit, and the old one stops working. While an attempt is
  authorized, nothing can move.

## 7. Moving to a new Perch release

1. Update the submodule to the new revision and run §1, including
   `just gen-zk-fixtures`: the proofs change if anything that feeds a
   statement does (the circuit, the document canonicalisation, a test's
   setup), and CI fails on any drift.
2. A new controller, pool, or adapter is a new address (none of them can be
   upgraded in place), with no state. Existing accounts keep theirs, and the
   wallet keeps serving them there: it reads and writes recovery at each
   account's adopted controller, never the deployment's. Owners move when
   they choose, with "Move my recovery" on `/security/recovery/`, which is a
   reconfiguration to the new controller. Under `Protected` that needs the
   current condition, recorded at the controller being left, and a ZK factor
   needs a new kit when its pool or adapter moved. Old generations stay in
   use until every account on them has moved, so keep renewing their state
   (§6). See THREAT_MODEL, "Several Perch generations".
3. A new account wasm reaches existing accounts only through each owner's
   seven-day upgrade; new accounts get it from a new factory deployed as in
   §2.2, or from a scheduled upgrade of the current one (§3), in the same
   change as the re-pin: the factory record must name the new account.
4. Update `perch.TESTNET` and DEPLOYED.md (§2.1), and the audit manifest if
   the change lands before sign-off ([AUDIT_SCOPE.md](./AUDIT_SCOPE.md#audit-manifest)).
