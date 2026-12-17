#!/usr/bin/env bash
# Smoke-test an OpenCode binary: --version matches agent-assets/PIN, and `serve` answers /global/health
# with the network cut (a network namespace holding only loopback), started as an instance starts
# it: fresh HOME, OPENCODE_DISABLE_MODELS_FETCH=1, OPENCODE_REQUIRE_CONTEXT_LIMIT=1, port 0.
# Readiness is the "listening on" stdout line, then one GET with a 250 ms per-try timeout.
#
#   agent-assets/smoke.sh [binary]      default: agent-assets/.build/opencode/opencode-linux-x64
#
# Prints the version and the time from spawn to the listening line and to the first healthy answer.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
BIN=$(realpath "${1:-$HERE/.build/opencode/opencode-linux-x64}")
PIN=$(tr -d '[:space:]' < "$HERE/PIN")

VERSION=$("$BIN" --version)
[ "$VERSION" = "$PIN" ] || { echo "version $VERSION does not match the pin $PIN" >&2; exit 1; }
echo "version: $VERSION"

unshare -rn bash -s "$BIN" <<'EOF'
set -euo pipefail
BIN=$1
DIR=$(mktemp -d)
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; rm -rf "$DIR"' EXIT
ip link set lo up
ms() { echo $(( ($(date +%s%N) - start) / 1000000 )); }
fail() { echo "$1" >&2; cat "$DIR/serve.log" >&2; exit 1; }

start=$(date +%s%N)
(cd "$DIR" && exec env -i PATH="$PATH" HOME="$DIR" OPENCODE_DISABLE_MODELS_FETCH=1 OPENCODE_REQUIRE_CONTEXT_LIMIT=1 \
  "$BIN" serve --hostname 127.0.0.1 --port 0) > "$DIR/serve.log" 2>&1 &
pid=$!
until url=$(grep -o 'http://127\.0\.0\.1:[0-9]*' "$DIR/serve.log"); do
  kill -0 "$pid" 2>/dev/null || fail "serve exited before listening"
  [ "$(ms)" -lt 30000 ] || fail "serve not listening after 30 s"
  sleep 0.01
done
listening=$(ms)
until health=$(curl -fsS --max-time 0.25 "$url/global/health" 2>/dev/null); do
  [ "$(ms)" -lt 30000 ] || fail "no healthy answer after 30 s"
done
echo "offline: listening_ms=$listening healthy_ms=$(ms) health=$health"
EOF
