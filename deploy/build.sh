#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(git -C "$HERE" rev-parse --show-toplevel)
export GIT_TERMINAL_PROMPT=0

ENGINE=${SUPERCLAW_ENGINE:-podman}
case "$ENGINE" in
  podman|docker) ;;
  *) echo "unsupported SUPERCLAW_ENGINE: $ENGINE (use podman or docker)" >&2; exit 2 ;;
esac

for command in bun "$ENGINE" git python3; do
  command -v "$command" >/dev/null || { echo "$command is required to build the deployment image." >&2; exit 1; }
done
if [ "$(uname -s)" != Linux ] || [ "$(uname -m)" != x86_64 ]; then
  echo 'The deployment image requires Linux x86_64 (native or WSL2).' >&2
  exit 1
fi

python3 "$ROOT/agent-assets/verify.py" >&2
python3 "$ROOT/agent-assets/build_opencode.py" --check >&2
# A directory holding an earlier OpenCode build's outputs for this PIN replaces the source build;
# an empty or absent one receives this build's outputs.
OPENCODE_DIR=${SUPERCLAW_OPENCODE_DIR:-}
OPENCODE_ARGS=()
export_opencode=0
if [ -n "$OPENCODE_DIR" ]; then
  if [ -n "$(ls -A "$OPENCODE_DIR" 2>/dev/null)" ]; then
    python3 "$ROOT/agent-assets/verify_opencode_output.py" "$OPENCODE_DIR" >&2 || {
      echo "Empty $OPENCODE_DIR to build OpenCode from source and store the new outputs there, or unset SUPERCLAW_OPENCODE_DIR." >&2
      exit 1
    }
    OPENCODE_ARGS=(--build-context "opencode=$(realpath "$OPENCODE_DIR")")
  else
    export_opencode=1
  fi
fi
for artefact in data/{latent_factor_artefacts.pkl,pca_model.pkl,router_model_map.json,tokenizer.json} \
  routing/auto_router/latentfactorrouter/pool_metadata.json; do
  path=$ROOT/llm-router/llmrouter_manager/src/llmrouter_manager/$artefact
  if [ ! -f "$path" ] || head -c 48 "$path" | grep -qE '^version https://(git-lfs|hawser)\.github\.com/spec/v1'; then
    echo "LRM routing artefact $artefact must be present as a complete file, not a Git LFS pointer." >&2
    exit 1
  fi
done
# Likewise, a directory holding an earlier build's LRM stage for the current inputs replaces the PyInstaller build.
LRM_OUTPUTS=$ROOT/llm-router/llmrouter_manager/scripts/lrm_image_outputs.py
LRM_DIR=${SUPERCLAW_LRM_DIR:-}
LRM_ARGS=()
lrm_inputs=
if [ -n "$LRM_DIR" ]; then
  if [ -n "$(ls -A "$LRM_DIR" 2>/dev/null)" ]; then
    python3 "$LRM_OUTPUTS" verify "$LRM_DIR" >&2 || {
      echo "Empty $LRM_DIR to build LRM from source and store the new outputs there, or unset SUPERCLAW_LRM_DIR." >&2
      exit 1
    }
    LRM_ARGS=(--build-context "lrm=$(realpath "$LRM_DIR")")
  else
    # Taken before the build, so the record names the inputs the build actually read.
    lrm_inputs=$(python3 "$LRM_OUTPUTS" digest)
  fi
fi

if [ "$ENGINE" = podman ]; then DEFAULT_IMAGE=localhost/superclaw-runtime:podman; else DEFAULT_IMAGE=superclaw-runtime:local; fi
IMAGE=${SUPERCLAW_DEPLOY_IMAGE:-$DEFAULT_IMAGE}
mkdir -p "$HERE/.build"
"$HERE/build-runtime.sh" "$HERE/.build/runtime-main"

build_info=$("$HERE/.build/runtime-main" --build-info)
version=$(python3 -c '
import json, re, sys
version = json.load(sys.stdin)["version"]
if not isinstance(version, str) or not re.fullmatch(r"[^+]+\+g\.[0-9a-f]{40}(\.dirty)?", version):
    sys.exit("Runtime executable has no valid compiled source version")
print(version)
' <<< "$build_info")
revision=${version#*+g.}
revision=${revision%.dirty}
BUILD_ARGS=()
NO_CACHE_ARGS=()
[ "${SUPERCLAW_DOCKER_NO_CACHE:-0}" = 1 ] && NO_CACHE_ARGS=(--no-cache)
loopback_proxy=0
for name in HTTP_PROXY HTTPS_PROXY NO_PROXY; do
  lower=${name,,}
  value=${!name:-${!lower:-}}
  [ -z "$value" ] || BUILD_ARGS+=(--build-arg "$name=$value" --build-arg "$lower=$value")
  [[ "$name" != NO_PROXY && "$value" =~ ^([a-zA-Z]+://)?([^@/]*@)?(localhost|127\.[0-9.]+|\[::1\])(:|/|$) ]] && loopback_proxy=1
done
# RUN steps get their own network namespace, where a proxy on the host's loopback (a local px or cntlm) is
# unreachable; with one, they share the host network instead.
[ "$loopback_proxy" = 1 ] && BUILD_ARGS+=(--network host)

# Podman defaults to OCI images, which drop the Dockerfile HEALTHCHECK/SHELL metadata.
[ "$ENGINE" = podman ] && BUILD_ARGS+=(--format docker)
"$ENGINE" build \
  --file "$HERE/Dockerfile" \
  --target runtime \
  --label "org.opencontainers.image.version=$version" --label "org.opencontainers.image.revision=$revision" \
  "${BUILD_ARGS[@]}" "${NO_CACHE_ARGS[@]}" "${OPENCODE_ARGS[@]}" "${LRM_ARGS[@]}" \
  --tag "$IMAGE" \
  "$ROOT" >&2

if [ "$export_opencode" = 1 ]; then
  # Reuses the stage the image build just produced, so this does not compile OpenCode again.
  mkdir -p "$OPENCODE_DIR"
  "$ENGINE" build --file "$HERE/Dockerfile" --target opencode "${BUILD_ARGS[@]}" \
    --output "type=local,dest=$OPENCODE_DIR" "$ROOT" >&2
  python3 "$ROOT/agent-assets/verify_opencode_output.py" "$OPENCODE_DIR" >&2
fi
if [ -n "$lrm_inputs" ]; then
  mkdir -p "$LRM_DIR"
  "$ENGINE" build --file "$HERE/Dockerfile" --target lrm "${BUILD_ARGS[@]}" \
    --output "type=local,dest=$LRM_DIR" "$ROOT" >&2
  python3 "$LRM_OUTPUTS" record "$LRM_DIR" --inputs "$lrm_inputs" >&2
  python3 "$LRM_OUTPUTS" verify "$LRM_DIR" >&2
fi

printf '%s\n' "$IMAGE"
