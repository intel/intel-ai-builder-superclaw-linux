# Third-party licenses

This inventory covers third-party material in the SuperClaw source snapshot and
the dependency versions recorded in its lockfiles. SuperClaw source is covered
by the [Apache License 2.0](LICENSE); third-party material retains its applicable
licenses and notices.

## Third-party material in the source snapshot

| Material | Origin and license |
|---|---|
| A2UI v1.0 validation schemas in `shared/contracts/vendor/a2ui/v1_0/` | The three JSON schemas are byte-for-byte copies from Google's [`@a2ui/web_core` 0.15.0 release](https://www.npmjs.com/package/@a2ui/web_core/v/0.15.0), which distributes them under Apache-2.0. The [vendoring record](shared/contracts/vendor/a2ui/v1_0/README.md) lists the individual file digests. |
| `llm-router/llmrouter_manager/src/llmrouter_manager/data/tokenizer.json` | This file matches the [Qwen3.6-35B-A3B tokenizer](https://huggingface.co/Qwen/Qwen3.6-35B-A3B/blob/345d467b117d1fd5eda9b879a5988de9ae5f47a7/tokenizer.json) byte for byte (SHA-256 `5f9e4d4901a92b997e463c1f46055088b6cca5ca61a6522d1b9f64c4bb81cb42`). Copyright 2026 Alibaba Cloud. See the [upstream Apache-2.0 license](https://huggingface.co/Qwen/Qwen3.6-35B-A3B/blob/345d467b117d1fd5eda9b879a5988de9ae5f47a7/LICENSE). This attribution covers the tokenizer file, not the model weights. |

## OpenCode and the SuperClaw patch

The `agent-assets/opencode` submodule points to [OpenCode 1.18.25](https://github.com/anomalyco/opencode/tree/cb7d8b2f5e44876ef98b661dc10590c915af3a9f),
as pinned in [`agent-assets/opencode-source.json`](agent-assets/opencode-source.json).
The [SuperClaw patch](agent-assets/opencode-patches/superclaw.patch) contains
OpenCode material under the MIT license below; the SuperClaw-authored changes
are covered by Apache-2.0. Dependencies resolved by the OpenCode build are
separate from the table below; see the pinned upstream
[`bun.lock`](https://github.com/anomalyco/opencode/blob/cb7d8b2f5e44876ef98b661dc10590c915af3a9f/bun.lock)
and the licenses and notices in those distributions.

```text
MIT License

Copyright (c) 2025 opencode

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Dependencies resolved from the snapshot lockfiles

The table lists third-party registry packages by exact name and version, once
per ecosystem. It includes transitive, development and platform-specific
entries. A lockfile entry does not mean the package is vendored in the source
snapshot or installed in a Linux deployment.

- **Python:** [`llm-router/uv.lock`](llm-router/uv.lock) and
  [`agent-assets/tools-python/uv.lock`](agent-assets/tools-python/uv.lock).
- **Node.js:** [`pnpm-lock.yaml`](pnpm-lock.yaml),
  [`agent-assets/opencode-deps/package-lock.json`](agent-assets/opencode-deps/package-lock.json)
  and [`examples/a2ui-lit-check/bun.lock`](examples/a2ui-lit-check/bun.lock).

License designations come from the exact npm or PyPI release metadata and,
where needed to clarify a designation, license files in the release distribution.
The table does not replace the full license texts, copyright notices, or
component notices supplied by each distribution. In particular, platform
wheels can bundle native libraries or other material under additional terms;
see the files in the wheel actually distributed. This source inventory is not
a binary or container SBOM and does not enumerate base-image or toolchain
components.

<!-- BEGIN GENERATED DEPENDENCY LICENSES -->
| Ecosystem | Package | Version | Declared license |
|---|---|---|---|
| Python | `aiohappyeyeballs` | `2.7.1` | PSF-2.0 |
| Python | `aiohttp` | `3.14.5` | Apache-2.0 AND MIT |
| Python | `aiosignal` | `1.4.0` | Apache-2.0 |
| Python | `aiosqlite` | `0.22.1` | MIT |
| Python | `annotated-doc` | `0.0.4` | MIT |
| Python | `annotated-doc` | `0.0.5` | MIT |
| Python | `annotated-types` | `0.7.0` | MIT |
| Python | `annotated-types` | `0.8.0` | MIT |
| Python | `anyio` | `4.14.2` | MIT |
| Python | `attrs` | `26.1.0` | MIT |
| Python | `banks` | `2.5.1` | MIT |
| Python | `boto3` | `1.43.126` | Apache-2.0 |
| Python | `botocore` | `1.43.126` | Apache-2.0 |
| Python | `brotli` | `1.2.1` | MIT |
| Python | `brotlicffi` | `1.2.1.0` | MIT |
| Python | `certifi` | `2026.10.23` | MPL-2.0 |
| Python | `cffi` | `2.1.1` | MIT-0 |
| Python | `charset-normalizer` | `3.4.7` | MIT |
| Python | `charset-normalizer` | `3.4.9` | MIT |
| Python | `click` | `8.4.2` | BSD-3-Clause |
| Python | `colorama` | `0.4.6` | BSD-3-Clause |
| Python | `cryptography` | `50.0.0` | Apache-2.0 OR BSD-3-Clause |
| Python | `cryptography` | `50.0.2` | Apache-2.0 OR BSD-3-Clause |
| Python | `dataclasses-json` | `0.6.7` | MIT |
| Python | `ddgs` | `9.14.4` | MIT |
| Python | `defusedxml` | `0.7.1` | Python Software Foundation License |
| Python | `deprecated` | `1.3.1` | MIT |
| Python | `dirtyjson` | `1.0.8` | MIT OR AFL-2.1 |
| Python | `distro` | `1.9.0` | Apache-2.0 |
| Python | `et-xmlfile` | `2.0.0` | MIT |
| Python | `fake-useragent` | `2.2.0` | Apache-2.0 |
| Python | `fastapi` | `0.139.0` | MIT |
| Python | `fastapi` | `0.141.1` | MIT |
| Python | `fastuuid` | `0.14.0` | BSD-3-Clause |
| Python | `filelock` | `4.3.1` | MIT |
| Python | `filetype` | `1.2.0` | MIT |
| Python | `frozenlist` | `1.8.0` | Apache-2.0 |
| Python | `fsspec` | `2026.6.0` | BSD-3-Clause |
| Python | `fsspec` | `2026.7.0` | BSD-3-Clause |
| Python | `greenlet` | `3.5.5` | MIT AND PSF-2.0 |
| Python | `griffe` | `2.1.0` | ISC |
| Python | `griffecli` | `2.1.0` | ISC |
| Python | `griffelib` | `2.1.0` | ISC |
| Python | `h11` | `0.16.0` | MIT |
| Python | `h2` | `4.4.1` | MIT |
| Python | `hf-xet` | `1.5.1` | Apache-2.0 |
| Python | `hpack` | `4.2.0` | MIT |
| Python | `httpcore` | `1.0.9` | BSD-3-Clause |
| Python | `httpcore2` | `2.16.0` | BSD-3-Clause |
| Python | `httptools` | `0.8.0` | MIT |
| Python | `httpx` | `0.28.1` | BSD-3-Clause |
| Python | `httpx2` | `2.16.0` | BSD-3-Clause |
| Python | `httpx2-jsfetch` | `1.0` | BSD-3-Clause |
| Python | `huggingface-hub` | `1.22.0` | Apache-2.0 |
| Python | `hyperframe` | `6.1.0` | MIT |
| Python | `idna` | `3.18` | BSD-3-Clause |
| Python | `importlib-metadata` | `8.9.0` | Apache-2.0 |
| Python | `iniconfig` | `2.3.0` | MIT |
| Python | `jinja2` | `3.1.6` | BSD-3-Clause |
| Python | `jiter` | `0.16.0` | MIT |
| Python | `jmespath` | `1.1.0` | MIT |
| Python | `joblib` | `1.5.3` | BSD-3-Clause |
| Python | `jsonschema` | `4.26.0` | MIT |
| Python | `jsonschema-specifications` | `2025.9.1` | MIT |
| Python | `litellm` | `1.108.3` | MIT |
| Python | `llama-index-core` | `0.14.23` | MIT |
| Python | `llama-index-instrumentation` | `0.5.0` | MIT |
| Python | `llama-index-workflows` | `2.23.0` | MIT |
| Python | `loguru` | `0.7.3` | MIT |
| Python | `lxml` | `6.1.1` | BSD-3-Clause |
| Python | `markupsafe` | `3.0.3` | BSD-3-Clause |
| Python | `markupsafe` | `3.0.4` | BSD-3-Clause |
| Python | `marshmallow` | `3.26.2` | MIT |
| Python | `mcp` | `2.3.0` | MIT |
| Python | `mcp-types` | `2.3.0` | MIT |
| Python | `multidict` | `7.2.1` | Apache-2.0 |
| Python | `mypy-extensions` | `1.1.0` | MIT |
| Python | `narwhals` | `2.23.0` | MIT |
| Python | `nest-asyncio` | `1.6.0` | BSD-3-Clause |
| Python | `networkx` | `3.6.1` | BSD-3-Clause |
| Python | `nltk` | `3.10.4` | Apache-2.0 |
| Python | `numpy` | `2.4.6` | BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0 |
| Python | `numpy` | `2.5.2` | BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0 |
| Python | `openai` | `2.44.0` | Apache-2.0 |
| Python | `openai` | `2.54.0` | Apache-2.0 |
| Python | `openpyxl` | `3.1.5` | MIT |
| Python | `opentelemetry-api` | `1.45.2` | Apache-2.0 |
| Python | `packaging` | `24.2` | Apache-2.0 OR BSD-2-Clause |
| Python | `packaging` | `26.3` | Apache-2.0 OR BSD-2-Clause |
| Python | `pandas` | `3.0.5` | BSD-3-Clause |
| Python | `pdfminer-six` | `20260107` | MIT |
| Python | `pdfplumber` | `0.11.10` | MIT |
| Python | `pillow` | `13.0.0` | MIT-CMU |
| Python | `platformdirs` | `4.11.2` | MIT |
| Python | `pluggy` | `1.6.0` | MIT |
| Python | `primp` | `1.3.1` | MIT |
| Python | `propcache` | `0.5.2` | Apache-2.0 |
| Python | `propcache` | `0.5.4` | Apache-2.0 |
| Python | `pycparser` | `3.0` | BSD-3-Clause |
| Python | `pycparser` | `3.12` | BSD-3-Clause |
| Python | `pydantic` | `2.13.4` | MIT |
| Python | `pydantic-core` | `2.46.4` | MIT |
| Python | `pydantic-settings` | `2.16.2` | MIT |
| Python | `pygments` | `2.20.0` | BSD-2-Clause |
| Python | `pyjwt` | `2.15.1` | MIT |
| Python | `pypdfium2` | `5.12.1` | BSD-3-Clause and Apache-2.0 (see wheel for PDFium and its dependency notices) |
| Python | `pytest` | `9.1.1` | MIT |
| Python | `pytest-asyncio` | `1.4.0` | Apache-2.0 |
| Python | `python-dateutil` | `2.9.0.post0` | Apache-2.0 OR BSD-3-Clause |
| Python | `python-docx` | `1.2.0` | MIT |
| Python | `python-dotenv` | `1.2.2` | BSD-3-Clause |
| Python | `python-multipart` | `0.0.33` | Apache-2.0 |
| Python | `python-pptx` | `1.0.2` | MIT |
| Python | `pywin32` | `312` | PSF (release metadata); the Windows wheel contains component licenses, including LGPL-2.1 for `adodbapi` and MIT for MAPIStubLibrary |
| Python | `pyyaml` | `6.0.3` | MIT |
| Python | `referencing` | `0.37.0` | MIT |
| Python | `regex` | `2026.6.28` | Apache-2.0 AND CNRI-Python |
| Python | `regex` | `2026.7.19` | Apache-2.0 AND CNRI-Python |
| Python | `requests` | `2.34.2` | Apache-2.0 |
| Python | `respx` | `0.23.1` | BSD-3-Clause |
| Python | `rpds-py` | `2026.9.1` | MIT |
| Python | `s3transfer` | `0.19.3` | Apache-2.0 |
| Python | `scikit-learn` | `1.9.0` | BSD-3-Clause |
| Python | `scipy` | `1.17.1` | BSD-3-Clause |
| Python | `scipy` | `1.18.0` | BSD-3-Clause |
| Python | `setuptools` | `84.2.1` | MIT |
| Python | `six` | `1.17.0` | MIT |
| Python | `sniffio` | `1.3.1` | MIT OR Apache-2.0 |
| Python | `socksio` | `1.0.0` | MIT |
| Python | `sqlalchemy` | `2.0.52` | MIT |
| Python | `sse-starlette` | `3.7.0` | BSD-3-Clause |
| Python | `starlette` | `1.3.1` | BSD-3-Clause |
| Python | `starlette` | `1.6.0` | BSD-3-Clause |
| Python | `tenacity` | `9.1.4` | Apache-2.0 |
| Python | `threadpoolctl` | `3.6.0` | BSD-3-Clause |
| Python | `tiktoken` | `0.13.0` | MIT |
| Python | `tinytag` | `2.3.0` | MIT |
| Python | `tokenizers` | `0.22.2` | Apache-2.0 |
| Python | `tqdm` | `4.68.3` | MPL-2.0 AND MIT |
| Python | `tqdm` | `4.70.0` | MPL-2.0 AND MIT |
| Python | `truststore` | `0.10.5` | MIT |
| Python | `typing-extensions` | `4.16.0` | PSF-2.0 |
| Python | `typing-inspect` | `0.9.0` | MIT |
| Python | `typing-inspection` | `0.4.2` | MIT |
| Python | `typing-inspection` | `0.4.3` | MIT |
| Python | `tzdata` | `2026.3` | Apache-2.0 |
| Python | `urllib3` | `2.8.0` | MIT |
| Python | `uvicorn` | `0.50.0` | BSD-3-Clause |
| Python | `uvicorn` | `0.52.1` | BSD-3-Clause |
| Python | `uvloop` | `0.22.1` | Apache Software License; MIT License |
| Python | `watchfiles` | `1.2.0` | MIT |
| Python | `websockets` | `16.0` | BSD-3-Clause |
| Python | `win32-setctime` | `1.2.0` | MIT |
| Python | `wrapt` | `2.3.0` | BSD-2-Clause |
| Python | `xlsxwriter` | `3.2.9` | BSD-2-Clause |
| Python | `yarl` | `1.25.1` | Apache-2.0 |
| Python | `zipp` | `4.1.2` | MIT |
| Node.js | `@a2ui/lit` | `0.15.0` | Apache-2.0 |
| Node.js | `@a2ui/web_core` | `0.15.0` | Apache-2.0 |
| Node.js | `@ai-sdk/provider` | `3.0.8` | Apache-2.0 |
| Node.js | `@biomejs/biome` | `2.6.8` | MIT OR Apache-2.0 |
| Node.js | `@biomejs/cli-android-arm64` | `2.6.8` | MIT OR Apache-2.0 |
| Node.js | `@biomejs/cli-android-x64` | `2.6.8` | MIT OR Apache-2.0 |
| Node.js | `@biomejs/cli-darwin-arm64` | `2.6.8` | MIT OR Apache-2.0 |
| Node.js | `@biomejs/cli-darwin-x64` | `2.6.8` | MIT OR Apache-2.0 |
| Node.js | `@biomejs/cli-linux-arm64` | `2.6.8` | MIT OR Apache-2.0 |
| Node.js | `@biomejs/cli-linux-arm64-musl` | `2.6.8` | MIT OR Apache-2.0 |
| Node.js | `@biomejs/cli-linux-x64` | `2.6.8` | MIT OR Apache-2.0 |
| Node.js | `@biomejs/cli-linux-x64-musl` | `2.6.8` | MIT OR Apache-2.0 |
| Node.js | `@biomejs/cli-win32-arm64` | `2.6.8` | MIT OR Apache-2.0 |
| Node.js | `@biomejs/cli-win32-x64` | `2.6.8` | MIT OR Apache-2.0 |
| Node.js | `@epic-web/invariant` | `1.0.0` | MIT |
| Node.js | `@esbuild/aix-ppc64` | `0.28.1` | MIT |
| Node.js | `@esbuild/android-arm` | `0.28.1` | MIT |
| Node.js | `@esbuild/android-arm64` | `0.28.1` | MIT |
| Node.js | `@esbuild/android-x64` | `0.28.1` | MIT |
| Node.js | `@esbuild/darwin-arm64` | `0.28.1` | MIT |
| Node.js | `@esbuild/darwin-x64` | `0.28.1` | MIT |
| Node.js | `@esbuild/freebsd-arm64` | `0.28.1` | MIT |
| Node.js | `@esbuild/freebsd-x64` | `0.28.1` | MIT |
| Node.js | `@esbuild/linux-arm` | `0.28.1` | MIT |
| Node.js | `@esbuild/linux-arm64` | `0.28.1` | MIT |
| Node.js | `@esbuild/linux-ia32` | `0.28.1` | MIT |
| Node.js | `@esbuild/linux-loong64` | `0.28.1` | MIT |
| Node.js | `@esbuild/linux-mips64el` | `0.28.1` | MIT |
| Node.js | `@esbuild/linux-ppc64` | `0.28.1` | MIT |
| Node.js | `@esbuild/linux-riscv64` | `0.28.1` | MIT |
| Node.js | `@esbuild/linux-s390x` | `0.28.1` | MIT |
| Node.js | `@esbuild/linux-x64` | `0.28.1` | MIT |
| Node.js | `@esbuild/netbsd-arm64` | `0.28.1` | MIT |
| Node.js | `@esbuild/netbsd-x64` | `0.28.1` | MIT |
| Node.js | `@esbuild/openbsd-arm64` | `0.28.1` | MIT |
| Node.js | `@esbuild/openbsd-x64` | `0.28.1` | MIT |
| Node.js | `@esbuild/openharmony-arm64` | `0.28.1` | MIT |
| Node.js | `@esbuild/sunos-x64` | `0.28.1` | MIT |
| Node.js | `@esbuild/win32-arm64` | `0.28.1` | MIT |
| Node.js | `@esbuild/win32-ia32` | `0.28.1` | MIT |
| Node.js | `@esbuild/win32-x64` | `0.28.1` | MIT |
| Node.js | `@hono/node-server` | `2.1.6` | MIT |
| Node.js | `@jridgewell/sourcemap-codec` | `1.5.5` | MIT |
| Node.js | `@lit-labs/signals` | `0.3.0` | BSD-3-Clause |
| Node.js | `@lit-labs/ssr-dom-shim` | `1.6.0` | BSD-3-Clause |
| Node.js | `@lit/context` | `1.1.6` | BSD-3-Clause |
| Node.js | `@lit/reactive-element` | `2.1.2` | BSD-3-Clause |
| Node.js | `@modelcontextprotocol/sdk` | `1.32.0` | MIT |
| Node.js | `@msgpackr-extract/msgpackr-extract-darwin-arm64` | `3.0.4` | MIT |
| Node.js | `@msgpackr-extract/msgpackr-extract-darwin-x64` | `3.0.4` | MIT |
| Node.js | `@msgpackr-extract/msgpackr-extract-linux-arm` | `3.0.4` | MIT |
| Node.js | `@msgpackr-extract/msgpackr-extract-linux-arm64` | `3.0.4` | MIT |
| Node.js | `@msgpackr-extract/msgpackr-extract-linux-x64` | `3.0.4` | MIT |
| Node.js | `@msgpackr-extract/msgpackr-extract-win32-x64` | `3.0.4` | MIT |
| Node.js | `@opencode-ai/plugin` | `1.18.25` | MIT |
| Node.js | `@opencode-ai/sdk` | `1.18.25` | MIT |
| Node.js | `@preact/signals-core` | `1.14.5` | MIT |
| Node.js | `@rollup/rollup-android-arm-eabi` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-android-arm64` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-darwin-arm64` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-darwin-x64` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-freebsd-arm64` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-freebsd-x64` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-linux-arm-gnueabihf` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-linux-arm-musleabihf` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-linux-arm64-gnu` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-linux-arm64-musl` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-linux-loong64-gnu` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-linux-loong64-musl` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-linux-ppc64-gnu` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-linux-ppc64-musl` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-linux-riscv64-gnu` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-linux-riscv64-musl` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-linux-s390x-gnu` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-linux-x64-gnu` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-linux-x64-musl` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-openbsd-x64` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-openharmony-arm64` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-win32-arm64-msvc` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-win32-ia32-msvc` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-win32-x64-gnu` | `4.60.3` | MIT |
| Node.js | `@rollup/rollup-win32-x64-msvc` | `4.60.3` | MIT |
| Node.js | `@silvia-odwyer/photon-node` | `0.3.4` | Apache-2.0 |
| Node.js | `@standard-schema/spec` | `1.1.0` | MIT |
| Node.js | `@types/bun` | `1.3.14` | MIT |
| Node.js | `@types/chai` | `5.2.3` | MIT |
| Node.js | `@types/deep-eql` | `4.0.2` | MIT |
| Node.js | `@types/estree` | `1.0.8` | MIT |
| Node.js | `@types/node` | `20.19.43` | MIT |
| Node.js | `@types/node` | `22.19.7` | MIT |
| Node.js | `@types/node` | `26.6.6` | MIT |
| Node.js | `@types/trusted-types` | `2.0.7` | MIT |
| Node.js | `@vitest/expect` | `4.1.12` | MIT |
| Node.js | `@vitest/mocker` | `4.1.12` | MIT |
| Node.js | `@vitest/pretty-format` | `4.1.12` | MIT |
| Node.js | `@vitest/runner` | `4.1.12` | MIT |
| Node.js | `@vitest/snapshot` | `4.1.12` | MIT |
| Node.js | `@vitest/spy` | `4.1.12` | MIT |
| Node.js | `@vitest/utils` | `4.1.12` | MIT |
| Node.js | `accepts` | `2.0.0` | MIT |
| Node.js | `ajv` | `8.20.0` | MIT |
| Node.js | `ajv-formats` | `3.0.1` | MIT |
| Node.js | `assertion-error` | `2.0.1` | MIT |
| Node.js | `body-parser` | `2.4.0` | MIT |
| Node.js | `bun-types` | `1.3.14` | MIT |
| Node.js | `bytes` | `3.1.2` | MIT |
| Node.js | `call-bind-apply-helpers` | `1.0.2` | MIT |
| Node.js | `call-bound` | `1.0.4` | MIT |
| Node.js | `chai` | `6.3.0` | MIT |
| Node.js | `content-disposition` | `2.0.1` | MIT |
| Node.js | `content-type` | `1.0.5` | MIT |
| Node.js | `content-type` | `2.1.0` | MIT |
| Node.js | `convert-source-map` | `2.0.0` | MIT |
| Node.js | `cookie` | `0.7.2` | MIT |
| Node.js | `cookie-signature` | `1.2.2` | MIT |
| Node.js | `cors` | `2.8.6` | MIT |
| Node.js | `croner` | `9.1.0` | MIT |
| Node.js | `cross-env` | `10.1.0` | MIT |
| Node.js | `cross-spawn` | `7.1.2` | MIT |
| Node.js | `debug` | `4.4.3` | MIT |
| Node.js | `depd` | `2.0.0` | MIT |
| Node.js | `detect-libc` | `2.1.2` | Apache-2.0 |
| Node.js | `dunder-proto` | `1.0.1` | MIT |
| Node.js | `ee-first` | `1.1.1` | MIT |
| Node.js | `effect` | `4.0.0-beta.103` | MIT |
| Node.js | `encodeurl` | `2.0.3` | MIT |
| Node.js | `es-define-property` | `1.0.1` | MIT |
| Node.js | `es-errors` | `1.3.0` | MIT |
| Node.js | `es-module-lexer` | `2.3.2` | MIT |
| Node.js | `es-object-atoms` | `1.1.2` | MIT |
| Node.js | `esbuild` | `0.28.1` | MIT |
| Node.js | `escape-html` | `1.0.3` | MIT |
| Node.js | `estree-walker` | `3.0.3` | MIT |
| Node.js | `etag` | `1.8.1` | MIT |
| Node.js | `eventsource` | `3.0.7` | MIT |
| Node.js | `eventsource-parser` | `3.1.1` | MIT |
| Node.js | `expect-type` | `1.4.0` | Apache-2.0 |
| Node.js | `express` | `5.3.0` | MIT |
| Node.js | `express-rate-limit` | `8.7.5` | MIT |
| Node.js | `fast-check` | `4.10.2` | MIT |
| Node.js | `fast-check` | `4.11.0` | MIT |
| Node.js | `fast-deep-equal` | `3.1.3` | MIT |
| Node.js | `fast-uri` | `3.1.9` | BSD-3-Clause |
| Node.js | `fdir` | `6.5.0` | MIT |
| Node.js | `finalhandler` | `2.1.1` | MIT |
| Node.js | `find-my-way-ts` | `0.1.6` | MIT |
| Node.js | `forwarded` | `0.2.0` | MIT |
| Node.js | `fresh` | `2.0.0` | MIT |
| Node.js | `fsevents` | `2.3.3` | MIT |
| Node.js | `function-bind` | `1.1.2` | MIT |
| Node.js | `get-intrinsic` | `1.3.0` | MIT |
| Node.js | `get-proto` | `1.0.1` | MIT |
| Node.js | `get-tsconfig` | `4.14.0` | MIT |
| Node.js | `gopd` | `1.2.0` | MIT |
| Node.js | `has-symbols` | `1.1.0` | MIT |
| Node.js | `hasown` | `2.0.4` | MIT |
| Node.js | `hono` | `4.13.23` | MIT |
| Node.js | `http-errors` | `2.0.1` | MIT |
| Node.js | `iconv-lite` | `0.7.3` | MIT |
| Node.js | `ignore` | `7.0.17` | MIT |
| Node.js | `inherits` | `2.0.4` | ISC |
| Node.js | `ini` | `7.0.0` | ISC |
| Node.js | `ip-address` | `10.7.6` | MIT |
| Node.js | `ipaddr.js` | `1.9.1` | MIT |
| Node.js | `is-promise` | `4.0.0` | MIT |
| Node.js | `isexe` | `2.0.0` | ISC |
| Node.js | `jiti` | `2.6.1` | MIT |
| Node.js | `jose` | `6.2.18` | MIT |
| Node.js | `jsesc` | `3.1.0` | MIT |
| Node.js | `json-schema` | `0.4.0` | (AFL-2.1 OR BSD-3-Clause) |
| Node.js | `json-schema-traverse` | `1.0.0` | MIT |
| Node.js | `json-schema-typed` | `8.0.2` | BSD-2-Clause |
| Node.js | `jsonc-parser` | `3.3.1` | MIT |
| Node.js | `kubernetes-types` | `1.30.0` | Apache-2.0 |
| Node.js | `lightningcss` | `1.30.2` | MPL-2.0 |
| Node.js | `lightningcss-android-arm64` | `1.30.2` | MPL-2.0 |
| Node.js | `lightningcss-darwin-arm64` | `1.30.2` | MPL-2.0 |
| Node.js | `lightningcss-darwin-x64` | `1.30.2` | MPL-2.0 |
| Node.js | `lightningcss-freebsd-x64` | `1.30.2` | MPL-2.0 |
| Node.js | `lightningcss-linux-arm-gnueabihf` | `1.30.2` | MPL-2.0 |
| Node.js | `lightningcss-linux-arm64-gnu` | `1.30.2` | MPL-2.0 |
| Node.js | `lightningcss-linux-arm64-musl` | `1.30.2` | MPL-2.0 |
| Node.js | `lightningcss-linux-x64-gnu` | `1.30.2` | MPL-2.0 |
| Node.js | `lightningcss-linux-x64-musl` | `1.30.2` | MPL-2.0 |
| Node.js | `lightningcss-win32-arm64-msvc` | `1.30.2` | MPL-2.0 |
| Node.js | `lightningcss-win32-x64-msvc` | `1.30.2` | MPL-2.0 |
| Node.js | `lit` | `3.3.3` | BSD-3-Clause |
| Node.js | `lit-element` | `4.2.2` | BSD-3-Clause |
| Node.js | `lit-html` | `3.3.3` | BSD-3-Clause |
| Node.js | `magic-string` | `0.30.21` | MIT |
| Node.js | `math-intrinsics` | `1.1.0` | MIT |
| Node.js | `media-typer` | `1.1.1` | MIT |
| Node.js | `merge-descriptors` | `2.0.0` | MIT |
| Node.js | `mime-db` | `1.54.0` | MIT |
| Node.js | `mime-types` | `3.0.2` | MIT |
| Node.js | `ms` | `2.1.3` | MIT |
| Node.js | `msgpackr` | `2.0.4` | MIT |
| Node.js | `msgpackr` | `2.1.0` | MIT |
| Node.js | `msgpackr-extract` | `3.0.4` | MIT |
| Node.js | `multipasta` | `0.2.8` | MIT |
| Node.js | `multipasta` | `0.2.9` | MIT |
| Node.js | `nanoid` | `3.3.19` | MIT |
| Node.js | `negotiator` | `1.1.0` | MIT |
| Node.js | `node-gyp-build-optional-packages` | `5.2.2` | MIT |
| Node.js | `object-assign` | `4.1.1` | MIT |
| Node.js | `object-inspect` | `1.14.0` | MIT |
| Node.js | `obug` | `2.2.1` | MIT |
| Node.js | `on-finished` | `2.4.2` | MIT |
| Node.js | `once` | `1.4.0` | ISC |
| Node.js | `parseurl` | `1.3.3` | MIT |
| Node.js | `path-key` | `3.1.1` | MIT |
| Node.js | `path-to-regexp` | `8.4.2` | MIT |
| Node.js | `pathe` | `2.0.3` | MIT |
| Node.js | `picocolors` | `1.1.1` | ISC |
| Node.js | `picomatch` | `4.0.4` | MIT |
| Node.js | `pkce-challenge` | `5.0.2` | MIT |
| Node.js | `postcss` | `8.5.28` | MIT |
| Node.js | `proxy-addr` | `2.0.8` | MIT |
| Node.js | `pure-rand` | `8.4.1` | MIT |
| Node.js | `pure-rand` | `8.4.2` | MIT |
| Node.js | `qs` | `6.17.1` | BSD-3-Clause |
| Node.js | `range-parser` | `1.3.0` | MIT |
| Node.js | `raw-body` | `3.0.2` | MIT |
| Node.js | `redos-detector` | `6.1.4` | MIT |
| Node.js | `regjsparser` | `0.13.0` | BSD-2-Clause |
| Node.js | `require-from-string` | `2.0.2` | MIT |
| Node.js | `resolve-pkg-maps` | `1.0.0` | MIT |
| Node.js | `rollup` | `4.60.3` | MIT |
| Node.js | `router` | `2.3.0` | MIT |
| Node.js | `safer-buffer` | `2.1.2` | MIT |
| Node.js | `send` | `1.2.1` | MIT |
| Node.js | `serve-static` | `2.2.1` | MIT |
| Node.js | `setprototypeof` | `1.2.0` | ISC |
| Node.js | `shebang-command` | `2.0.0` | MIT |
| Node.js | `shebang-regex` | `3.0.0` | MIT |
| Node.js | `side-channel` | `1.1.1` | MIT |
| Node.js | `side-channel-list` | `1.0.1` | MIT |
| Node.js | `side-channel-map` | `1.0.1` | MIT |
| Node.js | `side-channel-weakmap` | `1.0.2` | MIT |
| Node.js | `siginfo` | `2.0.0` | ISC |
| Node.js | `signal-polyfill` | `0.2.2` | Apache-2.0 |
| Node.js | `signal-utils` | `0.21.1` | MIT |
| Node.js | `source-map-js` | `1.2.4` | BSD-3-Clause |
| Node.js | `stackback` | `0.0.2` | MIT |
| Node.js | `statuses` | `2.0.2` | MIT |
| Node.js | `std-env` | `4.3.0` | MIT |
| Node.js | `tinybench` | `2.9.0` | MIT |
| Node.js | `tinyexec` | `1.3.1` | MIT |
| Node.js | `tinyglobby` | `0.2.15` | MIT |
| Node.js | `tinyrainbow` | `3.2.0` | MIT |
| Node.js | `toidentifier` | `1.0.1` | MIT |
| Node.js | `toml` | `5.0.1` | MIT |
| Node.js | `tsx` | `4.21.0` | MIT |
| Node.js | `type-is` | `2.1.0` | MIT |
| Node.js | `typescript` | `5.9.3` | Apache-2.0 |
| Node.js | `undici-types` | `6.21.0` | MIT |
| Node.js | `undici-types` | `8.9.0` | MIT |
| Node.js | `unpipe` | `1.0.0` | MIT |
| Node.js | `uuid` | `11.1.1` | MIT |
| Node.js | `uuid` | `14.0.2` | MIT |
| Node.js | `validate-color` | `2.2.4` | MIT |
| Node.js | `vary` | `1.1.2` | MIT |
| Node.js | `vite` | `6.4.6` | MIT |
| Node.js | `vitest` | `4.1.12` | MIT |
| Node.js | `which` | `2.0.2` | ISC |
| Node.js | `why-is-node-running` | `2.3.0` | MIT |
| Node.js | `wrappy` | `1.0.2` | ISC |
| Node.js | `yaml` | `2.9.0` | ISC |
| Node.js | `yaml` | `2.9.1` | ISC |
| Node.js | `zod` | `3.25.76` | MIT |
| Node.js | `zod` | `4.1.8` | MIT |
| Node.js | `zod` | `4.6.6` | MIT |
| Node.js | `zod-to-json-schema` | `3.25.2` | ISC |
<!-- END GENERATED DEPENDENCY LICENSES -->
