#!/bin/sh
# Builds with the contracts' own toolchain and locked versions. Set CARGO_TARGET_DIR to keep the build out of the tree.
set -e
cd "$(dirname "$0")"
cp ../../../../contracts/Cargo.lock Cargo.lock
RUSTUP_TOOLCHAIN=1.100.0 cargo test --offline -j 2 "$@"
