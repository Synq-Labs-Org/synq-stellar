#!/bin/sh
# Build the TEST-ONLY vault owner (contracts/venue-defindex/examples/test_vault_owner.rs) to wasm. Cargo cannot
# build it as an example because the crate's dev-dependencies enable testutils, so it is built as its own crate
# in a scratch directory. Usage: build-test-owner.sh <stellar-binary> <out-dir>
set -eu
S=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
mkdir -p "$2"
OUT=$(cd "$2" && pwd)
CONTRACTS=$(cd "$(dirname "$0")/../../../contracts" && pwd)
W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT
cat > "$W/Cargo.toml" <<EOT
[package]
name = "test-vault-owner"
version = "0.1.0"
edition = "2021"
publish = false

[lib]
crate-type = ["cdylib"]
path = "$CONTRACTS/venue-defindex/examples/test_vault_owner.rs"

[dependencies]
soroban-sdk = "=30.1.0"
sync-common = { path = "$CONTRACTS/common" }

[profile.release]
opt-level = "z"
overflow-checks = true
lto = true
panic = "abort"
codegen-units = 1
strip = "symbols"

[workspace]
EOT
cp "$CONTRACTS/Cargo.lock" "$CONTRACTS/rust-toolchain.toml" "$W/"
(cd "$W" && CARGO_BUILD_JOBS=2 "$S" contract build --out-dir "$OUT")
