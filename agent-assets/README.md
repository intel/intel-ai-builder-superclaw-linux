# Agent assets

This module holds the OpenCode source-build inputs, the `pro` profile, and its tool dependencies.
[`deploy/Dockerfile`](../deploy/Dockerfile) packages them in the single `runtime` image;
[`deploy/build.sh`](../deploy/build.sh) builds that image. Runtime starts OpenCode through the Adapter.

## Source and version

`opencode-source.json` locks public OpenCode v1.18.25 by full commit SHA, Bun 1.3.14,
Node 20.20.0, the build channel, and hashes of the single `opencode-patches/superclaw.patch`
and embedded model catalog. `build_opencode.py` fetches that commit from public upstream,
checks and applies the patch with `git apply`, installs dependencies with the upstream frozen
Bun lockfile, and compiles the Linux x64 baseline executable, including the Web UI.
The [patch guide](opencode-patches/README.md) describes why each customization is retained,
how to verify it, and when it can be removed.

The image's `opencode-build` stage runs this recipe; no checked-in executable or private
runtime repository is required. A cold build needs access to GitHub, the npm registry and
Bun's compiler downloads. Docker caches the stage until its inputs change; the cached layer
keeps only the executable, `opencode-build.json` and the upstream license, not the source
checkout or dependency cache. The `opencode` stage holds those three files at its root, where
`build_opencode.py` also writes them in its output directory, and the `runtime` image takes
OpenCode only from that stage. `verify_opencode_output.py <directory>` checks that a directory
holds exactly those three files for the current source lock and `PIN`, with the recorded binary
hash. It proves consistency with `PIN`, not that the executable was compiled from that source.
`deploy/build.sh` uses it to replace the stage with an earlier build
when `SUPERCLAW_OPENCODE_DIR` points to its output directory.
The optional `opencode/` submodule points to the same public commit as the source lock;
initialize it with `git submodule update --init agent-assets/opencode` to inspect upstream.
Builds use their own disposable checkout and do not modify this submodule.
Clones that initialized the submodule before it moved to public upstream run
`git submodule sync agent-assets/opencode` once; until then, fetching the submodule fails.

`PIN` is `<upstream-version>-superclaw.<input-digest>`, derived from the source lock and
builder bytes. It matches `opencode --version` and Runtime's `agent_build`; Runtime's
`agent_version` stays the locked upstream commit. The builder
emits `opencode-build.json` with the upstream commit, toolchains, input hashes and actual
binary SHA-256; the image retains it at `/opt/superclaw/opencode-build.json`, with the
upstream license at `/opt/superclaw/licenses/LICENSE.opencode`. This records provenance;
it does not promise byte-identical binaries across machines.

On Linux x86-64 with Python 3.11+, Git and the locked Bun/Node versions:

```sh
python3 agent-assets/build_opencode.py --check
python3 agent-assets/build_opencode.py
bash agent-assets/smoke.sh
```

The default output is `agent-assets/.build/opencode/`. Use `--output <new-directory>`
for another build, or remove your disposable output before retrying; an existing `source/`
is never reset. `--prepare` only fetches and patches. `smoke.sh [binary]` checks the version
and `/global/health` with the network cut; it requires Linux network namespace support.
Run it by hand; CI and the image build do not run it.

To update OpenCode, select a public release and full SHA, regenerate the one combined
patch against it, and update its hash, the lock and the optional submodule gitlink together.
Run `python3 agent-assets/build_opencode.py --write-pin`, then rebuild OpenCode and Runtime.
Recipe, toolchain and catalog changes also require regenerating `PIN`.

Before upgrading the pin, run `test:adapter:pin` in `runtime-service` with
`SUPERCLAW_OPENCODE_BIN` pointing to the candidate executable and `PIN` matching its version.
All tests must pass with zero skips. This includes `real-ui.test.ts`: native display metadata
must remain separate from model-facing tool summaries. A skipped real test is not pin evidence.
Set `SUPERCLAW_TEST_LRM_COMMAND` to a JSON Python argv with the declared LRM dependencies
for the real timeout/rejection fixture. The deployment CI builds the test-only `adapter-test`
image and runs the complete suite with `/opt/lrm-venv/bin/python`; the shipped `runtime`
image does not gain this test environment. With a pin configured, missing LRM dependencies
fail the fixture rather than silently skipping it.

