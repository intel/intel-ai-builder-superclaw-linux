# SPDX-License-Identifier: Apache-2.0

FROM docker.io/library/node:20-bookworm-slim AS opencode-deps-build

WORKDIR /opt/opencode-deps
COPY agent-assets/opencode-deps/package.json agent-assets/opencode-deps/package-lock.json ./
# npm ls: after a network failure npm can print "Exit handler never called!" yet exit 0 with packages missing.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && npm ls --omit=dev --all >/dev/null \
    && mkdir -p node_modules/@opencode-ai/plugin/node_modules \
    && cp -al node_modules/zod node_modules/@opencode-ai/plugin/node_modules/zod

FROM ghcr.io/astral-sh/uv:0.13.1 AS uv

FROM docker.io/oven/bun:1.3.14 AS bun

FROM docker.io/library/node:20.20.0-bookworm-slim AS opencode-build

USER root
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update \
    && apt-get install --no-install-recommends -y ca-certificates git python3 \
    && rm -rf /var/lib/apt/lists/*
COPY agent-assets/build_opencode.py agent-assets/opencode-source.json agent-assets/PIN /src/agent-assets/
COPY agent-assets/opencode-patches/ /src/agent-assets/opencode-patches/
# Keep only the outputs in this layer: the source checkout and Bun cache add about 6 GB to the cached layer.
RUN python3 /src/agent-assets/build_opencode.py --output /tmp/opencode-build \
    && mkdir /opt/opencode \
    && cd /tmp/opencode-build \
    && mv opencode-linux-x64 opencode-build.json LICENSE.opencode /opt/opencode/ \
    && cd / \
    && rm -rf /tmp/opencode-build /root/.bun

# The three OpenCode outputs at the root, so deploy/build.sh can replace this stage with a verified
# directory of an earlier build (SUPERCLAW_OPENCODE_DIR).
FROM scratch AS opencode
COPY --from=opencode-build /opt/opencode/ /

FROM docker.io/library/debian:bookworm-slim AS python-tools-build

COPY --from=uv /uv /uvx /bin/
COPY agent-assets/tools-python/ /src/tools-python/
# The venv stays root-owned; enabling its user site lets the agent's `pip install` fall back to ~/.local on the home volume.
RUN UV_PYTHON_INSTALL_DIR=/opt/system-venv/.python \
      UV_PYTHON_PREFERENCE=only-managed \
      uv python install --quiet 3.12.14 \
    && PYTHON=$(find /opt/system-venv/.python -path '*/bin/python3.12' -type f -print -quit) \
    && uv venv --quiet --allow-existing --python "$PYTHON" /opt/system-venv \
    && UV_PROJECT_ENVIRONMENT=/opt/system-venv \
      uv sync --quiet --project /src/tools-python --frozen --no-dev --no-install-project \
    && /opt/system-venv/bin/python -m ensurepip --upgrade --default-pip \
    && sed -i 's/^include-system-site-packages = false$/include-system-site-packages = true/' /opt/system-venv/pyvenv.cfg \
    && /opt/system-venv/bin/python -c "import ddgs, docx, openpyxl, pandas, pdfplumber, pptx, pypdfium2" \
    && cp -a /src/tools-python/readers /opt/readers
# Drop components that are not used and carry copyleft terms: the managed CPython's _dbm extension statically
# links Berkeley DB 6 (AGPL-3; dbm falls back to dbm.dumb), and setuptools vendors autocommand (LGPL-3) for two CLI scripts only.
RUN find /opt/system-venv/.python -path '*/lib-dynload/_dbm*.so' -delete \
    && rm -rf /opt/system-venv/lib/python3.12/site-packages/setuptools/_vendor/autocommand \
              /opt/system-venv/lib/python3.12/site-packages/setuptools/_vendor/autocommand-*.dist-info \
    && /opt/system-venv/bin/python -c "import setuptools.build_meta, shelve, tempfile; d = tempfile.mkdtemp(); s = shelve.open(d + '/s'); s['k'] = 1; s.close()" \
    && test -z "$(find /opt/system-venv \( -name '_dbm*.so' -o -name 'autocommand*' \) -print)"

FROM docker.io/library/debian:bookworm-slim AS lrm-venv

# uv needs every workspace member's pyproject to read the lock; only llmrouter-manager is installed.
COPY --from=uv /uv /uvx /bin/
COPY llm-router/pyproject.toml llm-router/uv.lock /src/llm-router/
COPY llm-router/llmrouter_manager/pyproject.toml llm-router/llmrouter_manager/README.md /src/llm-router/llmrouter_manager/
COPY llm-router/llmrouter_manager/src/ /src/llm-router/llmrouter_manager/src/
COPY shared/contracts/generated/python/pyproject.toml /src/shared/contracts/generated/python/
COPY shared/contracts/generated/python/contracts/ /src/shared/contracts/generated/python/contracts/
RUN UV_PYTHON_INSTALL_DIR=/opt/lrm-venv/.python \
      UV_PYTHON_PREFERENCE=only-managed \
      uv python install --quiet 3.12.14 \
    && PYTHON=$(find /opt/lrm-venv/.python -path '*/bin/python3.12' -type f -print -quit) \
    && uv venv --quiet --allow-existing --python "$PYTHON" /opt/lrm-venv \
    && UV_PROJECT_ENVIRONMENT=/opt/lrm-venv \
      uv sync --quiet --project /src/llm-router --package llmrouter-manager --frozen --no-dev --no-editable

FROM lrm-venv AS lrm-build

# PyInstaller needs objdump (binutils) to bundle the instance LRM.
RUN apt-get update \
    && apt-get install --no-install-recommends -y binutils ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY llm-router/llmrouter_manager/scripts/build_linux_instance_binary.sh /src/llm-router/llmrouter_manager/scripts/
