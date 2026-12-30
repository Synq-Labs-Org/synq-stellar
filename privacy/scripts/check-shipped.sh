#!/bin/bash
# The pool that ships: built with no features, no weakening inside, exactly the
# listed functions. Also refuses a default feature in either crate.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
"$ROOT/scripts/build-pool.sh" >/dev/null 2>&1 || { echo "build failed"; exit 1; }
WASM=$ROOT/target/pool-wasm/shipped/private_pool.wasm
STELLAR=${STELLAR:-stellar}
! grep -q weakened "$WASM" || { echo "FAIL: the shipped pool carries the weakened marker"; exit 1; }
! grep -E '^default *=' "$ROOT/contracts/private-pool/Cargo.toml" "$ROOT/circuit/Cargo.toml" || { echo "FAIL: a default feature"; exit 1; }
got=$(STELLAR_CONFIG_HOME=$ROOT/.tools/stellar "$STELLAR" contract info interface --wasm "$WASM" 2>/dev/null |
  grep -oE 'fn [a-z_]+' | awk '{print $2}' | sort | tr '\n' ' ')
want="__constructor config count is_spent keep_alive known_root note open_exit pay_in root set_pay_ins_paused swap total transact "
[ "$got" = "$want" ] || { echo "FAIL: functions are: $got"; exit 1; }
echo "shipped pool: no weakening, $(wc -c <"$WASM" | tr -d ' ') bytes, sha256 $(shasum -a 256 "$WASM" | cut -d' ' -f1)"
