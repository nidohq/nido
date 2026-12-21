#!/usr/bin/env bash
#
# Publish a nido-factory release to the network's `nido` registry
# (root -> nido), authored by the Nido author smart account and signed with
# that account's admin key (RUNBOOKS §2.2 "Publishing nido-factory").
#
#   1. Get the wasm. By default the attested release asset
#      nido-factory_v<VERSION>.wasm of tag nido-factory-v<VERSION>: download
#      it, `gh attestation verify` it against the reusable build workflow, and
#      check its sha256 is the release's asset digest. `--wasm <file>`
#      publishes a file instead (its sha256 is printed for comparison; nothing
#      vouches for it). Either way the wasm must carry the account hash Perch's
#      manifest names (`perch-account`), the hash the factory deploys.
#   2. Read the author's admin rule back from the chain and check it: rule
#      ADMIN_RULE_ID is `admin-registry`, scoped to this registry, with one
#      External signer through the expected ed25519 verifier. Its ed25519 key's
#      G… account pays.
#   3. Preflight `fetch_hash(nido-factory, VERSION)`: the same hash already
#      published is a no-op; another hash refuses; registry #1/#2 (nothing
#      published there yet) proceeds.
#   4. Publish. With --plan: simulate the `publish` call unsigned (the
#      registry records the author's authorization without running its
#      __check_auth, so the fee is a lower bound), print the fee, submit
#      nothing; with PERCH_CI_KEY also set, `perch-deploy publish --dry-run`
#      simulates it again with the signed authorization. Without --plan:
#      `perch-deploy publish`, which signs the author's authorization with
#      PERCH_CI_KEY under ADMIN_RULE_ID through the verifier and writes a
#      publish receipt, then read `fetch_hash` back.
#
# The version is always explicit: the registry records VERSION, not the wasm's
# `binver` meta (0.2.0's asset has none).
#
# Prints one JSON line on stdout: {network, registry, author, wasm_name,
# version, sha256, source, status, receipt, txs: [{op, fee_stroops}]}.
#
# Usage:
#   scripts/publish-factory.sh <testnet|mainnet> --version <x.y.z> [--plan] [--wasm <file>]
#
# Env:
#   PERCH_CI_KEY   The author's admin key (S… seed), for a real publish. Read
#                  from the environment only; when unset on a terminal the
#                  script prompts for it without echo. Never pass it as an
#                  argument.
#   PERCH_DEPLOY   perch-deploy binary (default: build vendor/perch's).
#   RPC_URL / STELLAR_RPC_URL
#                  Endpoint (default: the Perch manifest's rpc_url, through
#                  scripts/stellar-rpc.sh).
#   RECEIPT        Where the publish receipt goes
#                  (default: nido-factory-v<VERSION>-<network>-publish-receipt.json).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=scripts/stellar-rpc.sh
source "$ROOT/scripts/stellar-rpc.sh"

log() { printf '\033[1;34m→\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

NETWORK="${1:-}"
[ $# -gt 0 ] && shift
VERSION="" PLAN=false WASM=""
while [ $# -gt 0 ]; do
    case "$1" in
        --version) VERSION="${2:-}"; shift 2 ;;
        --plan) PLAN=true; shift ;;
        --wasm) WASM="${2:-}"; shift 2 ;;
        -h|--help) awk 'NR>1 && /^#/{sub(/^# ?/,""); print; next} NR>1{exit}' "$0"; exit 0 ;;
        *) die "unknown option: $1" ;;
    esac
done

WASM_NAME=nido-factory
ADMIN_RULE_ID=2
REPO=nidohq/nido
SIGNER_WORKFLOW=stellar-registry/actions/.github/workflows/contract-release.yml
# The authors' admin key on both networks (perch-bootstrap's --admin-key). The
# rule read back from the chain must name it; its account pays the publish.
ADMIN_G=GAMPJROHOAW662FINQ4XQOY2ULX5IEGYXCI4SMZYE75EHQBR6PSTJG3M
case "$NETWORK" in
    testnet)
        REGISTRY=CDTMMWLBD2F4OCQXTJYNVUFXOWGAPA3OQBZPPZUINN7VITCKOAVXRG4T
        AUTHOR=CA5XA53MUPHG44ABIGU5F6RG6Y3RCWYO4H6WZHXKMRM7ZL7IGF6LIXCY
        ADMIN_VERIFIER=CBV6XVWKCCQ6QKRB4VKSKKRSNUVPBFWKSBMKDLPXEMKTYH5CJ3N52264 ;;
    mainnet)
        REGISTRY=CDPA3SYNH3V46LYCFM4ORMOUK42AY2N7V7GHPPMQUXCTNWVY2DH4Y5RQ
        AUTHOR=CAYA6GYN4W2IKNYTUNDVJJNATHJL4NO2OYI2ZWTZGAOL6OEDJHZY2XGP
        ADMIN_VERIFIER=CBOMBLOC5AB7YEHCEVMRFUFXV6UBEOP6IZJKA2PIWV32N3SSGS35AS6P ;;
    *) die "usage: $0 <testnet|mainnet> --version <x.y.z> [--plan] [--wasm <file>]" ;;
