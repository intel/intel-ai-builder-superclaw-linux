#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Single entry for the repository lint checks; CI runs the same targets.
#   tools/lint/run.sh [all|py|ts|sh|gha|types|changed|secrets|pin|docs]...   (default: all)
# LINT_BASE sets the ref that changed and secrets compare with (default: merge base with origin/main).
set -euo pipefail
# Keep set -e inside command substitutions such as bin=$(gitleaks_bin).
shopt -s inherit_errexit
cd "$(dirname "$0")/../.."

RUFF=ruff@0.17.6
PYRIGHT=pyright@1.1.414
SHELLCHECK=shellcheck-py==0.11.0.1
ACTIONLINT=actionlint-py==1.7.12.25
GITLEAKS_VERSION=8.30.1
GITLEAKS_SHA256=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb  # gitleaks_8.30.1_linux_x64.tar.gz
TS_PATHS=(runtime-service/src shared/contracts/src shared/contracts/scripts agent-assets/tests agent-assets/agent-config examples/runtime-demo)

lint_base() {
  if [ "${LINT_BASE+x}" ]; then
    git rev-parse --verify --end-of-options "${LINT_BASE}^{commit}" || { echo 'Invalid LINT_BASE commit' >&2; return 1; }
    return
  fi
  local ref commit
  for ref in origin/main main; do
    if git rev-parse --verify -q "$ref" >/dev/null; then
      commit=$(git rev-parse --verify "${ref}^{commit}")
      git merge-base HEAD "$commit" || { echo "No merge base with $ref" >&2; return 1; }
      return
    fi
  done
}

# Downloads the pinned release once into the user cache and checks its SHA-256 before use.
gitleaks_bin() {
  local dir="${XDG_CACHE_HOME:-$HOME/.cache}/superclaw-lint/gitleaks-$GITLEAKS_VERSION" tmp
  if [ ! -x "$dir/gitleaks" ]; then
    tmp=$(mktemp -d)
    curl -fsSL -o "$tmp/gitleaks.tar.gz" \
      "https://github.com/gitleaks/gitleaks/releases/download/v$GITLEAKS_VERSION/gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz" ||
      { rm -rf "$tmp"; echo "gitleaks download failed" >&2; return 1; }
    # Nothing is unpacked or cached until the checksum matches.
    echo "$GITLEAKS_SHA256  $tmp/gitleaks.tar.gz" | sha256sum -c --quiet ||
      { rm -rf "$tmp"; echo "gitleaks checksum mismatch" >&2; return 1; }
    tar -xzf "$tmp/gitleaks.tar.gz" -C "$tmp" gitleaks
    mkdir -p "$dir"
    mv "$tmp/gitleaks" "$dir/gitleaks"
    rm -rf "$tmp"
  fi
  echo "$dir/gitleaks"
}

run_py() {
  local files
  mapfile -t files < <(git ls-files '*.py')
  uvx "$RUFF" check "${files[@]}"
}
# Warnings are printed but do not fail the run; raise the cap to see them all.
run_ts() { pnpm exec biome lint "${TS_PATHS[@]}" --max-diagnostics=50; }
run_sh() {
  local files
  mapfile -t files < <(git ls-files '*.sh' ':!:agent-assets/opencode')
  uvx --from "$SHELLCHECK" shellcheck -S warning "${files[@]}"
}
# Workflow syntax, expressions and runner labels (.github/actionlint.yaml), and shellcheck on run: blocks.
run_gha() { SHELLCHECK_OPTS="-S warning" uvx --with "$SHELLCHECK" --from "$ACTIONLINT" actionlint; }
run_types() {
  (cd llm-router && uv run --locked --package llmrouter-manager --group dev true && uvx "$PYRIGHT")
}
run_changed() {
  local base
  base=$(lint_base)
  python3 tools/lint/check_changed.py --base "${base:-HEAD}"
}
# Commits after the base, then the staged changes.
run_secrets() {
  local bin base revisions commit
  base=$(lint_base)
  commit=$(git rev-list --parents -n 1 HEAD)
  revisions=HEAD
  if [ -n "$base" ] && [[ "$commit" == *' '* ]]; then revisions="$base..HEAD"; fi
  bin=$(gitleaks_bin)
  "$bin" git --no-banner --redact --log-opts="$revisions" .
  "$bin" git --no-banner --redact --pre-commit --staged .
}
# Validate source inputs and their derived pin; the optional submodule names the locked public commit.
run_pin() {
  python3 agent-assets/build_opencode.py --check
  local commit gitlink
  commit=$(python3 -c 'import json; from pathlib import Path; print(json.loads(Path("agent-assets/opencode-source.json").read_text())["commit"])')
  gitlink=$(git ls-files -s agent-assets/opencode | awk '$1 == "160000" { print $2 }')
  if [ "$commit" != "$gitlink" ]; then
    echo "OpenCode source lock is $commit but the agent-assets/opencode gitlink is ${gitlink:-missing}" >&2
    return 1
  fi
  echo "OpenCode source lock matches the agent-assets/opencode gitlink"
}
run_docs() {
  local base scope=()
  if [ -z "${DOCS_FULL:-}" ]; then
    base=$(lint_base)
    scope=(--changed-since "${base:-HEAD}" --tier2)
  fi
  bash .agents/skills/design-docs/scripts/run_project_checks.sh "${scope[@]}"
}

optional_check() {
  local target=$1 mode=$2 path
  local inputs=() missing=()
  case "$target" in
    docs) inputs=(.agents/skills/design-docs/scripts/check_docs.py
                  .agents/skills/design-docs/scripts/run_project_checks.sh deploy/userguide/) ;;
    gha) inputs=(.github/actionlint.yaml .github/workflows/) ;;
  esac
  for path in "${inputs[@]}"; do
    if [[ "$path" == */ ]]; then
      [ -d "$path" ] || missing+=("$path")
    else
      [ -f "$path" ] || missing+=("$path")
    fi
  done
  if [ "${#missing[@]}" -eq 0 ]; then
    echo "== lint $target"
    "run_$target"
  elif [ "$mode" = all ] && [ "${#missing[@]}" -eq "${#inputs[@]}" ]; then
    echo "== lint $target skipped: all check inputs are absent"
  else
    echo "lint $target cannot run; missing: ${missing[*]}" >&2
    return 1
  fi
}

targets=("$@")
[ ${#targets[@]} -gt 0 ] || targets=(all)
for target in "${targets[@]}"; do
  case "$target" in
    all)
      for t in py ts sh types changed secrets pin; do echo "== lint $t"; "run_$t"; done
      optional_check gha all
      optional_check docs all
      ;;
    docs|gha) optional_check "$target" explicit ;;
    py|ts|sh|types|changed|secrets|pin) echo "== lint $target"; "run_$target" ;;
    *) echo "unknown target: $target" >&2; exit 2 ;;
  esac
done