COPY llm-router/llmrouter_manager/scripts/pyinstaller-hooks/ /src/llm-router/llmrouter_manager/scripts/pyinstaller-hooks/
RUN LRM_BUILD_PYTHON=/opt/lrm-venv/bin/python LRM_PACKAGE_LAYOUT=onedir \
      bash /src/llm-router/llmrouter_manager/scripts/build_linux_instance_binary.sh /opt/lrm-dist \
    && mv "/opt/lrm-dist/llmrouter-manager-instance-linux-$(uname -m)" /opt/lrm \
    && mv "/opt/lrm/llmrouter-manager-instance-linux-$(uname -m)" /opt/lrm/llmrouter-instance \
    && /opt/lrm/llmrouter-instance --help >/dev/null

# The LRM directory under /lrm, so deploy/build.sh can replace this stage with a verified directory of an
# earlier build (SUPERCLAW_LRM_DIR).
FROM scratch AS lrm
COPY --from=lrm-build /opt/lrm/ /lrm/

FROM opencode-deps-build AS customer-plugins
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /src
COPY agent-assets/agent-config/ ./agent-assets/agent-config/
COPY shared/contracts/src/a2ui.ts shared/contracts/src/runtime-extensions.ts shared/contracts/src/workspace-path.ts ./shared/contracts/src/
RUN set -eu; mkdir -p /out/plugins; vlog=agent-assets/agent-config/optional/vlog; \
    if [ -d "$vlog" ]; then \
      npm ci --prefix "$vlog" --omit=dev --ignore-scripts --no-audit --no-fund; \
      npm ls --prefix "$vlog" --omit=dev --all >/dev/null; \
      mkdir -p node_modules; ln -s "../$vlog/node_modules/zod" node_modules/zod; \
      bun build "$vlog/superclaw-vlog.ts" --target bun --external @opencode-ai/plugin --outfile /out/plugins/superclaw-vlog.js; \
    fi

FROM docker.io/library/debian:bookworm-slim AS runtime

RUN apt-get update \
    && apt-get install --no-install-recommends -y bash ca-certificates curl file git jq ripgrep sqlite3 unzip zip \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 agent \
    && useradd --create-home --uid 10001 --gid 10001 agent \
    && mkdir -p /sandbox /workspace /run/superclaw/runtime \
    && chown -R 10001:10001 /sandbox /workspace /run/superclaw/runtime /home/agent

COPY --from=opencode --chmod=0755 /opencode-linux-x64 /usr/local/bin/opencode
COPY --from=opencode /opencode-build.json /opt/superclaw/opencode-build.json
COPY --from=opencode /LICENSE.opencode /opt/superclaw/licenses/LICENSE.opencode
COPY agent-assets/PIN /opt/superclaw/opencode-pin
RUN --mount=type=tmpfs,target=/tmp --mount=type=tmpfs,target=/root \
    test "$(uname -m)" = "x86_64" \
    && test "$(/usr/local/bin/opencode --version)" = "$(tr -d '[:space:]' < /opt/superclaw/opencode-pin)"
COPY --from=opencode-deps-build /opt/opencode-deps /opt/opencode-deps
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=opencode-deps-build /usr/local/bin/node /usr/local/bin/node
COPY --from=opencode-deps-build /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
COPY --from=uv /uv /uvx /usr/local/bin/
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && bun --version && node --version && npm --version && npx --version && uvx --version
COPY --from=python-tools-build /opt/system-venv /opt/system-venv
COPY --from=python-tools-build /opt/readers /opt/readers
COPY agent-assets/agent-config/pro/ /opt/superclaw/pro/
COPY --from=customer-plugins /out/plugins/ /opt/superclaw/pro/plugins/

ENV HOME=/home/agent \
    SUPERCLAW_HOME=/home/agent \
    SUPERCLAW_WORKSPACE=/workspace \
    PATH=/opt/system-venv/bin:/home/agent/.local/bin:$PATH \
    OPENCODE_PYTHON=/opt/system-venv/bin/python

USER 10001:10001
WORKDIR /sandbox

# Pre-unpacked (onedir) LRM: starts read it from the shared image layer instead of extracting
# into the per-container writable layer, which the instance disk quota does not cover.
COPY --from=lrm /lrm/ /opt/superclaw/lrm/
COPY --chmod=0755 deploy/.build/runtime-main /opt/superclaw/runtime-main
COPY runtime-service/package.json /opt/superclaw/runtime-package.json
RUN build_info="$(/opt/superclaw/runtime-main --build-info)" && node -e 'const fs=require("node:fs"); const info=JSON.parse(process.argv[1]); const runtime=require("/opt/superclaw/runtime-package.json"); const pro=require("/opt/superclaw/pro/package.json"); const pin=fs.readFileSync("/opt/superclaw/opencode-pin","utf8").trim(); const opencode=require("/opt/superclaw/opencode-build.json"); const [base,metadata,...extra]=info.version.split("+"); if(base!==runtime.version || !/^g\.[0-9a-f]{40}(\.dirty)?$/.test(metadata) || extra.length || info.pro_version!==pro.version || info.agent_version!==opencode.commit || info.agent_build!==pin || opencode.agent_build!==pin) throw Error("Runtime build info does not match image contents")' -- "$build_info"

HEALTHCHECK NONE
ENTRYPOINT ["/opt/superclaw/runtime-main"]
CMD []

# Test-only Python dependencies for the real LRM fixture; the shipped runtime target stays unchanged.
FROM runtime AS adapter-test
COPY --from=lrm-venv /opt/lrm-venv /opt/lrm-venv
