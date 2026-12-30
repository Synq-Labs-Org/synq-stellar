#!/usr/bin/env bash
# Deploys our own copy of Spectra Core (fae56aa0, BUSL-1.1) and the Sync Spectra venue to Stellar TESTNET and
# trades it. Testnet only. All order liquidity here is DEVELOPER-CONTROLLED: its rates are not market rates.
#
#   WASM=<build-upstream.sh wasm dir> VENUE_WASM=<sync_venue_spectra.wasm> SECRETS=<.secrets/spectra> \
#   testnet.sh accounts|core|market <short|long> <seconds>|trade <short|long>|redeem <short|long>
#
# State (public ids) goes to evidence/P10/deployment.json, every transaction hash to evidence/P10/txs.tsv. A failed
# or uncertain transaction stops the script: look up its hash before running a stage again.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../.." && pwd)
S=${STELLAR:-stellar}
: "${SECRETS:?}"
state=$repo/evidence/P10/deployment.json
txs=$repo/evidence/P10/txs.tsv
touch "$txs"
[ -s "$state" ] || echo '{}' >"$state"
eval "$(python3 -I -c 'import json,sys,shlex
for k,v in json.load(open(sys.argv[1])).items(): print(f"{k}={shlex.quote(str(v))}")' "$state")"

POOL=CAPBMXIQTICKWFPWFDJWMAKBXBPJZUKLNONQH3MLPLLBKQ643CYN5PRW
USDC=CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA
UNIT=10000000
ENGINE_FEE=10000000000000000       # 1% of the implied rate
CAP=100000000000000000             # venue discount rate and listing ceiling: 10% a year
OFFER_RATE=80000000000000000       # developer offer: 8%
BID_RATE=90000000000000000         # developer bid: 9%

st() { "$S" --config-dir "$SECRETS" "$@"; }
addr() { st keys address "$1" 2>/dev/null; }
save() {
  python3 -I -c 'import json,sys
p,k,v=sys.argv[1:]; d=json.load(open(p)); d[k]=v.strip(chr(34)); json.dump(d,open(p,"w"),indent=1)' "$state" "$1" "$2"
  eval "$1=\$2"
}
# Ledger of a transaction just submitted, noted beside its hash (4th column of txs.tsv).
ledger_of() { curl -sf https://soroban-testnet.stellar.org -H 'content-type: application/json' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getTransaction\",\"params\":{\"hash\":\"$1\"}}" \
  | grep -oE '"ledger":[0-9]+' | grep -oE '[0-9]+' || true; }

