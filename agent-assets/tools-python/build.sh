#!/usr/bin/env bash
# Build the Python environment used by the profile tools.
#
# The instance exposes these build outputs at the same paths used by its tools:
#   system-venv/  /opt/system-venv: Python 3.12 with this directory's locked packages (pandas,
#                 openpyxl, python-docx, python-pptx, pdfplumber, pypdfium2, ...).
#                 The orchestrator runs OpenCode with OPENCODE_PYTHON=/opt/system-venv/bin/python
#                 and that bin first on PATH; parse_pdf.js names the path itself.
#   readers/      /opt/readers: the PDF parser (extract_text.py) that parse_pdf runs.
# uv installs from uv.lock with --frozen, so every package is the locked version and its hash is
# checked. Nothing is installed at run time.
#
# The venv is built at the path it is used at: inside a private mount namespace, the output's
# system-venv is mounted on /opt/system-venv, so every path the venv records (pyvenv.cfg, the
# scripts' shebangs) is /opt/system-venv. It is only usable there, which is where instances see it.
#
# Usage: build.sh [OUT]. OUT defaults to $SUPERCLAW_TOOLS_PYTHON_DIR, else
# ${XDG_CACHE_HOME:-$HOME/.cache}/superclaw/tools-python/<key>, where <key> hashes the inputs, so a
# changed lock or reader builds a new tree and an unchanged one is reused without the network. The
# last line of stdout is the directory. uv needs the network (and a proxy, where one applies)
# only on the first build of a key.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# The interpreter too is pinned, and installed inside the tree (system-venv/.python), so the venv
# depends on nothing of the machine's: uv checks the download against its built-in checksum.
PYTHON_VERSION=3.12.14

KEY=$( (cd "$HERE" && cat build.sh pyproject.toml uv.lock && find readers -type f -name '*.py' | LC_ALL=C sort | xargs cat) | sha256sum | cut -c1-16)
OUT=${1:-${SUPERCLAW_TOOLS_PYTHON_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/superclaw/tools-python/$KEY}}

if [ "$(cat "$OUT/.complete" 2>/dev/null)" = "$KEY" ]; then
  echo "$OUT"
  exit 0
fi

mkdir -p "$(dirname "$OUT")"
TMP=$(mktemp -d "$(dirname "$OUT")/.build.XXXXXX")
trap 'rm -rf "$TMP"' EXIT
mkdir "$TMP/system-venv"
cp -r "$HERE/readers" "$TMP/readers"
find "$TMP/readers" -name '__pycache__' -prune -exec rm -rf {} +

# In the namespace: /opt/system-venv is the output's venv; uv's cache stays where it is outside.
BUILD='set -eu
mount -t tmpfs none /opt
mkdir /opt/system-venv
mount --bind "$1/system-venv" /opt/system-venv
export UV_PYTHON_INSTALL_DIR=/opt/system-venv/.python UV_PYTHON_PREFERENCE=only-managed
uv python install --quiet "$3"
uv venv --quiet --allow-existing --python "$3" /opt/system-venv
UV_PROJECT_ENVIRONMENT=/opt/system-venv uv sync --quiet --project "$2" --frozen --no-dev --no-install-project
# What the tools import; a missing one fails the build, not a tool call.
/opt/system-venv/bin/python -c "import docx, openpyxl, pandas, pdfplumber, pptx, pypdfium2"
/opt/system-venv/bin/python -c "import sys; print(sys.version.split()[0])" > "$1/python-version"'
unshare --user --map-root-user --mount -- sh -c "$BUILD" sh "$TMP" "$HERE" "$PYTHON_VERSION" >&2

echo "$KEY" > "$TMP/.complete"
chmod 755 "$TMP"
rm -rf "$OUT"
mv "$TMP" "$OUT"
trap - EXIT
echo "$OUT"
