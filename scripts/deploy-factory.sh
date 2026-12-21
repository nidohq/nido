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
#      is refused here. Releases are attested builds published by
#      release.yml (RUNBOOKS §2.5); nothing is built locally.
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
#      manifest.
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
#      manager read back in step 5, the fee budget read back in step 5b, the
#      admin, and the Nido and Perch commits it was deployed from. deployment.test.ts checks the record's account and
#      verifier against the manifest, and scripts/check-factory.sh checks the
#      record and the manifest against the chain.
#
# If any step after the factory exists fails, the script stops and names the
# factory and the step. The name now points at it, so finish the steps the
# script didn't run by hand (RUNBOOKS §2.2) rather than deploying again. It
# is never handed over unpinned: the pin is a constructor argument.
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
#                  (required, e.g. 0.2.0).
#   REGISTRY_NAME, CONTRACT_NAME, WASM_NAME, EXPECTED_FACTORY
#                  For a rehearsal only (default: nido, factory, nido-factory,
#                  and the network's named-deploy address below).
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
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "set VERSION to the published nido-factory version to deploy (e.g. 0.2.0)"
# Where the factory is deployed from and registered: the network's `nido`
# registry (root -> nido), as `factory`, from the `nido-factory` releases.
# EXPECTED_FACTORY is the named deploy's address, from_address(<nido
# registry>, sha256("factory")) on the network (RUNBOOKS §2.2).
# A rehearsal can name another registry, names and expected address.
REGISTRY_NAME="${REGISTRY_NAME:-nido}"
CONTRACT_NAME="${CONTRACT_NAME:-factory}"
WASM_NAME="${WASM_NAME:-nido-factory}"
case "$NETWORK" in
    testnet) DEFAULT_EXPECTED=CDBBWEHI5EGPOBWUJOCD2HVJVV7ID5GLMDCCO2C3QZX5LWHACAHDAKKI ;;
    mainnet) DEFAULT_EXPECTED=CBLI7MQOMRXPWNHV2I6VG2BUOWHGDARYTYEXQBGTNKTKWZPWDGT5Y7L5 ;;
    *) DEFAULT_EXPECTED="" ;;
esac
EXPECTED_FACTORY="${EXPECTED_FACTORY:-$DEFAULT_EXPECTED}"
[[ "$EXPECTED_FACTORY" =~ ^C[A-Z2-7]{55}$ ]] || die "no expected factory address for $NETWORK: set EXPECTED_FACTORY"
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
RELEASE_HASH="$(stellar registry fetch-hash "$REGISTRY_NAME/$WASM_NAME" --version "$VERSION" "${NET[@]}" | tr -d '"' | tail -1)"
[[ "$RELEASE_HASH" =~ ^[0-9a-f]{64}$ ]] || die "$REGISTRY_NAME/$WASM_NAME $VERSION is not published (fetch-hash: '$RELEASE_HASH')"
RELEASE_WASM="$(mktemp)"
stellar registry download "$REGISTRY_NAME/$WASM_NAME" --version "$VERSION" --out-file "$RELEASE_WASM" "${NET[@]}" >/dev/null
[ "$(sha256 "$RELEASE_WASM")" = "$RELEASE_HASH" ] || die "downloaded $WASM_NAME $VERSION does not hash to the published $RELEASE_HASH"
# The pin is 32 raw bytes in the wasm's data; `account_wasm_hash` reads it
# back from the deployed factory in step 5.
od -An -v -tx1 "$RELEASE_WASM" | tr -d ' \n' | grep -q "$ACCOUNT_HASH" \
    || die "$WASM_NAME $VERSION does not pin the manifest's perch-account ($ACCOUNT_HASH): it was built for another network or Perch commit"
rm -f "$RELEASE_WASM"
echo "  $WASM_NAME $VERSION = $RELEASE_HASH" >&2

