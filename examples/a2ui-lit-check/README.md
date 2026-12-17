<!-- SPDX-License-Identifier: Apache-2.0 -->
# Official A2UI renderer compatibility check

Optional host-only check of the generated SuperClaw catalog and contract fixtures with
`@a2ui/web_core@0.15.0` and `@a2ui/lit@0.15.0`. This independent Bun package is not in the pnpm
workspace, not included in the container image, and not a dependency of the Runtime demo.
Repeat the browser check whenever the catalog changes.

Start a Runtime, upload a PNG/JPEG/GIF/WebP workspace image through its Files API, then:

```sh
cd examples/a2ui-lit-check
bun install --frozen-lockfile
export SUPERCLAW_A2UI_IMAGE_PATH=images/example.png
# In token mode, read the service credential without putting it in shell history:
read -rs SUPERCLAW_DEMO_TOKEN; export SUPERCLAW_DEMO_TOKEN
bun run typecheck
bun start
```

Open `http://127.0.0.1:18082/` in Chrome. Optional port overrides are `SUPERCLAW_A2UI_CHECK_PORT`
and `SUPERCLAW_DEMO_RUNTIME_PORT` (default `18080`). The default demo token is only for a matching
trusted local demo instance. Credentials stay in the host proxy, never in browser configuration or requests.
The proxy accepts only same-origin GET requests for the Runtime workspace file-content endpoint.

The page loads `shared/contracts/generated/a2ui/superclaw-catalog-v1.json`, the catalog delivered to
clients byte for byte, using `Catalog.fromJson(..., "1.0")` and a strict `MessageProcessor`. Card, Column and Text use the official Basic v1 implementations;
Carousel renders arbitrary child components, and Image resolves `workspace:` through the proxy with
image-header detection. The fixtures' remote URLs are replaced with a deterministic localhost PNG,
and their workspace URL uses `SUPERCLAW_A2UI_IMAGE_PATH`; no fixture files are changed. This tests
renderer compatibility, **not Internet image reachability**. Unsupported messages remove any empty
surface left by the processor and show the tool summary; missing images show alternative text.

Record the Chrome/dependency versions, console-error and decoded-image checks, and browser
Authorization-header checks with the acceptance evidence of the catalog change.
Keep screenshots and machine-readable results outside the repository.
The `window.a2uiCheck` test hook permits duplicate/invalid message checks without involving a model.