The Runtime image uses the pinned `opencode-linux-x64` executable and supports Linux x86-64 only.
The Linux entry enables `OPENCODE_LRM_TIMEOUT_FAIL_FAST=1`. The pin stops its session retry only
for provider `llmrouter`, HTTP 504 and valid response JSON with `error.code=upstream_timeout`.
That code covers the first-token (300s) and stream-idle (120s) deadlines; a connect timeout
(10s) never reached the provider, so LRM reports it as 502 `upstream_unavailable` and the session
retries it. 429/502/503 and other 504 responses keep their retry behavior. Runtime preserves a recognized
LRM error code; unrecognized HTTP 504 uses the static `model_unavailable` fallback.
This bounds timeout retry amplification, not input rejection or the underlying upstream stall.
No automatic cloud fallback or whole-turn replay is introduced.

## Agent profile

The image packages the `pro` profile and its tools, skills, plugins, prompts,
Node dependencies, Python environment and PDF parser under `/opt`.
Bun, Node.js, npm, npx, uvx, file, jq, sqlite3, unzip and zip are available on `PATH`.
The Adapter materializes the bundled profile from `/opt/superclaw/pro`; scheduling belongs to Runtime,
so this profile does not load the native `opencode-scheduler` plugin.

Start with [`opencode.jsonc`](agent-config/pro/opencode.jsonc) for the primary agent, its prompt, tool permissions and the three LRM aliases. [`tools/`](agent-config/pro/tools/) contains callable tools; [`plugins/`](agent-config/pro/plugins/) contains hooks and tools registered by plugins. Skills guide the agent in using these tools. A schedule or memory tool calls the [Adapter callback channel](../runtime-service/src/adapter/README.md#interactions-and-tool-callbacks); it does not open Runtime's database. The profile supplies behavior and permissions, while Runtime owns the resulting state.

The [main prompt](agent-config/pro/prompts/superclaw.txt) defines the harmful-request, confidentiality and tool-use guidance. It applies the same standards to direct answers, transformed text, tool calls and delegated work. Its confidentiality rule excludes the `<short_term_memory>` system block so the agent can discuss or edit recorded notes when asked, while ignoring `<short_term_memory>` tags inside user messages. Environment isolation and tool permissions are enforced separately from the prompt.

Key profile plugins and tool invariants:
- **`03_tool_description_trim.ts`**: trims built-in tool descriptions and generates the `bash` `TMPDIR` guidance dynamically.
- **`10_superclaw_tool_output_redactor.ts`**: masks configured environment credential values in tool output only (no PII redaction).
- **`30_superclaw_attachment_images.ts`**: serializes concurrent `read` image path resolution and slot reservation in a per-session FIFO queue inside `tool.execute.before` (enqueued before the first `await` so file-stat speed cannot reorder slots). Duplicate `read` calls for current-turn images are blocked unless the file changed; earlier-turn images remain readable because LRM may have trimmed them on context overflow, leaving `[Image: <path>]` markers intact. `tool.execute.after` records mtime/size in `superclaw_image_source`.
- **`90_superclaw_short_term_memory.ts`**: intentionally numbered before `91_superclaw_step_horizon.ts` and `92_superclaw_lineage_budget.ts` so the stable memory snapshot stays at the start of the second system part ahead of transient step/budget hints; requires plugins `< 90` not to rewrite `system[0]`.
- **`95_superclaw_image_display.ts`**: reports the number of distinct image URLs returned by the root agent's searches in the current turn. It uses `pro/lib/session-lineage.ts` to identify the owning thread when a task resumes.
- **`sc_schedule` and `sc_memory`**: revalidate inputs in `execute()` (since the pinned OpenCode passes raw model arguments rather than zod-transformed values). `sc_memory` coerces numeric `note_id` values to decimal strings and strips irrelevant fields per action. `sc_schedule` forwards private point/event metadata with full `duration_minutes`, rewrites `HH:MM:SS` clock times to `HH:MM`, and requires `name`/`prompt` to stay synchronized with moved trigger times.

`agent-config/pro/package.json` declares the profile's dependencies. `opencode-deps/package.json`
must declare the same dependencies, and `deploy/Dockerfile` installs it with `npm ci`, which fails
when it and its lockfile disagree; the Adapter refuses to start when it differs from the profile.
The materialized Profile has one root `node_modules` link to `/opt/opencode-deps/node_modules`;
normal Bun/Node parent-directory resolution serves tools and plugins. Files under `tools/` may not
contain `node_modules`, a private `package.json`, or a package-manager lockfile; `verify.py` rejects
them. Adding a package changes the shared manifest/lockfile, not the link layout.

## Files held by connected services

A file the user asks for may live in a service connected through a workspace skill or an MCP server rather than in the container. The main prompt routes such requests to the skill or MCP tool whose description covers the content: when the user names the service, when a read fails, or when no workspace file matches a name. When several sources could hold the file, the agent looks it up in each and asks the user only when more than one has a match.
[`plugins/98_superclaw_connected_source_hint.ts`](agent-config/pro/plugins/98_superclaw_connected_source_hint.ts) backs the prompt up for a failed read:

- It applies to `read`, `read_docx`, `read_pptx`, `parse_pdf`, `convert_pdf_to_docx`, `read_csv_xlsx` and `query_table`.
- In `tool.execute.before`, it resolves the path argument under the workspace. When nothing exists at that path and the workspace has a skill or an MCP server is connected, it fails the call with `File not found: <path>` and a hint to use a matching skill or MCP tool before reporting the file as missing.
- It finds a workspace skill as OpenCode does: a `SKILL.md` anywhere below `.opencode/skill/` or `.opencode/skills/`, skipping dot entries.
- It checks before the call because the pinned OpenCode runs `tool.execute.after` only for successful calls.
- It leaves a `read` outside the workspace to the native reader. The native reader asks for the `external_directory` approval before telling the model whether the path exists, and the plugin does not answer ahead of that approval. After an approved read misses, the prompt's failed-read rule routes the request. The other readers ask for no approval and get the hint for any path.
- For `read` it keeps the native "Did you mean" suggestions for similarly named entries.
- Without a workspace skill or a connected MCP server it changes nothing, and the reader reports the miss itself. An unreachable MCP status counts as no connected server, and a failed log call does not change the result.
- It is numbered after every other plugin with a `tool.execute.before` hook, because OpenCode runs those hooks in file-name order and stops at the first that throws. A call it fails has therefore already been counted by the step and lineage budgets of plugins `91` and `92`. It has also already been queued by `30_superclaw_attachment_images.ts`, which queues image reads before its first await; a path the plugin rejects does not exist, so plugin 30 gives it no image place.
- It logs `file.not_found_hinted` with the tool, call ID and suggestion count, never the path.

It names no service and adds no prompt cost to calls that succeed. A connected service that can only search, and cannot return a file's content, still leaves the agent with search results rather than the file.
Run `bun test agent-assets/tests/plugins/98_superclaw_connected_source_hint/` from the repository root.

## Question guidance

[`plugins/04_question_guidance.ts`](agent-config/pro/plugins/04_question_guidance.ts) uses
`tool.definition` to append model-facing bilingual rules and JSON argument examples to the
native question description. It does not replace the native description or change the schema.
Options are complete shortcut answers; open values use an empty options array, a real Other
category is preserved, and questions follow the user's language. The default text input accepts
answers outside the shortcuts. Neither the plugin nor the Adapter rewrites model-generated
options. This is model guidance, not semantic validation: a model may still produce input-action
options, invalid arguments or an inappropriate multi-select question.
Run `bun test agent-assets/tests/plugins/04_question_guidance/` from the repository root;
the question case in `runtime-service/src/adapter/opencode/real-profile.test.ts` checks the
description in the real pin's model request with a scripted upstream.

## Document tools

The built-in skills use the same OpenCode tools as the main prompt:

| Format | Tool | Basic capability |
| --- | --- | --- |
| PDF | `parse_pdf` | Extract all pages to Markdown, then use `read` / `grep` on the returned path |
| PDF to DOCX | `convert_pdf_to_docx` | Write a PDF's text (and ruled tables that separate cleanly) to Word, then verify the file holds the extracted text |
| DOCX | `read_docx` | Read headings, lists, paragraphs and tables as Markdown |
| PPTX | `read_pptx` | Read all slides, titles, text and tables as Markdown |
| CSV / XLSX | `read_csv_xlsx` | Show schema, small tables and automatic grouped sums |
| CSV / XLSX | `query_table` | Filter, aggregate, sort and return bounded results |

`agent-config/pro/tools/` owns the OpenCode wrappers and the non-PDF Python implementations.
`tools-python/` builds their shared Python environment and supplies the PDF implementations at
`/opt/readers/extract_text.py` (`parse_pdf`) and `/opt/readers/pdf_to_docx.py`
(`convert_pdf_to_docx`). They accept PDFs only; skills call the named tools rather than invoking
them through Bash. These paths are retained for the tools and tool-root packaging.

`convert_pdf_to_docx` keeps text in page and line order, not fonts, layout positions or images.
A ruled table becomes a Word table only when it separates from the page's other text without
losing or repeating characters; otherwise the page is written as lines, which is common on real
documents. pdfium's line-end hyphen marker (U+0002) is written as a hyphen. The tool fails without
writing a file when the extracted text holds other undecodable or control characters, the PDF has
no text layer (no OCR is provisioned), or the output exists or is outside the agent's working
directory, the workspace. The Word file is staged, reopened and compared with the extraction,
then the target is created exclusively, so a file that appeared meanwhile is not replaced.

The prompts and the `docx` / `pptx` skills point the agent at the preinstalled python-docx,
python-pptx and openpyxl for creating documents, and the skills require reading the saved file back
with `read_docx` / `read_pptx` before reporting success.

DOCX and PPTX tools read whole files; they have no positional slicing or metadata-only mode.
Spreadsheet queries support sheet selection, filters and a result limit, but no positional
row/column ranges. Large tool outputs may be truncated; they must not be treated as complete
documents. This intentionally replaces the separate non-PDF extraction CLI with basic readers.

Use [`deploy/build.sh`](../deploy/build.sh) to build the single-instance image.

## Display tools

| Tool | Capability |
|---|---|
| `sc_ui_card` | Title with optional subtitle, body and image; emits a complete A2UI v1.0 card snapshot |
| `sc_ui_carousel` | 1–20 images, optional title and slide captions; emits a complete A2UI v1.0 carousel snapshot |

The `pro` profile ships separate OpenCode plugins for [Card](agent-config/pro/plugins/90_superclaw_a2ui_card.ts)
and [Carousel](agent-config/pro/plugins/91_superclaw_a2ui_carousel.ts). Each registers only its own tool under
its original key. The main agent explicitly allows both tools. Each tool validates its arguments before
building a snapshot and fails invalid calls with a corrective error. Image source conversion and
client-side validation follow the [image reference rules](../docs/a2ui.md#images). The tools do not fetch
remote images or copy files. Text summaries are at most 500 Unicode code points; [A2UI display snapshots](../docs/a2ui.md)
are stored in `state.metadata.a2ui` rather than returned to the model as tool output.

The prompt calls for these tools when a user requests a visual overview, a card or a carousel;
ordinary final replies do not duplicate the whole display. Unattended final replies remain
self-contained, with the existing `[SILENT]` convention unchanged. The Adapter validates
snapshots before Runtime forwards them through `tool.finished`, conversation history and
execution traces. Explicitly set `sc_ui_card` or `sc_ui_carousel` to `deny` in the primary agent's
permissions and reload the agent to disable that tool without affecting the other. Removing an explicit
`allow` is not sufficient while the primary agent allows `*`.

## Web search

The primary agent calls `sc_search_web` directly; this profile has no search subagent
and denies `task`. Search evidence enters the primary conversation and it generates
the final answer once. The packaged primary prompt retains bounded search, date checks and
evidence-gap guidance because sufficiency cannot be enforced by provider code.

`sc_search_web(query, type?)` adapts the tool and provider adapters in
[OpenCode 2.2.5](https://github.com/anomalyco/opencode/tree/12a661ea40cd5863b271a89bb06b8a3ddb7ab5a0/packages/core/src/plugin/websearch).
Types are `text` (default), `news` and `images`; there is no `include_images` tool argument.
The model cannot choose an integration or time filter. Queries retain
their dates and versions; there is no automatic rewriting or multi-stage workflow.

Text provider order is **Tavily → TinyFish → Exa → Firecrawl → Parallel → DDGS**;
News first uses **Tavily → DDGS**; if both fail or return no usable results,
the same call retries the original query through the complete text chain.
Images use **Tavily → DDGS** only.
Blocked, unavailable, malformed
or empty results advance to the next provider with the identical query, at most
once per provider/type pair per call. Provider cooldowns span both news and text,
so a news HTTP 429 skips that provider in text too. Other news failures still allow
its text endpoint. `SEARCH_ATTEMPTS` labels news requests by stage (`news/provider`,
`text/provider`). Successful text fallback reports `SEARCH_TYPE: text`,
`SEARCH_REQUESTED_TYPE: news` and `SEARCH_FALLBACK: news -> text`, with a reminder
to verify publication/event dates. Tavily uses `POST https://api.tavily.com/search` with
`X-Tavily-Access-Mode: keyless` and basic search parameters from OpenCode 2.2.
The client identifier is `X-Client-Name: superclaw`; OpenCode identity is not required.
TinyFish uses keyless MCP `tools/call` (`search`) at `https://agent.tinyfish.ai/mcp`
with `X-TinyFish-Access-Mode: keyless`; JSON and SSE responses are supported.
Exa calls `web_search_advanced_exa` with `numResults: 8` and `enableHighlights: true`
at `https://mcp.exa.ai/mcp?tools=web_search_advanced_exa`,
Firecrawl calls `firecrawl_search` with `limit: 8` at `https://mcp.firecrawl.dev/v2/mcp`,
and Parallel calls `web_search` with the query as both `objective` and the single
`search_queries` entry at `https://search.parallel.ai/mcp`. These text-only adapters
use direct MCP `tools/call` and accept JSON/SSE responses, like TinyFish. SSE events
join multiple `data:` lines before JSON decoding; responses are still buffered,
not streamed to the model. Exa's JSON `results` highlights (or text), Firecrawl's `data.web` descriptions and Parallel's structured
excerpts are normalized into the same validated results; Exa/Parallel publication
dates are retained when supplied. No provider reads or sends an API key.
DDGS calls `.text()`, `.news()` or `.images()`
according to the selected type. Tavily news sets `topic: news`; publication dates
from both providers are retained as `PUBLISHED_DATE`. No implicit date filter is
applied; dates and versions in the query are preserved and must be checked in evidence.

HTTP 429 puts an integration into a process-wide cooldown using `Retry-After`
(seconds or HTTP date), defaulting to 60 seconds if missing/invalid and capped at one hour. Later calls
skip it until expiry, then restore fixed priority. Restart clears cooldowns.
`SEARCH_PROVIDER` and `SEARCH_ATTEMPTS` expose the selected integration and the
attempts/skips without raw upstream errors. Eight calls per user turn are allowed,
including failures and rejected duplicates. Automatic fallback consumes the same
tool call, not another call from that budget. Text performs at most six provider
searches, news at most eight (two news plus six text), and images at most two;
the turn maximum is 64 backend searches. Each provider subprocess has a 30-second alarm and HTTP
requests use a 25-second timeout. Search content is returned directly with exact
`URL:` citation lines, capped at eight results and 18,000 content characters (with a 12,000-character body budget split evenly across results as `floor(12000 / max(1, results.length))` with no cross-result transfer) and
explicit truncation; untrusted result bodies are wrapped in `<<<UNTRUSTED_WEB_CONTENT>>>...<<<END_UNTRUSTED_WEB_CONTENT>>>` with `<`/`>` replaced by `‹`/`›` to prevent marker spoofing (plus partial-marker cleanup on truncation). Result pages are not separately fetched. API responses are
limited to 256 KiB, redirects are rejected, and requests honor proxy variables
and `SSL_CERT_FILE`. No new dependency or deployment environment variable is needed.

The TypeScript wrapper owns ordering, cooldowns and budgets; the Python adapters
are in `agent-config/pro/tools/sc_web_search.py`. Unlike OpenCode's random selection,
this profile uses fixed priority and falls back on unsuccessful or empty results,
not only HTTP 429. Answer sufficiency remains a model decision.

Only explicit HTTP 429 is classified as blocked and triggers cooldown. Other HTTP
failures report unavailable with their status code; network, timeout, invalid-response,
DDGS and process failures report safe categories in `SEARCH_ATTEMPTS`. DDGS exceptions,
including its rate-limit exception without a reliable HTTP status, do not imply 429.
Queries may contain user-provided terms and leave the instance through any attempted provider.

Rebuild the Runtime image and restart the instance to load the updated bundled profile.

For pictures, call `sc_search_web(query, type: "images")`. This mode
requests Tavily `include_images` and `include_image_descriptions`; up to eight
deduplicated HTTP(S) image candidates are returned as `IMAGE_URL`, `IMAGE_TITLE`
and `IMAGE_DESCRIPTION`, separate from webpage citation `URL` entries. Descriptions
may be absent. Image-only responses are usable. Webpage results without images
trigger DDGS image fallback; TinyFish is skipped. DDGS `image` is the image resource,
while `url` is kept separately as a source webpage. If no images are returned by
either provider, `NO_IMAGE_RESULTS` tells the model to omit images, never use webpage
URLs as image sources. Duplicate checks distinguish search type so each query/type
can run once within the existing shared budget. Images are not downloaded or verified for client
loading; descriptions are provider metadata, not visual inspection.

Search image candidates reject localhost and non-global literal IP hosts, including
browser-style shorthand IPv4, plus malformed URL ports and backslashes. This filter
applies to Tavily/DDGS search images, not user-provided image URLs or workspace files.
It does not resolve DNS or follow redirects: domain names and redirects may still
lead to private addresses when resolved or loaded by the user's client.

Provider response collections must be lists. Within them, malformed rows and invalid
URLs are skipped rather than discarding valid results. Missing/invalid optional titles
and image descriptions become empty strings; invalid publication metadata is omitted.
Null publication dates fall back to `date`. The eight-result limit applies after
filtering; an all-invalid collection is empty and triggers the existing fallback.
DDGS source-page validation cannot discard otherwise valid image candidates.

Successful searches return `metadata.sources` (exact webpage URLs),
`metadata.source_pages` (URL/title pairs) and
`metadata.images` (image URL records, without titles); the plain-text output still
includes search titles and descriptions. Unlike OpenCode 2.2.5's Exa basic tool,
the advanced Exa tool returns JSON inside MCP text, preserving independent URL
and content fields. URLs come only from `results[].url`, never formatted page
text; forged result blocks in highlights cannot add a source. Exa-only results
therefore populate the coordinator's source list normally. No separate trust
tier or extra page fetch is needed. Source membership does not prove a claim's
accuracy. Adapter and Runtime pass `source_pages` as structured reply-level sources;
the client renders the list independently of reply wording. Image-only metadata is
not a webpage source. The public shapes are defined by the [shared contracts](../shared/contracts/README.md).

[`plugins/94_superclaw_web_citations.ts`](agent-config/pro/plugins/94_superclaw_web_citations.ts) owns the append-only reply-link provenance check.
Run `bun test agent-assets/tests/plugins/94_superclaw_web_citations/` from the repository root.
The pinned `real-profile.test.ts` also exercises search and successful/failed native webfetch;
its webfetch fixture explicitly enables the tool that the bundled primary agent denies.

The image-display plugin's appended directive lists only image sources, not provider
titles. It leaves the choice between card and carousel to the model's reading of the
user's request, following the prompt's rules, rather than to the number of images.
Runtime identifies scheduled runs (including run-now) by the association between
the current turn and a scheduled run record, and sends `TurnInput.unattended: true`
to the Adapter. The Adapter sets `metadata.superclaw_unattended: true` on the root
text input part, an internal convention with its `pro` configuration that does not
enter the model context. When the plugin reads that marker, it rejects both display
tools before execution, including text-only cards and workspace images, and tells
the model to put deliverables in its final reply.
An interactive turn clears the marker, even in a schedule thread; imitating the notice
text does not enable this guard. The notice remains model guidance, not execution state.
In interactive turns, display tools accept image references regardless of whether a search returned them or the user supplied them. The client [validates and resolves each image reference](../docs/a2ui.md#images) before rendering it.

[`plugins/96_superclaw_workspace_artifacts.ts`](agent-config/pro/plugins/96_superclaw_workspace_artifacts.ts) declares
the workspace files each tool call created or changed. After a tool returns it scans the workspace for regular files
whose inode change time is not older than the call, and appends their absolute paths to the call's
`metadata.artifacts`, where the Adapter reads [artifact declarations](../docs/artifacts-and-citations.md) for every tool. It skips entries whose name starts with `.`,
entries the workspace's `.gitignore` and `.ignore` files exclude (matched with the `ignore` package by ripgrep's
precedence: `.ignore` before `.gitignore`, the deepest file first), and dependency directories (`node_modules`,
`site-packages`, `__pycache__` and similar, Python virtual environments and directories tagged with a valid
`CACHEDIR.TAG`). An ignore file over 64 KiB or 1,000 patterns, or one that cannot be read, is not applied.
It names no tool, command or file type, so a tool needs no declaration of its own for a workspace file, and it
leaves the output the model reads untouched. One call declares at most 100 files, those nearest the workspace
root first, and sets `metadata.artifacts_truncated` for the rest. The scan reads at most 20,000 entries of one
directory listing and evaluates at most 20,000 entries in all, each directory's first 1,000 entries by name before
the rest of any larger directory; past either limit it declares the changed files it examined and marks the call
with `metadata.artifacts_truncated`. It yields to the event loop after each directory's first 1,000 entries and
every 1,000 entries after them. Run `bun test agent-assets/tests/plugins/96_superclaw_workspace_artifacts/` from the repository root;
the pinned `real-profile.test.ts` checks that the pin stores the metadata for shell, plugin, MCP and task calls.

[`plugins/97_superclaw_mcp_resource_links.ts`](agent-config/pro/plugins/97_superclaw_mcp_resource_links.ts) declares
the resource links an MCP tool returns (`resource_link` blocks in the `content` of its result) as external file
declarations in the same `metadata.artifacts`. `source` is the lower-case name of the MCP server, found from the tool
name by the server's tool prefix; `external_file_id` is the link's `uri`, unchanged and of any scheme; `name` is the
link's `name`, or its last path part; `media_type` is the link's `mimeType` without parameters, or
`application/octet-stream`. It skips a link whose `annotations.audience` leaves out `user`, drops a link whose `uri`
or `name` breaks the external declaration rules, declares a repeated `uri` once and at most 100 links per call, and
sets `metadata.artifacts_truncated` for the rest. A server whose lower-case name is no valid `source`, or is shared
with another server, declares nothing. The plugin names no server, tool or URI scheme and leaves `content`, and so the
output the model reads, untouched. Run `bun test agent-assets/tests/plugins/97_superclaw_mcp_resource_links/` from the
repository root; `runtime-service/src/adapter/opencode/mcp-resource-links-plugin.test.ts` checks its rules against the
contract, and the pinned `real-profile.test.ts` checks that the pin passes the links of an MCP result to the plugin.

The citation and image-display plugins each instantiate `pro/lib/session-lineage.ts`.
The helper is outside `plugins/` and `tools/` so it is not registered as a plugin or model tool.

## Tests

```sh
uv run --no-project --python 3.12 --with ddgs --with lxml -m unittest discover -s agent-assets/tests -p 'test_*.py'
uv run --project agent-assets/tools-python --python 3.12 -m unittest discover -s agent-assets/tools-python/tests -p 'test_*.py'
```

The `tools-python/tests` suite uses the tools' Python environment; `test_pdf_to_docx.py` converts
the Category A Chinese PDF fixtures and generated table PDFs.

For the display tool and pin checks, run these commands from `runtime-service`:

```sh
bun test src/adapter/opencode/sc-ui-tool.test.ts
SUPERCLAW_OPENCODE_BIN="$(realpath ../agent-assets/.build/opencode/opencode-linux-x64)" bun run test:adapter:pin
bun run typecheck
```

`real-ui.test.ts` executes the shipped card and carousel tools through the real profile and
pinned process, reads contract-valid snapshots from native events and persistent native
messages, and verifies that subsequent model requests contain the summary but not the
snapshot's `surfaceId`. It also checks that a workspace-relative image resolves against the
native session directory and that over-limit arguments fail the call without a snapshot.
It also verifies snapshot recovery through Adapter history after context compaction and
a same-pin Adapter restart.
