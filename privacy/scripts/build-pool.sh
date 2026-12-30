#!/bin/bash
# Builds the pool WASM. With no argument: the one that ships, no features.
# With a feature name: a deliberately weakened build for the tests.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
STELLAR=${STELLAR:-stellar}
export STELLAR_CONFIG_HOME=$ROOT/.tools/stellar CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-4}
NAME=${1:-shipped}
FEATURES=()
[ "$NAME" = shipped ] || FEATURES=(--features "$NAME")
(cd "$ROOT" && "$STELLAR" contract build --locked --package private-pool ${FEATURES[@]+"${FEATURES[@]}"} \
  --out-dir "$ROOT/target/pool-wasm/$NAME")
