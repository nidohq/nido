#!/usr/bin/env bash
#
# Deploy Nido's account factory around Perch's deployed account (RUNBOOKS §2.2).
#
#   1. Check the staged account wasm (target/wasm32v1-none/contract/
#      perch_account.wasm, from `just perch-infra`) is the manifest's
#      `perch-account`, install it on the network, and read the installed
#      code back from the ledger by that hash: the factory deploys accounts
#      by the hash it pins, and `create_account` fails until that code is
#      installed.
#   2. Fetch the published `nido-factory` VERSION's hash from the network's
#      `nido` registry (root -> nido), download those bytes, and check they
#      hash to it and carry the manifest's account hash, before anything is
#      deployed: a release built for another network's or Perch commit's pin
#      is refused here. Releases are release.yml's attested builds,
#      published by it or by scripts/publish-factory.sh (RUNBOOKS §2.5);
#      nothing is built locally.
#   3. Work out the address the deploy will get: the registry deploys a named
#      contract from itself with salt sha256(<name>), so the address is
#      fixed by the registry and the name (`factory`). EXPECTED_FACTORY is
#      that address for the network, below.
#   4. `stellar registry deploy` the release as `nido/factory`, with the
#      paying identity as its admin, Perch's WebAuthn verifier pinned, and
#      MANAGER (if set) as the address that must authorize every account
#      creation, all constructor arguments: account creation never consults
#      the registry. The registry registers the name, owned by the paying
#      identity, so `nido/factory` resolves to it. Check the address the
#      deploy returns is EXPECTED_FACTORY and is what the name resolves to.
#   5. Read the verifier pin, the manager, and the account hash the factory
#      deploys (`account_wasm_hash`) back, and check the hash against the
#      manifest. Read `create_and_enroll_version` too: 2 from 0.2.1 on (the
#      call carries the fee account's grant), 1 for a release without the
#      view. The wallet reads the same view to choose the call it makes.
#   5b. Pin the network's fee budget (`pin_fee_budget`, FEE_BUDGET) while the
#      paying identity is still admin, and read it back (`fee_budget`), so
#      `create_and_enroll` works from the first account. FEE_BUDGET=none
#      leaves it unpinned.
#   6. Hand the factory to ADMIN (`set_admin`, which needs only the current
#      admin's signature) and read the admin back. Last, so a multisig ADMIN
#      never has to sign during the deploy.
#   7. Write the factory record, packages/passkey-sdk/src/perch/
#      factory.<network>.json: the address, its registry name and release
#      (registry, name, version, wasm hash), the account hash, verifier, and
#      manager and `create_and_enroll` version read back in step 5, the fee
#      budget read back in step 5b, the admin, and the Nido and Perch commits
#      it was deployed from.
#      deployment.test.ts checks the record's account and verifier against
#      the manifest, and scripts/check-factory.sh checks the record and the
#      manifest against the chain.
#
# If any step after the factory exists fails, the script stops and names the
# factory and the step. Run the same command again: when the name already
# resolves to EXPECTED_FACTORY the script skips the deploy, checks the
# factory runs the release, and does only the steps whose read-back differs
# (fee budget, admin), then writes the record. A name that resolves anywhere
# else stops the run before a factory is deployed. A name whose factory runs
# another release than VERSION is not a deploy at all: this script deploys
# the name once, and a later release reaches it by upgrade (RUNBOOKS §2.5).
# The factory is never handed over unpinned: the pin is a constructor
# argument.
#
# Prints the factory address. Set `perch.<NETWORK>.factory` to it and commit
# it with the record.
#
# Usage:
#   scripts/deploy-factory.sh <identity> [network]
#
#   <identity>  A `stellar keys` identity that pays for the deploy.
#   [network]   Default "testnet". The Perch manifest read is
#               vendor/perch/deployments/<network>.json.
#
# The endpoint is chosen once, before anything is submitted, by
# scripts/stellar-rpc.sh: RPC_URL/STELLAR_RPC_URL if set, else the manifest's
# rpc_url, else a guarded fallback while that is down (docs/RUNBOOKS.md "RPC
# endpoints"). Every read and write in the run goes there. It never fails
# over mid-run: a write whose response was lost may still have landed, so a
# failure stops the run (see above).
#
# Env:
#   ADMIN          The factory's final admin (default: the identity's address,
#                  fine only on testnet). On mainnet this must be the admin
#                  smart account that enforces the change delay (RUNBOOKS §3).
#   MANAGER        The address that must authorize every `create_account`
#                  (default: none, so anyone may create an account; testnet
#                  keeps none). On mainnet, the manager smart account.
#   FEE_BUDGET     The perch-fee-budget `create_and_enroll` enrolls new
#                  accounts in (default: the network's, below; `none` leaves
#                  the factory without one, so the wallet keeps the stepped
#                  setup). Pinned before the hand-over, so ADMIN never signs.
#   VERSION        The published `nido-factory` version to deploy
#                  (required, e.g. 0.2.1).
#   REGISTRY_NAME, CONTRACT_NAME, WASM_NAME, EXPECTED_FACTORY
#                  For a rehearsal only (default: nido, factory, nido-factory,
#                  and the network's named-deploy address below). The address
#                  follows from the registry and the contract name, so a run
#                  that changes either must set EXPECTED_FACTORY.
#
# The Stellar CLI keeps identities under $XDG_CONFIG_HOME/stellar (or
# ~/.config/stellar); set XDG_CONFIG_HOME to use another directory.
set -euo pipefail

