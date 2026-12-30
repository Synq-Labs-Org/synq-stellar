#!/bin/bash
# Takes each protection away, one at a time, and runs the tests: some test must
# fail. Prints which did. With no names, does all of them.
#   scripts/check-removed.sh [circuit|pool|<feature> ...]
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
export CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-4}
LOG=$ROOT/target/removed
mkdir -p "$LOG"
features() { sed -n 's/^\(weak-[a-z0-9-]*\) *=.*/\1/p' "$ROOT/$1/Cargo.toml"; }
CIRCUIT=$(features circuit)
POOL=$(features contracts/private-pool)
names=()
for a in "${@:-circuit pool}"; do
  case $a in
  circuit) for f in $CIRCUIT; do names+=("circuit:$f"); done ;;
  pool) for f in $POOL; do names+=("pool:$f"); done ;;
  *" "*) for f in $CIRCUIT; do names+=("circuit:$f"); done; for f in $POOL; do names+=("pool:$f"); done ;;
  *) if grep -qx "$a" <<<"$CIRCUIT"; then names+=("circuit:$a"); else names+=("pool:$a"); fi ;;
  esac
done
bad=0
report() { # <name> <exit code> <log>
  local failed
  failed=$(sed -n 's/^    \([a-z0-9_]*\)$/\1/p' "$3" | sort -u | tr '\n' ' ')
  if [ "$2" != 0 ] && [ -n "$failed" ]; then
    echo "removed $1: noticed by $failed"
  else
    echo "removed $1: NOT NOTICED (see $3)"
    bad=1
  fi
}
cd "$ROOT"
for n in "${names[@]}"; do
  kind=${n%%:*} f=${n#*:}
  out=$LOG/$f.txt
  if [ "$kind" = circuit ]; then
    cargo test --locked -q -p private-circuit --features "$f" --test forged >"$out" 2>&1
    report "$f" $? "$out"
    if [ "$f" = weak-dummy-tag ]; then
      # The whole attack, on chain, against a key for the weakened circuit.
      cargo test --locked -q -p private-tests --features weak-dummy-tag --test leaked_nk >"$LOG/$f-chain.txt" 2>&1
      report "$f (on chain)" $? "$LOG/$f-chain.txt"
    fi
  else
    if ! scripts/build-pool.sh "$f" >"$out" 2>&1 || ! grep -q weakened "target/pool-wasm/$f/private_pool.wasm"; then
      echo "removed $f: BUILD FAILED or unmarked (see $out)"
      bad=1
      continue
    fi
    POOL_WASM=$f cargo test --locked -q -p private-tests --no-fail-fast >"$out" 2>&1
    report "$f" $? "$out"
  fi
done
exit $bad
