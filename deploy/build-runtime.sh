#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Usage: build-runtime.sh OUTPUT. Compiles the Runtime and Adapter entry into one executable.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(git -C "$HERE" rev-parse --show-toplevel)

# The executable embeds the building Bun, so it must match the Bun the Dockerfile pins.
pinned=$(grep -oP 'oven/bun:\K[0-9.]+' "$HERE/Dockerfile")
[ "$(bun --version)" = "$pinned" ] || { echo "Bun $pinned is required to build the Runtime (found $(bun --version))." >&2; exit 1; }

# Autoloading is off so .env or bunfig.toml in the working directory cannot change the Runtime.
metadata=$("$HERE/build-metadata.sh" "$ROOT")
bun build "$ROOT/runtime-service/src/entry/runtime-main.ts" --target bun --compile --minify \
  --define "SUPERCLAW_BUILD_METADATA=\"$metadata\"" \
  --no-compile-autoload-dotenv --no-compile-autoload-bunfig --outfile "$1"