die() { echo "error: $*" >&2; exit 1; }
note() { echo "→ $*" >&2; }

IDENTITY="${1:-}"
NETWORK="${2:-testnet}"
[ -n "$IDENTITY" ] || die "usage: $0 <identity> [network]"

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"
MANIFEST="vendor/perch/deployments/$NETWORK.json"
ACCOUNT_WASM="target/wasm32v1-none/contract/perch_account.wasm"
RECORD="packages/passkey-sdk/src/perch/factory.$NETWORK.json"

command -v stellar >/dev/null || die "stellar CLI not found"
command -v jq >/dev/null || die "jq not found"
command -v curl >/dev/null || die "curl not found"
[ -f "$MANIFEST" ] || die "no Perch manifest at $MANIFEST (git submodule update --init)"

sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
m() { jq -r "$1" "$MANIFEST"; }

ACCOUNT_HASH="$(m '.contracts["perch-account"].sha256')"
# The perch/verifiers deployment (stellar-registry/perch#68), which the
# account constructor requires of an admin passkey's verifier; a manifest from
# before that registry (mainnet at c135aca) has only the one under contracts.
VERIFIER="$(m '.verifiers.contracts["perch-webauthn-verifier"].address // .contracts["perch-webauthn-verifier"].address')"
[[ "$ACCOUNT_HASH" =~ ^[0-9a-f]{64}$ ]] || die "manifest has no perch-account hash"
[[ "$VERIFIER" =~ ^C[A-Z2-7]{55}$ ]] || die "manifest has no perch-webauthn-verifier address"
DEPLOYER="$(stellar keys address "$IDENTITY")"
ADMIN="${ADMIN:-$DEPLOYER}"
[[ "$ADMIN" =~ ^[GC][A-Z2-7]{55}$ ]] || die "ADMIN '$ADMIN' is not an address"
MANAGER="${MANAGER:-}"
[ -z "$MANAGER" ] || [[ "$MANAGER" =~ ^[GC][A-Z2-7]{55}$ ]] || die "MANAGER '$MANAGER' is not an address"
VERSION="${VERSION:-}"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "set VERSION to the published nido-factory version to deploy (e.g. 0.2.1)"
# Where the factory is deployed from and registered: the network's `nido`
# registry (root -> nido), as `factory`, from the `nido-factory` releases.
# EXPECTED_FACTORY is the named deploy's address, from_address(<nido
# registry>, sha256("factory")) on the network (RUNBOOKS §2.2).
# A rehearsal can name another registry, names and expected address.
REGISTRY_NAME="${REGISTRY_NAME:-nido}"
CONTRACT_NAME="${CONTRACT_NAME:-factory}"
WASM_NAME="${WASM_NAME:-nido-factory}"
case "$NETWORK:$REGISTRY_NAME/$CONTRACT_NAME" in
    testnet:nido/factory) DEFAULT_EXPECTED=CDBBWEHI5EGPOBWUJOCD2HVJVV7ID5GLMDCCO2C3QZX5LWHACAHDAKKI ;;
    mainnet:nido/factory) DEFAULT_EXPECTED=CBLI7MQOMRXPWNHV2I6VG2BUOWHGDARYTYEXQBGTNKTKWZPWDGT5Y7L5 ;;
    *) DEFAULT_EXPECTED="" ;;
