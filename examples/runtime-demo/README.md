<!-- SPDX-License-Identifier: Apache-2.0 -->
# Runtime demo UI

This directory contains only the optional host-side debug UI for an already-running Runtime. Image
construction, Runtime/Adapter assembly and deployment instructions live under [`deploy`](../../deploy).

Run from the repository root with the repository's own launcher:

```sh
sh examples/runtime-demo/runtime-ui.sh
```

The UI is delivered as three files, `runtime-ui.ts`, `runtime-ui.html` and `runtime-trajectory.html`, which work from
any directory with only Bun installed: `bun runtime-ui.ts`. Start the Runtime container first. `runtime-ui.ts` checks that
the page files are present, the UI port is free, the Runtime is reachable and accepts the token, whether it is
accepting turns, and which model aliases are ready, and exits with a hint if any of the first four fails. A Runtime in
`mock` mode accepts the default token; for token mode run `read -rs SUPERCLAW_DEMO_TOKEN; export SUPERCLAW_DEMO_TOKEN`
with the container's token first.

The UI listens on `127.0.0.1:18081` and proxies to Runtime on `127.0.0.1:18080` by default. It injects
the demo container token on the host and must not be treated as a production authentication layer.
On page load, the lower-left sidebar reads `/v1/info` through that same proxy and displays the full
backend version, including the source commit and optional `.dirty` marker (or `+source.unbuilt` for
source runs). Long versions wrap without truncation and can be selected and copied in full. A failed
read shows `Backend version unavailable` without blocking chat. The version is read only once per
page load; reload the page after changing the backend.

To send an image without a caption, upload it, check that it appears in the composer's attachment list, choose a ready vision-capable model and click **Send**. A file already in the workspace must be attached to the message first.

For an open chat, the lower-left of the composer shows the main agent's context use at its latest model call (`context.usage`) and the chat's completed compactions; hover for the exact numbers. When a chat is opened, the page rebuilds both from the event replay of its finished turns, so a turn whose events are no longer cached (more than 100 finished turns ago, a long turn, or a Runtime restart) leaves the count as `?`.

The model settings panel reaches authenticated Runtime `/v1/lrm/*` through a restricted same-origin proxy;
it never connects directly to LRM. The panel remembers the provider choice, custom provider, local URL and the keys typed for them in this browser's localStorage (plain text, demo only; the key boxes are masked with an eye button to reveal them, and "Clear saved form" removes everything). It can set the local service (overriding the deployment's default local, or
restoring that default by deleting the override), add catalog cloud providers, and save the local and cloud models
behind the `local-model`, `cloud-model` and `auto` aliases. Each live model box is a single searchable list: focusing it
opens the models, typing filters them by every space-separated term in the model ID, arrow keys and Enter or a click
choose one, and Escape or leaving the box restores the chosen model, so it never holds an unlisted ID. A list whose
model IDs name two or more vendors (the part before the first `/`, as on OpenRouter, or for Amazon Bedrock the part
before the first `.` after any cross-region prefix such as `us.` or `global.`) is grouped by vendor and sorted, with
unrecognised IDs under Other; any other list keeps the provider's order. Runtime applies saved settings after all instance turns, including
approvals, finish; the refresh button only reads settings and coordination status and does not issue apply. Use
this only on a trusted host: the host proxy injects
the configured service token, not a per-browser identity. `SUPERCLAW_DEMO_LRM_PORT` is no longer used.
When the agent asks, the `question` tool call in the message list becomes a card that shows its questions one at a
time, as the desktop client does: the
options as buttons (several may be chosen where the question allows it) and a text box where free text is allowed. A
single choice without free text moves on as soon as it is chosen; otherwise Next, and Submit on the last question, sends
the chosen labels. Back returns to the previous question, Skip answers the current one with `[]` so the agent continues
without it, and Reject ends the turn. Once closed, the row keeps a one-line record of the answers, also after a reload
from history. Approvals stay in the panel above the input box.
The memory panel lists the workspace's short-term memory notes through the plain `/v1/*` proxy, and can delete one
note, delete all of them and switch memory on or off; only the agent writes notes, so it has no add or edit.

