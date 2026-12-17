#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Build the single-user (per-instance) Linux router with PyInstaller.
# LRM_PACKAGE_LAYOUT=onefile (default): one self-extracting executable plus checksum, for release.
# LRM_PACKAGE_LAYOUT=onedir: a pre-unpacked directory for container images, so starts do not
# extract into the container's writable layer.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd "$here/../../.." && pwd)
python=${LRM_BUILD_PYTHON:-$repo/llm-router/.venv/bin/python}
output_dir=${1:-${XDG_CACHE_HOME:-$HOME/.cache}/superclaw/lrm-binary}
name=llmrouter-manager-instance-linux-$(uname -m)
package=$repo/llm-router/llmrouter_manager/src/llmrouter_manager
site_packages=$("$python" -c 'import sysconfig; print(sysconfig.get_paths()["purelib"])')
layout=${LRM_PACKAGE_LAYOUT:-onefile}

[[ $layout == onefile || $layout == onedir ]] || { echo 'LRM_PACKAGE_LAYOUT must be onefile or onedir' >&2; exit 2; }
[[ $(uname -s) == Linux ]] || { echo 'Linux is required' >&2; exit 2; }
command -v uvx >/dev/null || { echo 'uvx is required' >&2; exit 2; }
[[ -d $site_packages ]] || { echo 'Install the llm-router workspace dependencies first (uv sync --all-packages in llm-router/)' >&2; exit 2; }
"$python" -c 'import llmrouter_manager.__main__, contracts' >/dev/null

for artefact in latent_factor_artefacts.pkl pca_model.pkl; do
    path=$package/data/$artefact
    [[ -f $path ]] || { echo "Missing routing artefact: $artefact" >&2; exit 2; }
    if head -c 48 "$path" | grep -qF 'version https://git-lfs.github.com/spec/v1'; then
        echo "Git LFS pointer instead of routing artefact: $artefact" >&2
        exit 2
    fi
done

mkdir -p "$output_dir"
output_dir=$(cd "$output_dir" && pwd)
[[ ! -e $output_dir/$name && ! -e $output_dir/$name.sha512 ]] || {
    echo "Output exists: $output_dir/$name or its checksum" >&2
    exit 2
}
work=$(mktemp -d "${TMPDIR:-/tmp}/lrm-instance-build.XXXXXXXX")
trap 'rm -rf "$work"' EXIT

cat >"$work/start.py" <<'PY'
from llmrouter_manager.__main__ import run

if __name__ == "__main__":
    run()
PY

# Match the project's Python ABI: uvx's default interpreter may differ from the workspace venv.
PYTHONPATH="$repo/shared/contracts/generated/python:$repo/llm-router/llmrouter_manager/src:$site_packages" \
    uvx --python "$python" --from pyinstaller==6.22.3 pyinstaller \
    --noconfirm "--$layout" --name "$name" \
    --distpath "$output_dir" --workpath "$work/build" --specpath "$work" \
    --paths "$repo/shared/contracts/generated/python" \
    --paths "$repo/llm-router/llmrouter_manager/src" \
    --paths "$site_packages" \
    --add-data "$package/data:llmrouter_manager/data" \
    --add-data "$package/routing/auto_router/latentfactorrouter/pool_metadata.json:llmrouter_manager/routing/auto_router/latentfactorrouter" \
    --hidden-import joblib \
    --hidden-import sklearn.decomposition._pca \
    --hidden-import llmrouter_manager.routing.auto_router.latentfactorrouter.latent_factor_model \
    --additional-hooks-dir "$here/pyinstaller-hooks" \
    --exclude-module litellm.rust_bridge._native \
    --exclude-module boto3 \
    --exclude-module s3transfer \
    --hidden-import tiktoken_ext.openai_public \
    "$work/start.py"

if [[ $layout == onedir ]]; then
    "$output_dir/$name/$name" --help >/dev/null
    echo "$output_dir/$name"
    exit 0
fi
"$output_dir/$name" --help >/dev/null
(cd "$output_dir" && sha512sum "$name" >"$name.sha512")
cat "$output_dir/$name.sha512"