esac
EXPECTED_FACTORY="${EXPECTED_FACTORY:-$DEFAULT_EXPECTED}"
[[ "$EXPECTED_FACTORY" =~ ^C[A-Z2-7]{55}$ ]] || die "no expected address for $REGISTRY_NAME/$CONTRACT_NAME on $NETWORK: set EXPECTED_FACTORY"
# The fee budget each network's wallet build opens entries in
# (packages/frontend/src/lib/feeAccount/config.ts names testnet's).
case "$NETWORK" in
    testnet) DEFAULT_FEE_BUDGET=CBZB3ZGEFD3VFXPNKVNUIDUHQXHR7HJFAI3XSPMSUXRAEXX2LHWZZUOH ;;
    mainnet) DEFAULT_FEE_BUDGET=CDCSYF3K4P4T7HFKJILNX4D23MYYI6MBJNPNFPYOW2PQRIZQYN7GGFJV ;;
    *) DEFAULT_FEE_BUDGET=none ;;
esac
FEE_BUDGET="${FEE_BUDGET:-$DEFAULT_FEE_BUDGET}"
[ "$FEE_BUDGET" = none ] || [[ "$FEE_BUDGET" =~ ^C[A-Z2-7]{55}$ ]] || die "FEE_BUDGET '$FEE_BUDGET' is not a contract address (or none)"
# shellcheck source=scripts/stellar-rpc.sh
. scripts/stellar-rpc.sh
rpc_select "$(m .rpc_url)" "$(m .network_passphrase)" || die "no usable RPC endpoint for $NETWORK"
RPC="$(rpc_url)"
NET=(--source-account "$IDENTITY" --rpc-url "$RPC" --network-passphrase "$(m .network_passphrase)")

note "account wasm"
[ -f "$ACCOUNT_WASM" ] || die "$ACCOUNT_WASM missing: run 'just perch-infra'"
[ "$(sha256 "$ACCOUNT_WASM")" = "$ACCOUNT_HASH" ] || die "$ACCOUNT_WASM is not the manifest's perch-account ($ACCOUNT_HASH)"
installed="$(stellar contract upload --wasm "$ACCOUNT_WASM" "${NET[@]}" 2>/dev/null | grep -oE '[0-9a-f]{64}' | tail -1)"
[ "$installed" = "$ACCOUNT_HASH" ] || die "installed account hash ${installed:-<none>} != $ACCOUNT_HASH"
code="$(stellar ledger entry fetch contract-code --wasm-hash "$ACCOUNT_HASH" --rpc-url "$RPC" \
    --network-passphrase "$(m .network_passphrase)" --output json \
    | jq -r '[.. | objects | select(has("contract_code")) | .contract_code | select((.code // "") != "") | .hash][0] // empty')"
[ "$code" = "$ACCOUNT_HASH" ] || die "account code $ACCOUNT_HASH does not read back from the ledger"
echo "  installed $ACCOUNT_HASH" >&2

note "release $WASM_NAME@$VERSION from $REGISTRY_NAME"
RELEASE_HASH="$(stellar registry fetch-hash "$REGISTRY_NAME/$WASM_NAME" --version "$VERSION" "${NET[@]}" | tr -d '"' | tail -1)" || true
[[ "$RELEASE_HASH" =~ ^[0-9a-f]{64}$ ]] || die "$REGISTRY_NAME/$WASM_NAME $VERSION is not published, or the registry could not be read (fetch-hash: '$RELEASE_HASH')"
RELEASE_WASM="$(mktemp)"
trap 'rm -f "$RELEASE_WASM" "$_rpc_state"' EXIT
stellar registry download "$REGISTRY_NAME/$WASM_NAME" --version "$VERSION" --out-file "$RELEASE_WASM" "${NET[@]}" >/dev/null \
    || die "downloading $REGISTRY_NAME/$WASM_NAME $VERSION from the registry failed"
[ "$(sha256 "$RELEASE_WASM")" = "$RELEASE_HASH" ] || die "downloaded $WASM_NAME $VERSION does not hash to the published $RELEASE_HASH"
# The pin is 32 raw bytes in the wasm's data; `account_wasm_hash` reads it
# back from the deployed factory in step 5.
od -An -v -tx1 "$RELEASE_WASM" | tr -d ' \n' | grep -q "$ACCOUNT_HASH" \
    || die "$WASM_NAME $VERSION does not pin the manifest's perch-account ($ACCOUNT_HASH): it was built for another network or Perch commit"
echo "  $WASM_NAME $VERSION = $RELEASE_HASH" >&2