## Workspace extensions

The **Extensions** button opens Skills and Remote MCP tabs through the authenticated Runtime proxy.
Each tab starts with its list, not an always-open form: use **Upload Skill**, **Replace** or **Add remote MCP**
to enter a focused editor, and **Cancel** to return without writing. Skill details have their own view and a
**Back to Skills** action fixed at the bottom-right of the detail region, separate from the global reload footer.
Unsupported entries are summarized as an expandable attention notice; package
requirements, scope notes and advanced MCP settings are also expandable. Save errors remain visible, and the
fixed footer shows pending activation and the explicit **Reload Agent** action. Tabs support arrow, Home and End
keys, while refresh only reads state.

The authenticated Runtime proxy provides:

- List standard workspace Skills, native `loaded`/`not_loaded` state, `validation_error` and safe per-entry
  diagnostics. View a Skill's file manifest and `SKILL.md`, upload/replace its complete uncompressed ustar package,
  or delete it. Root `SKILL.md` and matching frontmatter are required. The panel shows the limits in decimal MB;
  malformed packages do not replace the previous version. Built-in Skill names cannot be overwritten/deleted.
- List only `type=remote` MCP entries and diagnostics. Create, edit (including enabled state and timeout), and
  delete supported entries. Remote MCP diagnostics offer **Delete**, not **Edit**, for identifiable remote
  connections with unsupported settings. Deletion removes the project connection but does not revoke OAuth
  authorization. Header mode is explicit: **Keep** omits `headers`, **Replace** sends the complete new
  object with at least one header, and only **Clear** sends `{}`. Saved values are never populated into inputs;
  new values use password fields and are discarded on submission, form reset, mode change or dialog close, never
  stored in browser persistence. If a Replace save fails, re-enter the headers before retrying.
- Every successful write shows `reload_required: true`; it does not automatically activate anything. Click
  **Reload Agent** to call the existing when-idle Agent reload API, confirm, and observe the
  waiting/reloading/succeeded/failed state. Refresh is read-only. While the panel is open and a reload is in
  progress, temporary status errors are shown and the status check retries without submitting another reload.
  An earlier successful reload cannot mark a later save active. If there is no reload result, verify the saved
  changes before retrying.
- After successful reload, verify the Skill or MCP tool in chat. Native acceptance covers remote MCP creation,
  URL replacement, disable/enable and deletion without restarting Runtime/LRM. Reload success is not a
  connectivity check, and `loaded` alone is not proof of the most recently saved Skill revision.
- Read-only errors explain why the write failed and disable further writes for that page session. The API response
  retains its HTTP status and error code for debugging, but the panel displays only the explanation. Refresh
  remains available. Diagnostics and validation errors are text, not HTML. No local/stdio MCP, OAuth credential,
  bundled/global Skill or plugin management is provided. Files and attachments omit or reject `.opencode` and
  the workspace-root `opencode.json` and `opencode.jsonc`, not ordinary files. When the MCP list is unavailable,
  MCP writes are disabled until Refresh succeeds; Skills are independent.

### Extension browser acceptance

For the root-config migration case, start a separate disposable fixture with `EXTENSIONS_UI_ROOT_CONFIG=1`
and run the browser script with `--root-config`.

`runtime-ui-extensions.test.ts` follows the existing Bun/VM panel tests and runs in the existing UI CI gate.
The native MCP regression runs with the existing real reload gate. To reproduce the complete browser flow, use
a **disposable native Linux test environment**, never a user's data. The fixture uses the real Runtime, Adapter
and pinned OpenCode; only external model/LRM-selection and MCP boundaries are deterministic test servers. It
does not validate a live cloud model or a complete LRM deployment.

The fixture, browser runner and read-only fixture data below are in the development repository's root
`tests/e2e/`, which source snapshots do not include; this acceptance runs only from a development checkout.

With the same pin/profile/packaged SDK environment as the native tests, start on the Linux host:

