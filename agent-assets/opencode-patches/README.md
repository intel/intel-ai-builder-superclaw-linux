# OpenCode source patch

`superclaw.patch` is one generated unified diff against public OpenCode **v1.18.25**
(`cb7d8b2f5e44876ef98b661dc10590c915af3a9f`). It preserves the `packages/` tree
of the previous runtime pin `80d820a1556b2aae0f2d34ff4be438b678dfdae1`.
The internal fork's workflow changes and overview document are not build inputs.

The embedded `models-dev.json` is intentionally `{}`. The previous fork binary embedded a
full models.dev snapshot; it is not used because Runtime supplies the only enabled provider
(`llmrouter`), which models.dev does not list, with its model metadata explicitly, and
disables models.dev fetching. Keeping this input local avoids downloading a changing catalog
during compilation. The Adapter pin suite verifies real requests with that catalog.
The `latest` build channel keeps the existing `opencode.db` filename.

## Why the patch exists

| Changes retained | Verification in the patched source | Removal condition |
|---|---|---|
| Shared request/compaction budgets, summary input fitted to the summarizer's window, required context limits, live LRM local context, opt-in LRM output clamping, local Read budget and token-estimate anchor based on LRM's `x-lrm-prompt-tokens` count | `packages/opencode/test/session/{overflow,output-budget,compaction,llm,prompt}.test.ts`, `test/provider/llmrouter-local-context.test.ts` | Upstream implements the paired LRM budget contract and the Adapter pin suite passes |
| Digit/Chinese token estimates and pixel-based inline-image estimates, including the Qwen3-VL grid | `packages/core/test/token.test.ts`, `packages/opencode/test/tool/read.test.ts` | Upstream estimates satisfy the same request and Read budget tests |
| Fail-fast only for confirmed paired LRM timeouts; preserve other retries | `packages/opencode/test/session/retry.test.ts`, Runtime's `lrm-timeout.test.ts` | Upstream provides equivalent opt-in behavior and the real LRM tests pass |
| Small-model text tool calls, argument repair, doom-loop handling and final-step tool removal | `packages/opencode/test/session/{llm-textcall,llm-repair,doom-loop,prompt}.test.ts` | Equivalent upstream behavior passes these tests |
| Minimal/default tiers: one undated system message, and each user message prefixed with its own `[Sent on <date>]`, so strict local chat templates accept the request and the prompt-cache prefix survives across turns and days | `packages/opencode/test/session/{prompt,compaction}.test.ts` | Upstream sends a single cache-stable system message and dates user messages |
| Plugin ordering and hook error isolation, read-only config support | `packages/opencode/test/{plugin/trigger,config/config,config/plugin}.test.ts` | Upstream preserves blocking hooks and supports read-only profiles |
| Session search, MCP tool discovery, physical-model telemetry, existing UI/OAuth customizations | `packages/opencode/test/server/{session-search,httpapi-mcp,httpapi-mcp-oauth}.test.ts` and session tests | Consumers no longer require the customization or upstream supplies it |

Keep these changes together in this single patch. Do not recreate the private fork
as a patch series. On an upstream update, rebase this diff, remove upstreamed hunks,
regenerate it with `git diff --binary --full-index`, and update the source lock and
`PIN`. Do not edit the upstream submodule in place to build a deployment image.

## Verification

The source builder checks the source lock and patch hash, fetches the public commit
into a separate build directory, and uses `git apply --check` followed by `git apply`.
An incompatible patch fails the build; there is no fuzzy or three-way fallback.
See [the agent asset guide](../README.md#source-and-version) for build and pin-test
commands. The patch includes its original regression tests; test those from their
package directories in the prepared source checkout.

Replacing the delivery mechanism does not upgrade the native protocol or database
schema. Roll back the image to roll back code; restore a pre-upgrade volume snapshot
if a later upstream update migrates persistent data.