# A name that is already registered was deployed by an earlier run: resume on
# it. An unregistered name fails the lookup, which reads as empty here.
named="$(stellar registry fetch-contract-id "$REGISTRY_NAME/$CONTRACT_NAME" "${NET[@]}" 2>/dev/null | grep -oE 'C[A-Z2-7]{55}' | tail -1 || true)"
if [ "$named" = "$EXPECTED_FACTORY" ]; then
    FACTORY="$named"
    note "resuming: $REGISTRY_NAME/$CONTRACT_NAME already names $FACTORY, not deploying"
elif [ -n "$named" ]; then
    die "$REGISTRY_NAME/$CONTRACT_NAME already resolves to $named, not the expected $EXPECTED_FACTORY; no factory was deployed"
else
    # An absent `--manager` is the constructor's `None`. The CLI reads an
    # `Option<Address>` argument as JSON, so a present one is a quoted string.
    MANAGER_ARG=()
    [ -z "$MANAGER" ] || MANAGER_ARG=(--manager "\"$MANAGER\"")
    note "deploy $REGISTRY_NAME/$CONTRACT_NAME from $WASM_NAME $VERSION (admin $DEPLOYER until step 6, verifier $VERIFIER, manager ${MANAGER:-none})"
    deploy_failed() {
        echo "error: the deploy of $REGISTRY_NAME/$CONTRACT_NAME failed. The transaction may still have landed," >&2
        echo "       so the name may be taken. Check:" >&2
        echo "         stellar registry fetch-contract-id $REGISTRY_NAME/$CONTRACT_NAME --source-account $IDENTITY --rpc-url $RPC --network-passphrase '$(m .network_passphrase)'" >&2
        echo "       and run the same command again: it resumes if the name resolves to $EXPECTED_FACTORY." >&2
    }
    trap deploy_failed ERR
    deployed="$(stellar registry deploy --contract-name "$REGISTRY_NAME/$CONTRACT_NAME" \
        --wasm-name "$REGISTRY_NAME/$WASM_NAME" --version "$VERSION" "${NET[@]}" -- \
        --admin "$DEPLOYER" --verifier "$VERIFIER" ${MANAGER_ARG[@]+"${MANAGER_ARG[@]}"})"
    trap - ERR
    FACTORY="$(grep -oE 'C[A-Z2-7]{55}' <<<"$deployed" | tail -1 || true)"
    [ -n "$FACTORY" ] || die "deploy returned '$deployed'; run the same command again, which resumes if the name is registered"
    [ "$FACTORY" = "$EXPECTED_FACTORY" ] || die "deployed to $FACTORY, expected $EXPECTED_FACTORY: $REGISTRY_NAME/$CONTRACT_NAME now names $FACTORY, and a rerun will not resume on it"
fi
echo "  factory $FACTORY" >&2

# From here on the factory exists: any failure names it and the step.
step=""
abandoned() {
    echo "error: factory $FACTORY exists, but the deploy stopped at: $step." >&2
    echo "       $REGISTRY_NAME/$CONTRACT_NAME names it, so it can't be deployed again:" >&2
    echo "       run the same command again; it resumes from the factory's state." >&2
}
trap abandoned ERR
fail() { echo "error: $*" >&2; return 1; }

step="check the name and the release"; note "$step"
named="$(stellar registry fetch-contract-id "$REGISTRY_NAME/$CONTRACT_NAME" "${NET[@]}" | tr -d '"' | tail -1)"
[ "$named" = "$FACTORY" ] || fail "$REGISTRY_NAME/$CONTRACT_NAME resolves to '$named'"
runs="$(stellar ledger entry fetch contract-data --contract "$FACTORY" --instance --rpc-url "$RPC" \
    --network-passphrase "$(m .network_passphrase)" --output json \
    | jq -r '[.. | objects | select(has("contract_instance")) | .contract_instance.executable.wasm][0] // empty')"
[ "$runs" = "$RELEASE_HASH" ] || die "$REGISTRY_NAME/$CONTRACT_NAME ($FACTORY) already exists at another version: it runs wasm '$runs', and $WASM_NAME $VERSION is $RELEASE_HASH. Upgrade it (RUNBOOKS §2.5) instead of deploying"