# An absent `--manager` is the constructor's `None`. The CLI reads an
# `Option<Address>` argument as JSON, so a present one is a quoted string.
MANAGER_ARG=()
[ -z "$MANAGER" ] || MANAGER_ARG=(--manager "\"$MANAGER\"")
note "deploy $REGISTRY_NAME/$CONTRACT_NAME from $WASM_NAME $VERSION (admin $DEPLOYER until step 6, verifier $VERIFIER, manager ${MANAGER:-none})"
deployed="$(stellar registry deploy --contract-name "$REGISTRY_NAME/$CONTRACT_NAME" \
    --wasm-name "$REGISTRY_NAME/$WASM_NAME" --version "$VERSION" "${NET[@]}" -- \
    --admin "$DEPLOYER" --verifier "\"$VERIFIER\"" ${MANAGER_ARG[@]+"${MANAGER_ARG[@]}"})"
FACTORY="$(grep -oE 'C[A-Z2-7]{55}' <<<"$deployed" | tail -1)"
[[ "$FACTORY" =~ ^C[A-Z2-7]{55}$ ]] || die "deploy returned '$deployed'"
echo "  factory $FACTORY (wasm $RELEASE_HASH)" >&2

# From here on the factory exists: any failure names it and the step.
step=""
abandoned() {
    echo "error: factory $FACTORY was created, but the deploy stopped at: $step." >&2
    echo "       The steps after that one didn't run, and $REGISTRY_NAME/$CONTRACT_NAME now" >&2
    echo "       names it: finish them by hand (RUNBOOKS §2.2) before using it." >&2
}
trap abandoned ERR
fail() { echo "error: $*" >&2; false; }

step="check the address and the name"; note "$step"
[ "$FACTORY" = "$EXPECTED_FACTORY" ] || fail "deployed to $FACTORY, expected $EXPECTED_FACTORY"
named="$(stellar registry fetch-contract-id "$REGISTRY_NAME/$CONTRACT_NAME" "${NET[@]}" | tr -d '"' | tail -1)"
[ "$named" = "$FACTORY" ] || fail "$REGISTRY_NAME/$CONTRACT_NAME resolves to '$named'"

step="check the verifier pin, the manager, and the account hash"; note "$step"
pinned="$(stellar contract invoke --id "$FACTORY" "${NET[@]}" --send=no -- pinned_verifier | tr -d '"')"
[ "$pinned" = "$VERIFIER" ] || fail "pinned verifier reads back as '$pinned'"
manager="$(stellar contract invoke --id "$FACTORY" "${NET[@]}" --send=no -- manager | tr -d '"')"
[ "$manager" = "${MANAGER:-null}" ] || fail "manager reads back as '$manager'"
deploys="$(stellar contract invoke --id "$FACTORY" "${NET[@]}" --send=no -- account_wasm_hash | tr -d '"')"
[ "$deploys" = "$ACCOUNT_HASH" ] || fail "factory deploys $deploys, manifest says $ACCOUNT_HASH"

if [ "$FEE_BUDGET" != none ]; then
    step="pin the fee budget $FEE_BUDGET"; note "$step"
    stellar contract invoke --id "$FACTORY" "${NET[@]}" -- pin_fee_budget --fee_budget "$FEE_BUDGET" >/dev/null
fi
budget="$(stellar contract invoke --id "$FACTORY" "${NET[@]}" --send=no -- fee_budget | tr -d '"')"
[ "$budget" = "$FEE_BUDGET" ] || [ "$FEE_BUDGET:$budget" = none:null ] || fail "fee budget reads back as '$budget'"

if [ "$ADMIN" != "$DEPLOYER" ]; then
    step="hand the factory to $ADMIN"; note "$step"
    stellar contract invoke --id "$FACTORY" "${NET[@]}" -- set_admin --new_admin "$ADMIN" >/dev/null
fi
admin="$(stellar contract invoke --id "$FACTORY" "${NET[@]}" --send=no -- admin | tr -d '"')"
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
    --arg wasm "$RELEASE_HASH" \
    --arg registry "$REGISTRY_NAME" \
    --arg name "$CONTRACT_NAME" \
    --arg wasm_name "$WASM_NAME" \
    --arg version "$VERSION" \
    --arg account "$deploys" \
    --arg verifier "$pinned" \
    --arg manager "$MANAGER" \
    --arg budget "$budget" \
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
      fee_budget: (if $budget == "null" then null else $budget end), admin: $admin,
      source: {commit: $commit, dirty: $dirty, perch_commit: $perch},
      deployed_at: $at}' > "$RECORD" \
    || die "factory $FACTORY is deployed and checked, but writing $RECORD failed"

echo "$FACTORY"
