#!/bin/bash
# Builds the prover WASM and its JavaScript into privacy/artifacts.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
VERSION=0.2.131
DIR=$ROOT/.tools/wasm-bindgen-$VERSION-aarch64-apple-darwin
if [ ! -x "$DIR/wasm-bindgen" ]; then
  mkdir -p "$ROOT/.tools"
  curl -sSL https://github.com/wasm-bindgen/wasm-bindgen/releases/download/$VERSION/wasm-bindgen-$VERSION-aarch64-apple-darwin.tar.gz -o "$ROOT/.tools/wb.tgz"
  echo "b3aa94863df5fda275ba85dd57b3efbe594adf3112d2c21b869d6621da964c0a  $ROOT/.tools/wb.tgz" | shasum -a 256 -c -
  tar xzf "$ROOT/.tools/wb.tgz" -C "$ROOT/.tools"
fi
# Keep folder names of this machine out of the binary.
export RUSTFLAGS="--remap-path-prefix=$HOME=/build"
(cd "$ROOT/prover" && CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-4} cargo build --locked --release --target wasm32-unknown-unknown)
"$DIR/wasm-bindgen" --target web --out-dir "$ROOT/artifacts" --out-name private_prover \
  "$ROOT/prover/target/wasm32-unknown-unknown/release/private_prover.wasm"
