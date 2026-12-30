#!/usr/bin/env bash
# Fetches Spectra Core at the one approved commit, builds it and checks the WASM hashes. Source and WASM stay
# outside this repository. Licence: BUSL-1.1 (kept beside the sources and beside the WASM); testnet and local
# testing only.
# Usage: build-upstream.sh <work-dir outside the repository> [stellar-binary]
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=${1:?work directory}
stellar=${2:-stellar}
case "$stellar" in */*) stellar=$(cd "$(dirname "$stellar")" && pwd)/$(basename "$stellar") ;; esac
commit=fae56aa0c4ad6d990be2af6783c748db0e8f2fa8
mkdir -p "$work" && work=$(cd "$work" && pwd)
case "$work/" in "$(cd "$here/../../.." && pwd)"/*) echo "work dir must be outside the repository" >&2; exit 1 ;; esac
src=$work/src
if [ ! -d "$src/.git" ]; then
  git init -q "$src"
  git -C "$src" remote add origin "${SPECTRA_REPO:-https://github.com/perspectivefi/spectra-core-stellar-public}"
  git -C "$src" fetch -q --depth 1 origin "$commit"
  git -C "$src" checkout -q --detach FETCH_HEAD
fi
test "$(git -C "$src" rev-parse HEAD)" = "$commit"
(cd "$src" && PATH="$(dirname "$stellar"):$PATH" CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-2}" ./scripts/build-wasm.sh)
mkdir -p "$work/wasm"
cp "$src/LICENSE" "$work/wasm/LICENSE"
cp "$src"/target/wasm32v1-none/release/*.wasm "$work/wasm/"
(cd "$work/wasm" && shasum -a 256 -c "$here/upstream.sha256")
echo "wasm: $work/wasm"
