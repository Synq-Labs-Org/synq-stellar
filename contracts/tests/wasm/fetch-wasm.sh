#!/bin/sh
# Fetch the upstream Blend, smart account and passkey verifier WASM from testnet and verify pinned SHA-256 hashes.
# Usage: tests/wasm/fetch-wasm.sh [stellar-binary]   (writes next to this script)
set -eu
S=${1:-stellar}
case "$S" in */*) S=$(cd "$(dirname "$S")" && pwd)/$(basename "$S") ;; esac
cd "$(dirname "$0")"
get() {
  "$S" contract fetch --rpc-url https://soroban-testnet.stellar.org \
    --network-passphrase "Test SDF Network ; September 2015" --id "$2" -o "$1.wasm"
  echo "$3  $1.wasm" | shasum -a 256 -c -
}
get pool         CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e
get pool_factory CDV6RX4CGPCOKGTBFS52V3LMWQGZN3LCQTXF5RVPOOCG4XVMHXQ4NTF6 31328050548831f63d2b72e37bcfd0bb7371b7907135755dbe09ed434d755ca9
get backstop     CBDVWXT433PRVTUNM56C3JREF3HIZHRBA64NB2C3B2UNCKIS65ZYCLZA c1f4502a757e25c611f5a159bc1ab0eef64085adac6c68123dca66e87faffbc2
get emitter      CC3WJVJINN4E3LPMNTWKK7LQZLYDQMZHZA7EZGXATPHHBPKNZRIO3KZ6 438a5528cff17ede6fe515f095c43c5f15727af17d006971485e52462e7e7b89
get comet        CA5UTUUPHYL5K22UBRUVC37EARZUGYOSGK3IKIXG2JLCC5ZZLI4BDWDM 8abc28913035c07411ed5d134e6bfeab4723d97ddd4d1a22a0605d35c94d1a36
get oracle       CAZOKR2Y5E2OSWSIBRVZMJ47RUTQPIGVWSAQ2UISGAVC46XKPGDG5PKI 66c0b87b5eb481be594175d59e66ec9a9ac8945be0fec4e09f6c28bf7a1708be
get verifier     CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F e63a030d0f1a1481e36059a4837c433083b33e704c1f9625b7314795b6d72b76
# The member account is fetched by its code hash (packages/identity/src/config.ts).
"$S" contract fetch --rpc-url https://soroban-testnet.stellar.org \
  --network-passphrase "Test SDF Network ; September 2015" \
  --wasm-hash c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1 -o account.wasm
echo "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1  account.wasm" | shasum -a 256 -c -