esac
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "--version x.y.z is required (got '$VERSION')"

MANIFEST="$ROOT/vendor/perch/deployments/$NETWORK.json"
[ -f "$MANIFEST" ] || die "$MANIFEST is missing: git submodule update --init"
m() { jq -r "$1" "$MANIFEST"; }
PASSPHRASE="$(m .network_passphrase)"
ACCOUNT_HASH="$(m '.contracts["perch-account"].sha256')"
[[ "$ACCOUNT_HASH" =~ ^[0-9a-f]{64}$ ]] || die "$MANIFEST has no perch-account hash"

rpc_select "$(m .rpc_url)" "$PASSPHRASE" || die "no usable RPC endpoint for $NETWORK"
RPC="$(rpc_url)"
NET=(--rpc-url "$RPC" --network-passphrase "$PASSPHRASE")

TMP="$(mktemp -d)"
# Keep stellar-rpc.sh's own cleanup: one EXIT trap removes both.
trap 'rm -rf "$TMP"; rm -f "${_rpc_state:-}"' EXIT

# 1. The wasm.
if [ -n "$WASM" ]; then
    [ -s "$WASM" ] || die "--wasm '$WASM' is missing or empty"
    SOURCE="file $WASM"
    log "wasm: $WASM (not attested; compare its sha256 with a reproduced build)"
else
    TAG="$WASM_NAME-v$VERSION"
    ASSET="${WASM_NAME}_v$VERSION.wasm"
    log "wasm: release $TAG asset $ASSET"
    gh release download "$TAG" --repo "$REPO" --pattern "$ASSET" --dir "$TMP" >/dev/null \
        || die "could not download $ASSET from release $TAG"
    WASM="$TMP/$ASSET"
    gh attestation verify "$WASM" --repo "$REPO" --signer-workflow "$SIGNER_WORKFLOW" >/dev/null \
        || die "$ASSET has no build attestation from $SIGNER_WORKFLOW"
    digest="$(gh api "repos/$REPO/releases/tags/$TAG" --jq ".assets[] | select(.name == \"$ASSET\") | .digest")"
    [ "$digest" = "sha256:$(sha256 "$WASM")" ] || die "$ASSET hashes to $(sha256 "$WASM"), the release says '$digest'"
    SOURCE="release $TAG (attested)"
fi
HASH="$(sha256 "$WASM")"
od -An -v -tx1 "$WASM" | tr -d ' \n' | grep -q "$ACCOUNT_HASH" \
    || die "the wasm does not carry the manifest's perch-account $ACCOUNT_HASH"
log "  sha256 $HASH, deploys perch-account $ACCOUNT_HASH"

# 2. The author's admin rule.
read_view() { # contract fn args...
    local id="$1"; shift
    stellar contract invoke --id "$id" "${NET[@]}" --source-account "$SIM_SOURCE" --send=no -- "$@"
}
# A simulation needs an existing source account; nothing is signed with it.
SIM_SOURCE="$ADMIN_G"
rule="$(read_view "$AUTHOR" get_context_rule --context_rule_id "$ADMIN_RULE_ID")" \
    || die "could not read $AUTHOR's rule $ADMIN_RULE_ID"
jq -e --arg reg "$REGISTRY" --arg ver "$ADMIN_VERIFIER" '
    .name == "admin-registry" and .context_type.CallContract == $reg
    and (.signers | length) == 1 and .signers[0].External[0] == $ver' <<<"$rule" >/dev/null \
    || die "$AUTHOR's rule $ADMIN_RULE_ID is not admin-registry on $REGISTRY through $ADMIN_VERIFIER: $rule"
ADMIN_KEY_HEX="$(jq -r '.signers[0].External[1]' <<<"$rule")"
[[ "$ADMIN_KEY_HEX" =~ ^[0-9a-f]{64}$ ]] || die "rule $ADMIN_RULE_ID's signer key is not an ed25519 key: $ADMIN_KEY_HEX"
RULE_G="$(python3 -I -c '
import base64, sys
def crc16(d):
    c = 0
    for b in d:
        c ^= b << 8
        for _ in range(8):
            c = ((c << 1) ^ 0x1021) if c & 0x8000 else c << 1
            c &= 0xffff
    return c
