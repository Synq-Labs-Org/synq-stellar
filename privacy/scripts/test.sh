#!/bin/bash
# Everything: the shipped pool, the circuit, the pool with real proofs, the
# prover in Node, then every protection removed in turn.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
export CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-4}
cd "$ROOT"
scripts/check-shipped.sh
cargo test --locked -q -p private-circuit
cargo test --locked -q -p private-tests
[ -f artifacts/transact.pk ] || cargo run --locked -q --release -p private-setup -- artifacts
scripts/build-prover.sh
cp target/pool-wasm/shipped/private_pool.wasm artifacts/
node scripts/manifest.mjs
node scripts/smoke.mjs
scripts/check-removed.sh
