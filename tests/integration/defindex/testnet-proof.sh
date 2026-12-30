#!/bin/sh
# TESTNET_LIVE: deposit and withdraw Circle test USDC through the DeFindex venue with the TEST-ONLY vault owner.
# This is NOT a run through the Sync group vault. It sends transactions; run it once, and after any uncertain
# result look the hash up before doing anything else.
# Usage: STELLAR=<cli> SECRETS=<config-dir> testnet-proof.sh <out.jsonl>
set -eu
export STELLAR_RPC_URL=https://soroban-testnet.stellar.org
export STELLAR_NETWORK_PASSPHRASE="Test SDF Network ; September 2015"
OUT=$1
U=CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA
DF=CAKIBBXB3I2YEZJJ32BLTMEPIPENHKB3QXT4RB4OT43MBYFJASESD4EH
ST=CC3HW5R3ENDI3JTUOIGOHQOOQ3C7JZZX3CCQCUTEJL5XZT2FJ7UEHKNX
OW=CAVTQAGNZ4RPPHEAAFZHSZJEBI36NMKMIN2AZ73C2WQXBBGECTS7CMUP
V=CA7SI4P5IAK4J6RRLWD3JOQ6FYX2EYOXELCAZNDYSFSHZ4UXQ6O2FX7W
ERR=$(mktemp)
trap 'rm -f "$ERR"' EXIT
addr() { "$STELLAR" keys address "$1" --config-dir "$SECRETS" 2>/dev/null; }
D=$(addr deployer)
M=$(addr manager)
view() {
  id=$1; shift
  "$STELLAR" contract invoke --id "$id" --config-dir "$SECRETS" --source-account deployer --send no -- "$@" 2>/dev/null
}
snap() {
  shares=$(view $DF balance --id $OW | tr -d '"')
  value=0; max=0
  if [ "$shares" != 0 ]; then
    value=$(view $V value --receipt_amount "$shares" | tr -d '"')
    max=$(view $V max_exit --receipt_amount "$shares" | tr -d '"')
  fi
  printf '{"snapshot":"%s","at":"%s","owner_usdc":%s,"owner_shares":"%s","value":"%s","max_exit":"%s","venue_usdc":%s,"venue_shares":%s,"external_idle_usdc":%s,"manager_usdc":%s,"total_supply":%s,"managed":%s,"strategy_gross":%s}\n' \
    "$1" "$(date -u +%FT%TZ)" "$(view $U balance --id $OW)" "$shares" "$value" "$max" "$(view $U balance --id $V)" \
    "$(view $DF balance --id $V)" "$(view $U balance --id $DF)" "$(view $U balance --id "$M" || echo null)" "$(view $DF total_supply)" \
    "$(view $DF fetch_total_managed_funds)" "$(view $ST balance --from $DF)" >>"$OUT"
}
send() {
  step=$1; src=$2; id=$3; shift 3
  if ! result=$("$STELLAR" contract invoke --id "$id" --config-dir "$SECRETS" --source-account "$src" --send yes -- "$@" 2>"$ERR"); then
    grep -E 'Signing transaction|error' "$ERR" >&2; exit 1
  fi
  hash=$(sed -n 's/.*Signing transaction: \([0-9a-f]*\).*/\1/p' "$ERR" | tail -1)
  printf '{"tx":"%s","hash":"%s","result":%s}\n' "$step" "$hash" "${result:-null}" >>"$OUT"
  echo "$step $hash $result"
}
snap start
send fund-owner deployer $U transfer --from "$D" --to $OW --amount 200000000
snap funded
send enter-1 deployer $OW enter --venue $V --amount 100000000
snap after-enter-1
send enter-2 deployer $OW enter --venue $V --amount 50000000
snap after-enter-2
half=$(($(view $DF balance --id $OW | tr -d '"') / 2))
send exit-partial deployer $OW exit --venue $V --receipt_amount $half
snap after-exit-partial
send exit-rest deployer $OW exit --venue $V --receipt_amount "$(view $DF balance --id $OW | tr -d '"')"
snap after-exit-rest
send sweep-back deployer $OW sweep --token $U --to "$D" --amount "$(view $U balance --id $OW | tr -d '"')"
snap end