raw = bytes([6 << 3]) + bytes.fromhex(sys.argv[1])
print(base64.b32encode(raw + crc16(raw).to_bytes(2, "little")).decode())' "$ADMIN_KEY_HEX")"
[ "$RULE_G" = "$ADMIN_G" ] || die "rule $ADMIN_RULE_ID's key is $RULE_G, expected $ADMIN_G"
log "author $AUTHOR: rule $ADMIN_RULE_ID admin-registry, key $ADMIN_G through $ADMIN_VERIFIER (that account pays)"

# 3. Preflight.
STATUS="" TXS='[]' RECEIPT="${RECEIPT:-$WASM_NAME-v$VERSION-$NETWORK-publish-receipt.json}"
if onchain="$(read_view "$REGISTRY" fetch_hash --wasm_name "$WASM_NAME" --version "\"$VERSION\"" 2>"$TMP/preflight.err")"; then
    onchain="${onchain//\"/}"
    [ "$onchain" = "$HASH" ] || die "$WASM_NAME $VERSION is already published with hash $onchain, not $HASH"
    log "$WASM_NAME $VERSION is already published with this hash: nothing to do"
    STATUS="already published"
elif ! grep -qE 'Error\(Contract, #(1|2)\)' "$TMP/preflight.err"; then
    cat "$TMP/preflight.err" >&2
    die "$WASM_NAME $VERSION: unexpected preflight failure"
fi

perch_deploy() {
    local pd="${PERCH_DEPLOY:-}"
    if [ -z "$pd" ]; then
        log "build perch-deploy (vendor/perch)"
        cargo build -q --release --manifest-path "$ROOT/vendor/perch/Cargo.toml" -p perch-deploy >&2
        pd="$ROOT/vendor/perch/target/release/perch-deploy"
    fi
    "$pd" "${NET[@]}" publish --wasm "$WASM" --wasm-name "$WASM_NAME" --binver "$VERSION" \
        --registry "$REGISTRY" --author "$AUTHOR" --verifier "$ADMIN_VERIFIER" \
        --rule-id "$ADMIN_RULE_ID" --receipt "$RECEIPT" "$@" >&2
}

# 4. Publish.
if [ -z "$STATUS" ]; then
    if $PLAN; then
        env_xdr="$(stellar contract invoke --build-only --id "$REGISTRY" "${NET[@]}" --source-account "$ADMIN_G" -- \
            publish --wasm_name "$WASM_NAME" --author "$AUTHOR" --wasm-file-path "$WASM" --version "\"$VERSION\"")" \
            || die "could not build the publish transaction"
        fee="$(stellar tx simulate --source-account "$ADMIN_G" "${NET[@]}" <<<"$env_xdr" \
            | stellar tx decode --output json | jq -r '.tx.tx.fee')" || die "the publish simulation failed"
        log "would send publish $WASM_NAME $VERSION: fee $fee stroops (a lower bound: the author's __check_auth isn't run)"
        TXS="$(jq -c --argjson fee "$fee" '. + [{op: "publish", fee_stroops: $fee}]' <<<"$TXS")"
        if [ -n "${PERCH_CI_KEY:-}" ]; then
            log "PERCH_CI_KEY is set: simulate again with the signed authorization"
            perch_deploy --dry-run
        fi
        STATUS="would publish"
    else
        if [ -z "${PERCH_CI_KEY:-}" ]; then
            [ -t 0 ] || die "PERCH_CI_KEY (the author's admin key, $ADMIN_G) is not set"
            read -rs -p "S… seed of $ADMIN_G (not echoed): " PERCH_CI_KEY; echo >&2
            [ -n "$PERCH_CI_KEY" ] || die "no key given"
        fi
        export PERCH_CI_KEY
        log "publish $WASM_NAME $VERSION as $AUTHOR, signed under rule $ADMIN_RULE_ID"
        perch_deploy
        unset PERCH_CI_KEY
        onchain="$(read_view "$REGISTRY" fetch_hash --wasm_name "$WASM_NAME" --version "\"$VERSION\"" | tr -d '"')"
        [ "$onchain" = "$HASH" ] || die "$WASM_NAME $VERSION reads back as $onchain, not $HASH"
        TXS='[{"op":"publish"}]'
        STATUS="published"
        log "published; receipt $RECEIPT"
    fi
fi

jq -cn --arg network "$NETWORK" --arg registry "$REGISTRY" --arg author "$AUTHOR" \
    --arg wasm_name "$WASM_NAME" --arg version "$VERSION" --arg sha256 "$HASH" \
    --arg source "$SOURCE" --arg status "$STATUS" --argjson txs "$TXS" \
    --arg receipt "$([ "$STATUS" = published ] && echo "$RECEIPT" || true)" \
    '{network: $network, registry: $registry, author: $author, wasm_name: $wasm_name,
      version: $version, sha256: $sha256, source: $source, status: $status,
      receipt: (if $receipt == "" then null else $receipt end), txs: $txs}'
