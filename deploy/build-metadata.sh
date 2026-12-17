#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Usage: build-metadata.sh REPO. Print the source metadata to embed in Runtime.
set -euo pipefail

REPO=${1:?Usage: build-metadata.sh REPO}
sha=$(git -C "$REPO" rev-parse --verify HEAD) || {
  echo 'Cannot read the source commit; build from a Git repository with a commit.' >&2
  exit 1
}
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo 'The source commit must be a full 40-character Git SHA.' >&2; exit 1; }
status=$(git -C "$REPO" status --porcelain --untracked-files=normal --ignore-submodules=none) || {
  echo 'Cannot read the repository dirty state.' >&2
  exit 1
}
metadata=g.$sha
[ -z "$status" ] || metadata=$metadata.dirty
printf '%s\n' "$metadata"