```sh
EXTENSIONS_UI_FIXTURE_PORT=28365 bun tests/e2e/extensions_ui_fixture.ts
```

In another terminal on that host, start the actual standalone demo:

```sh
SUPERCLAW_DEMO_RUNTIME_PORT=28365 SUPERCLAW_DEMO_UI_PORT=28366 \
  SUPERCLAW_DEMO_TOKEN=ui-fixture-token bun examples/runtime-demo/runtime-ui.ts
```

Install the optional browser-test dependency/browser, then run:

```sh
uv run --no-project --with playwright python -m playwright install chromium
uv run --no-project --with playwright python -B tests/e2e/run_extensions_ui_e2e.py \
  --base-url http://127.0.0.1:28366 --fixture-url http://127.0.0.1:28365 \
  --report /tmp/extensions-ui-browser.json
```

On Windows, the browser runner also accepts `--channel msedge` to use an existing Edge installation; forward
the fixture's loopback port securely rather than exposing it on the network. The runner's extension mutations,
reload and real tool calls originate from UI interactions, not direct HTTP replacements. Its fixture state
endpoint supplies only assertions (including header hashes), never credentials or mutation shortcuts. The JSON
report records named checks only, without request bodies, secrets or screenshots.

To check actual read-only behavior, run a separate fixture with a real read-only bind mount at
`/readonly-workspace/.opencode`, sourced from `tests/e2e/fixtures/extension-management`, set
`EXTENSIONS_UI_READONLY_WORKSPACE=/readonly-workspace`, and add `--readonly` to the browser command. It verifies
all four public write forms/actions return `403 read_only` and the configuration digest stays unchanged.
Stop the disposable UI and fixture processes after acceptance. No shared instance is restarted by this runner.

## Runtime rate limits

During batch uploads and turn or model-settings polling, the demo retries a Runtime `429 rate_limited` up to twice when `Retry-After` is between 1 and 5 seconds. It does not automatically replay other errors or provider throttling. If an upload still fails, the summary reports the affected files; already successful files are not uploaded again.

## Chat and model behavior