step="check the verifier pin, the manager, and the account hash"; note "$step"
pinned="$(stellar contract invoke --id "$FACTORY" "${NET[@]}" --send=no -- pinned_verifier | tr -d '"')"
[ "$pinned" = "$VERIFIER" ] || fail "pinned verifier reads back as '$pinned'"
manager="$(stellar contract invoke --id "$FACTORY" "${NET[@]}" --send=no -- manager | tr -d '"')"
[ "$manager" = "${MANAGER:-null}" ] || fail "manager reads back as '$manager'"
deploys="$(stellar contract invoke --id "$FACTORY" "${NET[@]}" --send=no -- account_wasm_hash | tr -d '"')"
[ "$deploys" = "$ACCOUNT_HASH" ] || fail "factory deploys $deploys, manifest says $ACCOUNT_HASH"
# A release without the view is version 1, as the wallet reads it: the CLI
# finds no such function in its spec. Any other failure stops the run.
onestep_err="$(mktemp)"
if ! onestep="$(stellar contract invoke --id "$FACTORY" "${NET[@]}" --send=no -- create_and_enroll_version 2>"$onestep_err" | tr -d '"')"; then
    grep -q "unrecognized subcommand 'create_and_enroll_version'" "$onestep_err" \
        || { cat "$onestep_err" >&2; rm -f "$onestep_err"; fail "cannot read create_and_enroll_version"; }
    onestep=1
fi
rm -f "$onestep_err"
[[ "$onestep" =~ ^[0-9]+$ ]] || fail "create_and_enroll_version reads back as '$onestep'"
echo "  create_and_enroll version $onestep" >&2

step="pin the fee budget ($FEE_BUDGET)"; note "$step"
budget="$(stellar contract invoke --id "$FACTORY" "${NET[@]}" --send=no -- fee_budget | tr -d '"')"
if [ "$FEE_BUDGET" != none ] && [ "$budget" != "$FEE_BUDGET" ]; then
    stellar contract invoke --id "$FACTORY" "${NET[@]}" -- pin_fee_budget --fee_budget "$FEE_BUDGET" >/dev/null
    budget="$(stellar contract invoke --id "$FACTORY" "${NET[@]}" --send=no -- fee_budget | tr -d '"')"
fi
[ "$budget" = "$FEE_BUDGET" ] || [ "$FEE_BUDGET:$budget" = none:null ] || fail "fee budget reads back as '$budget'"

step="hand the factory to its admin $ADMIN"; note "$step"
admin="$(stellar contract invoke --id "$FACTORY" "${NET[@]}" --send=no -- admin | tr -d '"')"
if [ "$admin" != "$ADMIN" ]; then
    [ "$admin" = "$DEPLOYER" ] || fail "the factory's admin is '$admin', neither the paying identity $DEPLOYER nor ADMIN $ADMIN"
    stellar contract invoke --id "$FACTORY" "${NET[@]}" -- set_admin --new_admin "$ADMIN" >/dev/null
    admin="$(stellar contract invoke --id "$FACTORY" "${NET[@]}" --send=no -- admin | tr -d '"')"
fi
[ "$admin" = "$ADMIN" ] || fail "admin reads back as '$admin', expected $ADMIN"
trap - ERR

# The factory is complete; a failure here leaves it usable but unrecorded.
note "record $RECORD"
dirty=false
[ -z "$(git status --porcelain --untracked-files=no)" ] || dirty=true
jq -n \
    --arg network "$NETWORK" \
    --arg passphrase "$(m .network_passphrase)" \
    --arg factory "$FACTORY" \
    --arg wasm "$runs" \
    --arg registry "$REGISTRY_NAME" \
    --arg name "$CONTRACT_NAME" \
    --arg wasm_name "$WASM_NAME" \
    --arg version "$VERSION" \
    --arg account "$deploys" \
    --arg verifier "$pinned" \
    --arg manager "$MANAGER" \
    --arg budget "$budget" \
    --argjson onestep "$onestep" \
    --arg admin "$admin" \
    --arg commit "$(git rev-parse HEAD)" \
    --argjson dirty "$dirty" \
    --arg perch "$(git -C vendor/perch rev-parse HEAD)" \
    --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    '{schema: 1, network: $network, network_passphrase: $passphrase, factory: $factory,
      wasm_hash: $wasm,
      release: {registry: $registry, contract_name: $name, wasm_name: $wasm_name, version: $version},
      account_wasm_hash: $account, pinned_verifier: $verifier,
      manager: (if $manager == "" then null else $manager end),
      fee_budget: (if $budget == "null" then null else $budget end),
      create_and_enroll_version: $onestep, admin: $admin,
      source: {commit: $commit, dirty: $dirty, perch_commit: $perch},
      deployed_at: $at}' > "$RECORD" \
    || die "factory $FACTORY is deployed and checked, but writing $RECORD failed"

echo "$FACTORY"
