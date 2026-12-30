#!/bin/sh
# Fetch the upstream Soroswap WASM from testnet and verify pinned SHA-256 hashes
# (soroswap/core@2adfed2e public/testnet.contracts.json). Usage: testdata/fetch-wasm.sh [stellar-binary]
set -eu
S=${1:-stellar}
case "$S" in */*) S=$(cd "$(dirname "$S")" && pwd)/$(basename "$S") ;; esac
cd "$(dirname "$0")"
get() {
  "$S" contract fetch --rpc-url https://soroban-testnet.stellar.org \
    --network-passphrase "Test SDF Network ; September 2015" --id "$2" -o "$1.wasm"
  echo "$3  $1.wasm" | shasum -a 256 -c -
}
get router  CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD 4b95bbf9caec2c6e00c786f53c5f392c2fcdb8435ac0a862ab5e0645eb65824c
get factory CDP3HMUH6SMS3S7NPGNDJLULCOXXEPSHY4JKUKMBNQMATHDHWXRRJTBY 86285a9234d3f0d687eaf88efe8d5d72172b38c9a86624c9934c0cbf2aff2993
get pair    CCBX3NZTCQLQFSPG7HBOKL4P2RVPOPVFHDNRTOSCCJWBTPL2GHEH7RQS 8447525edd62f72ffaf52136358034657ea0511a8fec1cd0ebde649f86cca464