Each chat in the list has a ✎ button that renames it with `PATCH /v1/workspaces/default/threads/{thread_id}`. Schedule threads
have none, because their title is the schedule's name and changes only through the schedule API.
Renaming uses a page-owned dialog rather than the native `prompt`, so it also works in embedded browsers.
Confirmations (deleting a chat, a file, a memory note or an extension, reloading the Agent) and error messages also
use a page-owned dialog rather than the native `confirm` and `alert`. It names the item in its title, shows a file's
path or a note's text in a message box, and puts Cancel before the action button; Escape cancels. All dialogs share
one frame, with the dismissing button first and the action last in their bottom row.
Chat selection, rename and delete are separate keyboard-focusable buttons; Tab to Rename chat and press Enter or Space.
Save or Enter submits a nonblank title without trimming it; Cancel or Escape before submission leaves it unchanged.
Escape during input-method composition is left to the input method. Closing restores focus to that chat's current
Rename button, or New chat if it is no longer available, even when the list was refreshed.
While saving, the controls and Escape dismissal are disabled to prevent duplicate writes or an apparent cancellation
after a write has started. A failed save keeps the input for retry; a missing/deleted chat closes the dialog, reports
the error and refreshes the list.
The model picker beside the send button lists the aliases that Runtime `GET /v1/lrm/model-settings` reports `ready` in `aliases`
(read through the plain `/v1/*` proxy, as an external client would) and sends the chosen alias as `model` with every
turn; nothing is sent until one is chosen. It is re-read on load, after the model settings panel closes (once Runtime
reports the saved settings applied) and after any turn ends with `status: "failed"`, regardless of its error code;
opening a conversation restores the alias its last reply used, if still ready.
Opening a conversation also shows how its latest turn ended, read from `GET /v1/workspaces/default/turns/{turn_id}`, when
that turn failed, was cancelled or was interrupted. Earlier turns' failures are not shown, and a turn that failed before
any history item named it cannot be found after a page reload, because no Runtime route lists a thread's turns.
The chat page's Trajectory button, after Memory, opens the trajectory viewer (`/runtime-trajectory.html`) in a dialog over
the chat. Opened on its own, the viewer's Chat link returns to `/?thread_id=…`, which reopens that conversation. A thread ID that no
longer exists opens a new chat. The viewer can also be opened directly with a known turn ID. Only public thread and
turn IDs are passed in the links.
The chat subscribes to turn events with `include=reasoning,activity,artifacts,citations,sources` and shows each reasoning part of the main Agent as a
collapsible "Reasoning" card before the part that follows it, open while it streams and collapsed when it completes.
Activity events mark a tool card "Preparing" while the model writes its input and add the running time to it, and stream
a sub-agent's text into its card before the text completes.
Two or more consecutive tool calls fold into one collapsed "N tool calls" group; opening it lists each call as its own
collapsed card, and opening a card shows that call's output. Assistant replies and `.md` files in the preview render as
Markdown (headings, lists, tables, code, links), with [file citations](../../docs/artifacts-and-citations.md#reading-a-reply) kept as links in place; the preview's `</>` button
shows a Markdown file's source.
The Runtime keeps reasoning only in its event cache, not in history, so cards stay only while the page stays open;
after a page reload, or when the reasoning or activity cache has expired (the page then subscribes without `include`), they are gone.
[A2UI tool snapshots](../../docs/a2ui.md) from live events and thread history render cards and image carousels, with tool details
collapsed underneath. Cards, and carousel or free-layout surfaces without a card of their own, share a
translucent blue-cyan-violet gradient panel with a frosted-glass blur, gradient accent line and glow shadow;
content is spaced, with `body` and smaller `caption` text styles and full-width header images; failed images retain a visible alternative-text
panel. The renderer installs its scoped theme once per document, without another delivery file.
The renderer supports arbitrary combinations of the five catalog components, not just
the display tools' templates. Carousels slide horizontally, with wrap-around previous and next buttons, dot
buttons and a page indicator; with more than one slide they advance every five seconds, pause while hovered or
keyboard-focused (checked live at each tick, so a rebuilt page cannot leave them stuck paused, and a mouse click on a control does not pause them), restart a full five-second countdown after manual navigation, and stop when their surface is no longer shown. With
`prefers-reduced-motion: reduce` they neither autoplay nor animate, including when the preference changes while shown;
turning reduced motion off restarts the countdown. Timers and preference listeners are released with the surface. Autoplay is this page's choice; the
`Carousel` component carries no playback settings. The renderer deduplicates surfaces by `surfaceId` and preserves carousel positions while
streaming text rebuilds the chat. Text is never parsed as HTML. Workspace images go through the same-origin
Files API proxy and file-header detection; remote HTTP(S) images load directly with `referrerPolicy="no-referrer"`
set before their URL, so the chat page URL is not sent to the image host. This also avoids hosts rejecting an
unrelated page referrer, but does not guarantee that every image host permits embedding. The demo server reads
its HTML pages at startup; the A2UI renderer is inline in `runtime-ui.html`, with no separate script file.
Restart the demo UI after updating the pages, then reload the browser.
Customer UUID images load only through an optional resolver: an integration that sets
`globalThis.SuperclawAssetImages.resolve` receives the bare UUID and returns the image URL. The page has no
built-in image proxy; without a resolver, or when it fails, UUID images are not requested and show
alternative text. HTTP(S) and workspace images in the same card or carousel remain usable. A customer client
implements its own UUID image loading and authorization. For local Vlog testing, setting
`SUPERCLAW_DEMO_VLOG_MEDIA_PORT` on the Demo resolves UUID images at `http://127.0.0.1:<port>/photos/<uuid>.png`
unless an integration supplies its own image resolver.
Optional `image_assets`
metadata is retained from SSE/history and shown as text in tool details; rendering never requires it.
Missing images show alternative
text, and unsupported snapshots show the tool's readable `output` instead. Workspace references are live:
overwriting or deleting a file changes its historical display. Restrict remote images with CSP or an allowlisted
image proxy in a production client; this localhost debugging page is not that security boundary.
The chat requests `artifacts,citations,sources` in events and history. Each turn has one artifact list: below
the timeline of a live turn, and, after a reload, below the turn's last history item and before its outcome notice,
taken from the page's `turn_artifacts` by `turn_id`. A history read while a turn streams merges that turn's records
into the live list by `artifact_id`. Each artifact shows below the card of the tool call that published it (by
`tool_call_id`), including a sub-agent's call; the list's own row keeps only the artifacts whose call has no card on
the page, and the truncation notice. A file updated by a later call stays under the call that first published it.
Workspace artifacts
appear as chips; external file references follow them and show their name, media type, source and ID.
When `SUPERCLAW_DEMO_VLOG_MEDIA_PORT` is set, a `video/mp4` artifact from `vlog_exports` with a
`/videos/<uuid>.mp4` reference on the configured loopback origin also has a player. Other external references
remain text. A record of an unknown `kind` is not shown. When the reply cites some of the turn's files, the
records under a card or in the row show those first, then external references, then the other changed files in a collapsed group "Other changed
files (N)"; a live list marks a file cited on its `citation.added`. File citation ranges are links. Clicking either opens a dialog that previews the file as the files panel's preview button does; a binary
file there points to the download. A missing file shows the preview error in the dialog. In the files panel, clicking
a file opens the same dialog, and each row's actions, including Download, are separate keyboard-reachable buttons.
The dialog opens at one size whatever the file (1100 × 760 px, less in a smaller window) and scrolls the content
inside; drag any edge or corner to resize it from that side, within the window. Each opening, and a change of the
window size, returns it to that size.
The list refreshes itself after each tool call and turn, and every 5 seconds while the panel and page are visible; it
rebuilds only when the first page of the current folder changed, keeping the scroll position. Web sources appear once beneath
each reply message as a URL/title list headed "Web pages searched or read this turn (N)", independent of its wording;
links open in a new window. The list covers every page the turn's searches returned or `webfetch` read, not the source
of each image in a carousel. On a 410 with
`expired_groups`, the page removes only those subscriptions and retries, keeping unaffected groups. A turn the page
submitted and followed on one connection with all five groups, without a 410, up to `turn.finished` keeps its streamed
timeline: a completed turn then reads `GET …/result?include=artifacts` and shows that list, and no history is read. When
the result read fails, the reply's status line shows the error and the streamed text stays, or reads "Failed to read the
reply" when no text streamed. A terminal status from polling or from the cancel response waits up to 5 seconds for
`turn.finished` and then ends the turn without it. After any other turn, after a turn that failed with
`schedule_time_invalid`, and after a turn the page attached to, the page reloads the thread's history, which restores
durable artifacts, file citations and source lists; a submitted turn that delegated to a sub-agent keeps its live
timeline instead, because history holds no sub-agent content. Other reply text stays plain text.
If a turn's artifact list is incomplete, chat shows a notice in the list's row below the turn. It does not estimate how many files
were omitted. Files can still be browsed in the Files panel. The notice appears live from `artifact.truncated` and
is restored from `artifacts_truncated` of the turn's `turn_artifacts` entry. The manual browser E2E for this view is in `tests/e2e/README.md` of the development repository.
The viewer reads each turn's first root page with `include=turn,approvals,artifacts`. The turn header shows the error code of
a failed turn and one line each for the turn's approvals and artifacts. A record's details show the finish reason of its
model call (a `length` reason is marked, and its row shows a Truncated pill), and, for a tool or delegation, the approvals
and artifacts of that call matched by `tool_call_id`, with the decision of each approval; a denied, expired or closed
approval is shown as a warning. Child delegation pages are read without those groups.
**Export** fetches every trace page and child delegation of the loaded turn and downloads one JSON file;
**Open file** (or dropping the file on the page) views such an export offline, without a Runtime. Exports
contain all trace data, including raw, unredacted tool input — review a file before sharing it.
