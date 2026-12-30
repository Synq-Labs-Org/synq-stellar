#!/bin/sh
# Fetch the upstream DeFindex and Blend WASM from testnet and verify pinned SHA-256 hashes.
# DeFindex is GPL-3.0 (github.com/defindex-io/stellar-contracts); the binaries are fetched, not committed.
# Usage: tests/wasm/fetch-wasm.sh [stellar-binary]   (writes next to this script)
set -eu
S=${1:-stellar}
case "$S" in */*) S=$(cd "$(dirname "$S")" && pwd)/$(basename "$S") ;; esac
cd "$(dirname "$0")"
get() {
  "$S" contract fetch --rpc-url https://soroban-testnet.stellar.org \
    --network-passphrase "Test SDF Network ; September 2015" --wasm-hash "$2" -o "$1.wasm"
  echo "$2  $1.wasm" | shasum -a 256 -c -
}
get defindex_factory  baba1e5e12e7f83b49f6f2b6b17f7bc672e38c08dca74f77d66d569c522cfec8
get defindex_vault    f345228dca59c6605789620e9ec62ff4847a0927c33dac7581a955fe746016be
get blend_strategy    0b1f49e25e7863f06acbf5d18caf82c9ad4140a46521e209221a08aa8940a6a1
get pool              a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e
get pool_factory      31328050548831f63d2b72e37bcfd0bb7371b7907135755dbe09ed434d755ca9
get backstop          c1f4502a757e25c611f5a159bc1ab0eef64085adac6c68123dca66e87faffbc2
get emitter           438a5528cff17ede6fe515f095c43c5f15727af17d006971485e52462e7e7b89
get comet             8abc28913035c07411ed5d134e6bfeab4723d97ddd4d1a22a0605d35c94d1a36
get oracle            66c0b87b5eb481be594175d59e66ec9a9ac8945be0fec4e09f6c28bf7a1708be