# send <label> <cli args...>: runs a state-changing command, records every hash it signed, prints stdout.
send() {
  local label=$1 err out rc=0
  shift
  err=$(mktemp)
  out=$(st "$@" 2>"$err") || rc=$?
  local h
  for h in $(grep -oE 'Signing transaction: [0-9a-f]{64}' "$err" | awk '{print $3}'); do
    printf '%s\t%s\t%s\t%s\n' "$label" "$h" "$([ $rc = 0 ] && echo ok || echo FAILED)" "$(ledger_of "$h")" >>"$txs"
  done
  if [ $rc != 0 ]; then
    echo "FAILED $label" >&2
    grep -v -E 'dotenv|settings|⚠' "$err" | head -40 >&2
    rm -f "$err"
    return $rc
  fi
  rm -f "$err"
  printf '%s' "$out"
}
inv() { # <label> <source> <contract> -- fn args
  local label=$1 source=$2 id=$3
  shift 3
  send "$label" contract invoke --id "$id" --source-account "$source" --network testnet --send=yes "$@"
}
view() { # <contract> fn args
  local id=$1
  shift
  st contract invoke --id "$id" --source-account deployer --network testnet --send=no -- "$@" 2>/dev/null
}
bare() { view "$@" | tr -d '"'; }
bal() { if [ "$1" = "$USDC" ]; then bare "$1" balance --id "$2"; else bare "$1" balance --account "$2"; fi; }
now_ledger() { curl -sf https://soroban-testnet.stellar.org -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getLatestLedger"}' | grep -oE '"sequence":[0-9]+' | grep -oE '[0-9]+'; }

order() { # <salt> <expiry> <type> <pt> <maker> <amount> <rate>
  printf '{"salt":%s,"expiry":%s,"order_type":"%s","pt":"%s","maker":"%s","receiver":"%s","making_amount":"%s","implied_rate":"%s","maker_token_type":"Ibt","fail_safe_rate":"0"}' \
    "$1" "$2" "$3" "$4" "$5" "$5" "$6" "$7"
}

core() {
  : "${WASM:?}" "${VENUE_WASM:?}"
  local admin name var
  admin=$(addr deployer)
  for name in registry factory limit_order_engine blend_fungible_vault_wrapper principal_token yield_token venue; do
    var=HASH_$name
    [ -n "${!var:-}" ] && continue
    local file=$WASM/$name.wasm
    [ "$name" = venue ] && file=$VENUE_WASM
    save "$var" "$(send "upload:$name" contract upload --wasm "$file" --source-account deployer --network testnet)"
    [ "${!var}" = "$(shasum -a 256 "$file" | cut -d' ' -f1)" ]
  done
  deploy() { send "deploy:$1" contract deploy --wasm-hash "$2" --source-account deployer --network testnet -- "${@:3}"; }
  # Constructors run inside the creating transaction, so no one else can initialise these.
  [ -n "${REGISTRY:-}" ] || save REGISTRY "$(deploy registry "$HASH_registry" --admin "$admin")"
  [ -n "${FACTORY:-}" ] || save FACTORY "$(deploy factory "$HASH_factory" --admin "$admin" --registry "$REGISTRY")"
  [ -n "${ENGINE:-}" ] || save ENGINE "$(deploy engine "$HASH_limit_order_engine" --admin "$admin" \
    --fee_collector "$admin" --fee_rate "$ENGINE_FEE" --registry "$REGISTRY")"
  inv registry:grant_factory deployer "$REGISTRY" -- grant_role --caller "$admin" --account "$FACTORY" --role FACTORY
  inv registry:pt_hash deployer "$REGISTRY" -- set_pt_wasm_hash --caller "$admin" --hash "$HASH_principal_token"
  inv registry:yt_hash deployer "$REGISTRY" -- set_yt_wasm_hash --caller "$admin" --hash "$HASH_yield_token"
  inv registry:factory deployer "$REGISTRY" -- set_factory --caller "$admin" --new_factory "$FACTORY"
  inv registry:fee_collector deployer "$REGISTRY" -- set_fee_collector --caller "$admin" --new_collector "$admin"
  inv registry:engine deployer "$REGISTRY" -- set_limit_order_engine --caller "$admin" --new_loe "$ENGINE"
  [ -n "${WRAPPER:-}" ] || save WRAPPER "$(deploy wrapper "$HASH_blend_fungible_vault_wrapper" \
    --pool "$POOL" --asset "$USDC" --admin "$admin")"
  # The PT refuses an empty wrapper.
  inv wrapper:seed_deposit deployer "$WRAPPER" -- deposit --assets $UNIT --receiver "$admin" --from "$admin" --operator "$admin"
}

market() { # <short|long> <seconds>
  local k=$1 admin var
  admin=$(addr deployer)
  var=PT_$k
  [ -n "${!var:-}" ] || save "$var" "$(inv "$k:deploy_pt" deployer "$FACTORY" -- deploy_pt --caller "$admin" \
    --ibt "$WRAPPER" --duration "$2" | tr -d '"')"
  local pt=${!var}
  save "YT_$k" "$(bare "$pt" get_yt)"
  save "MATURITY_$k" "$(bare "$pt" maturity)"
  local m="MATURITY_$k"
  local setup
  setup=$(printf '{"registry":"%s","engine":"%s","wrapper":"%s","receipt_hash":"%s","engine_hash":"%s","wrapper_hash":"%s","maturity":%s,"max_implied_rate":"%s","min_order":"%s"}' \
    "$REGISTRY" "$ENGINE" "$WRAPPER" "$HASH_principal_token" "$HASH_limit_order_engine" \
    "$HASH_blend_fungible_vault_wrapper" "${!m}" "$CAP" $UNIT)
  # The venue's "vault" here is a developer account, not the Sync group vault.
  save "VENUE_$k" "$(send "$k:deploy_venue" contract deploy --wasm-hash "$HASH_venue" --source-account deployer \
    --network testnet -- --vault "$(addr trader)" --base "$USDC" --receipt "$pt" --setup "$setup")"
}

trade() { # <short|long>
  local k=$1 seller buyer trader live var
  seller=$(addr seller) buyer=$(addr buyer) trader=$(addr trader)
  var=PT_$k; local pt=${!var}
  var=YT_$k; local yt=${!var}
  var=VENUE_$k; local venue=${!var}
  var=MATURITY_$k; local maturity=${!var}
  live=$(($(now_ledger) + 600000))
  local salt
  salt=$(date +%s)

  # Developer seller: PT and YT from USDC, keeps the YT, offers PT.
  inv "$k:seller_approve_usdc" seller "$USDC" -- approve --from "$seller" --spender "$pt" --amount $((40 * UNIT)) --live_until_ledger $live
  inv "$k:seller_deposit" seller "$pt" -- deposit --caller "$seller" --assets $((40 * UNIT)) --pt_receiver "$seller" --yt_receiver "$seller"
  inv "$k:seller_approve_pt" seller "$pt" -- approve --owner "$seller" --spender "$ENGINE" --amount $((39 * UNIT)) --live_until_ledger $live
  local offer
  offer=$(order "$salt" "$maturity" PtForIbt "$pt" "$seller" $((39 * UNIT)) "$OFFER_RATE")
  inv "$k:register_offer" seller "$ENGINE" -- register_order --order "$offer"
  inv "$k:post_offer" seller "$venue" -- post_order --order "$offer"

  # Developer buyer: wrapper shares, bids for PT.
  inv "$k:buyer_wrap" buyer "$WRAPPER" -- deposit --assets $((40 * UNIT)) --receiver "$buyer" --from "$buyer" --operator "$buyer"
  inv "$k:buyer_approve" buyer "$WRAPPER" -- approve --owner "$buyer" --spender "$ENGINE" --amount $((30 * UNIT)) --live_until_ledger $live
  local bid
  bid=$(order $((salt + 1)) "$maturity" IbtForPt "$pt" "$buyer" $((30 * UNIT)) "$BID_RATE")
  inv "$k:register_bid" buyer "$ENGINE" -- register_order --order "$bid"
  inv "$k:post_bid" buyer "$venue" -- post_order --order "$bid"

  execute "$k"
}

execute() { # <short|long>: buy through the venue with the listed orders, then sell half back early
  local k=$1 trader var
  trader=$(addr trader)
  var=PT_$k; local pt=${!var}
  var=VENUE_$k; local venue=${!var}
  snapshot "$k:before_enter"
  inv "$k:enter" trader "$venue" -- enter --amount $((20 * UNIT)) | { read -r r || true; echo "enter returned $r"; }
  snapshot "$k:after_enter"
  local held
  held=$(bal "$pt" "$trader")
  echo "value=$(bare "$venue" value --receipt_amount "$held") max_exit=$(bare "$venue" max_exit --receipt_amount "$held")"
  inv "$k:exit_early" trader "$venue" -- exit --receipt_amount $((held / 2)) | { read -r r || true; echo "exit returned $r"; }
  snapshot "$k:after_exit"
}

snapshot() {
  local k=${1%%:*} var trader venue
  var=PT_$k; local pt=${!var}
  var=YT_$k; local yt=${!var}
  var=VENUE_$k; venue=${!var}
  trader=$(addr trader)
  local line="$1 ledger=$(now_ledger) trader_usdc=$(bal "$USDC" "$trader") trader_pt=$(bal "$pt" "$trader")"
  line="$line trader_yt=$(bare "$yt" actual_balance_of --account "$trader") venue_usdc=$(bal "$USDC" "$venue")"
  line="$line venue_pt=$(bal "$pt" "$venue") venue_wrapper=$(bal "$WRAPPER" "$venue")"
  line="$line seller_pt=$(bal "$pt" "$(addr seller)") seller_wrapper=$(bal "$WRAPPER" "$(addr seller)")"
  line="$line buyer_pt=$(bal "$pt" "$(addr buyer)") buyer_wrapper=$(bal "$WRAPPER" "$(addr buyer)")"
  line="$line engine_fee_wrapper=$(bal "$WRAPPER" "$(addr deployer)") trader_wrapper=$(bal "$WRAPPER" "$trader")"
  echo "$line" | tee -a "$repo/evidence/P10/balances.log"
}

redeem() { # <short|long>, after maturity
  local k=$1 trader var
  trader=$(addr trader)
  var=PT_$k; local pt=${!var}
  var=VENUE_$k; local venue=${!var}
  local held
  held=$(bal "$pt" "$trader")
  snapshot "$k:before_redeem"
  echo "value=$(bare "$venue" value --receipt_amount "$held") max_exit=$(bare "$venue" max_exit --receipt_amount "$held")"
  inv "$k:redeem_at_maturity" trader "$venue" -- exit --receipt_amount "$held" | { read -r r || true; echo "redeem returned $r"; }
  snapshot "$k:after_redeem"
}

"$@"
