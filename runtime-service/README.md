<!-- SPDX-License-Identifier: Apache-2.0 -->
# Runtime, Adapter and container entry

Runtime owns the public HTTP API and the durable record of each turn. The container entry runs Runtime and the Adapter in one Bun process; LRM and OpenCode are separate processes. [`build-runtime.sh`](../deploy/build-runtime.sh) compiles the entry into the executable the image runs.

```mermaid
flowchart LR
    Client -->|Bearer token| Runtime
    Runtime --> Store[(Runtime SQLite)]
    Runtime -->|in-process calls| Adapter
    Adapter -->|private HTTP and SSE| OpenCode
    OpenCode -->|chat completions| LRM
    Runtime -->|model management| LRM
    LRM -->|inference| Upstream
```

## Build and test

Run these from this directory after `pnpm install` at the repository root:

```bash
bun run typecheck   # tsc --noEmit
bun run test        # all unit and component tests under src/
bun run test:adapter
```

The real-OpenCode tests need an executable built from the locked source and the LRM test interpreter described in the [source-build guide](../agent-assets/README.md#source-and-version). Point `SUPERCLAW_OPENCODE_BIN` at it and expect zero skips:

```bash
SUPERCLAW_OPENCODE_BIN="$(realpath ../agent-assets/.build/opencode/opencode-linux-x64)" bun run test:adapter:pin
```

See the [source-build guide](../agent-assets/README.md) for the executable and the [repository quick start](../README.md) for running the image.

## Layout

| Path | Contents |
|---|---|
| `src/entry/` | Container entry: mounts, LRM service, Runtime and Adapter start, reload and supervision |
| `src/runtime/` | Runtime: HTTP API, threads and turns, approvals, files, scheduled tasks, short-term memory, migrations and the LRM facade |
| `src/adapter/` | Agent-neutral Adapter interface and the OpenCode implementation; see the [Adapter guide](src/adapter/README.md) |
| `src/supervisor/` | Process-tree helpers used by the entry |
| `src/log.ts` | Logger shared by Runtime, Adapter and entry |

The Runtime HTTP routes and their schemas are defined in [`shared/contracts`](../shared/contracts/README.md), not in this package.

## Container startup and shutdown

The deployment mounts the home and workspace; the entry checks them before starting services (`mount.ts` verifies that `SUPERCLAW_HOME` is a separate mount point, not its filesystem type). The home holds Runtime's store, LRM data (`SUPERCLAW_HOME/lrm`, created `0700` non-recursively) and OpenCode's native state. The workspace holds files the agent can edit. In [the entry](src/entry/runtime-entry.ts), Runtime binds `0.0.0.0` or `127.0.0.1`, opens its store and HTTP listener, validates `TZ` (must be an IANA timezone so readiness can report `startup_failed` on the first stage) and clears `SUPERCLAW_DATA_KEY`, the service token and LRM key variables from the entry environment before starting services. A listening port therefore does not mean the instance can accept a turn. In token mode even readiness requires the service Bearer; the entry does not pass that token to the agent or router.

The readiness stages identify where startup is waiting: `lrm` (port default `18322`, soft budget `30s`) waits for loopback health, `model_settings` (soft budget `10s`) loads LRM metadata and `agent` (soft budget `15s`) starts OpenCode through the Adapter. Soft budgets mark `overdue`/`slow` without failing startup; only the first failure is recorded (an LRM exit during a later stage is attributed to `lrm`). The entry resumes pending thread deletions before marking the agent ready and starting the scheduler. Readiness does not require a configured model or perform inference. On startup failure the entry stops services (10-second safeguard per service), logs `runtime.startup_stages` and briefly serves the failed stage before exiting. Exit codes (`RUNTIME_EXIT_CODES`) are `0` on `SIGTERM`/`SIGINT`, `1` on entry input/storage/listen failure, `3` on managed-service exit or reload failure, and `4` on start timeout (LRM `120s` or Adapter `startup_timeout`). On shutdown it stops admission and scheduling, stops the Adapter and waits for execution to drain before stopping LRM and closing the store.

## From a request to a finished turn

[`http.ts`](src/runtime/http.ts) validates a turn request and checks its idempotency key before checking its attachments. A retry of the same request returns the original turn even if a file has since disappeared; the fingerprint hashes `[input, thread_id, attachments, model]` when `reasoning_effort` is omitted and appends `reasoning_effort` only when present, keeping pre-existing records compatible. Reusing the key with a different request is a conflict. An active turn makes its thread busy; different threads share the workspace and can run concurrently. Automatic agent-generated thread titles are fetched lazily on `GET` and saved only when `title` is `null` without changing `updated_at`, so manual `PATCH` renames are never overwritten.

```mermaid
sequenceDiagram
    participant C as Client
    participant R as Runtime
    participant S as Runtime store
    participant A as Adapter
    C->>R: POST turns
    R->>S: Register accepted turn and request fingerprint
    R-->>C: 202 with turn ID
    opt First native input on thread
        R->>A: Create native session
        A-->>R: Opaque handle
        R->>S: Save thread-to-handle mapping
    end
    R->>A: Prompt with input, event sink and cancellation signal
    A-->>R: Text, tool and interaction events
    A-->>R: Final outcome
    R->>S: Persist final state and successful reply or error
    R-->>C: turn.finished on subscribed event stream
```

[`execution.ts`](src/runtime/execution.ts) owns the transition from `accepted` to `running` and the final outcome. A completed text part is not proof of turn success: a tool, a subagent or another model step may follow it. A model configuration error fails the accepted turn; an assistant ending with `finish=length` and no structured native error fails with `generation_budget_exceeded` (structured native errors such as `ContextOverflowError` take precedence). On restart, unfinished turns become `interrupted_unconfirmed`; Runtime never resubmits them, because a tool may already have changed the workspace.

### Cancellation and deletion

A disconnected HTTP client or SSE subscriber leaves the turn running (`AbortSignal` is driven only by explicit cancel/delete, never client disconnect). Explicit cancellation during preparation can finish the turn immediately. During execution it signals the Adapter and waits for the prompt outcome: an interrupted prompt with a cancellation request becomes `cancelled`, an unexpected interruption without a cancellation request becomes `failed`, and a completion that wins the race stays `completed`. `cancel()` reports `stopped: false` because native acknowledgement does not prove every descendant OS process has exited; thread deletion waits for native wrap-up, while process containment belongs to the entry and container.

```mermaid
sequenceDiagram
    participant C as Client
    participant R as Runtime
    participant A as Adapter
    C->>R: DELETE thread
    R->>R: Persist deleting flag and retain native handle
    R->>A: Abort active work and delete session tree
    alt Native deletion confirmed
        R->>R: Remove thread records and cached events
        R-->>C: 204
    else Native outcome uncertain
        R-->>C: 503 thread_deletion_pending with Retry-After
    end
```

The durable flag blocks new input and late writes. A client can retry deletion, and startup resumes unfinished deletions. Deleting a thread leaves workspace files in place.

### Approvals and questions

Runtime owns the public interaction IDs and deadlines. Approval decisions authorize a tool action; a question supplies answers to a running agent. Pending approvals have durable records, while open [questions](src/runtime/questions.ts) are held in memory. On approval denial or 120-second timeout, the Adapter attaches an explicit message to the native reject so the model sees a tool error and completes the turn rather than halting with no final reply; failed timeout denials remain unconfirmed and retry during execution. Tool call audit logs (`tool.call_finished`, up to 32 validated `arg_names`) join with `approval.resolved` / `approval.expired` by `tool_call_id`.

An unanswered question times out; a scheduled run rejects a question immediately because nobody is waiting to answer. In both cases the Adapter delivers the explanation as the answer so the model can continue the same turn (on explicit turn cancellation, it sends a native reject to stop the loop). If a question reply fails after consumption, Runtime returns `502`, removes it from the open list, keeps the expiry timer and cancels the turn (`question.unconfirmed_cancelled`) if no subsequent native progress proves delivery.

## Events, history and trace

The default turn stream emits `context.usage` once per completed root model call when both token usage and the turn alias's usable input window are known. `agent_ref` identifies the root agent, `used_tokens` is the call's input tokens plus cache reads and writes, and `usable_tokens` is the alias's input window. Subagent calls and compaction summaries do not emit this event.

While a turn runs, Runtime polls the internal [LRM local queue view](../llm-router/llmrouter_manager/README.md#local-model-slots) and emits `model.queue` (`agent_ref`, `phase` `started` / `updated` / `ended`, `position`, `waited_ms`; `position` is `null` on `ended`) for each agent call waiting for a local model slot; a resume replays only the latest `updated` of each agent. The Adapter's native events do not carry this wait. Runtime stores each wait in `queue_waits`, and the trace returns them with `include=queue`. The pro profile adds `Superclaw-Session`, `Superclaw-Agent`, `X-Opencode-Message-Id` and `X-Opencode-Turn-Id` (the root session turn, found through the delegated session's parent chain) to every model request, which LRM uses for session state, usage records and the local queue.

All turn SSE events share an increasing ID. Clients select optional groups with `include=reasoning,activity,artifacts,citations,sources` and resume with `Last-Event-ID`. Groups do not nest or overlap, and each event belongs to one group. The [event cache](src/runtime/events.ts) keeps separate bounded windows for the default stream and each optional group. IDs can have gaps on a filtered stream. Reasoning carries model reasoning text; activity carries tool preparation (`tool.preparing` from ordered SSE `pending`, without input), 5-second `tool.progress` heartbeats (whose cache replacement never evicts other activity events) and subagent progress (`agent_ref` is distinct from trace `child_ref`; `subagent.finished` is never synthesized). Neither group is durable.

**Reasoning classification:** all reasoning events emit `kind: "unclassified"` because verified upstream paths do not distinguish raw reasoning from upstream summaries at the Adapter boundary (and OpenRouter `reasoning_details` types are not preserved by the pinned OpenCode). A non-prefix rewrite of a reasoning part drops further events for that part (`adapter.reasoning_part_dropped`) without failing the turn.

When a cursor has expired, Runtime returns `410 replay_unavailable`. If `expired_groups` names only optional groups, a client can drop those groups and retry with the same cursor. Otherwise it reads the stored turn and result. History orders messages chronologically within each page (page 1 is most recent; `next_cursor` fetches earlier pages), skips compaction-injected user messages via `history_message_owners`, omits tool arguments, and combines conversation items with [artifacts, citations and sources](../docs/artifacts-and-citations.md); tool items can carry [A2UI snapshots](../docs/a2ui.md). The trace stores only ownership and links in SQLite (never native bodies; missing native history returns `502`), uses native part timestamps (`null` when absent), repeats message-level `model`/`tokens`/`finish_reason`/`call_error`/`reasoning_effort`/`first_output_ms` across items sharing `message_id`, and leaves tool `input` unredacted. Each read derives tool `error_kind` (an approval of the turn answered `deny` for the same `tool_call_id`, expired ones included, makes it `denied`) and `output_truncated`, and, for each delegation, the child's `child_status`, `child_error` and `child_tokens` from its native messages between this delegation's recorded start message and the next start message of the same `child_ref`, reading at most `trace.child_messages_read` of them. An unfinished child is `running` only while its turn and the delegation call run; a child the agent cannot find is `unknown` (`trace.child_unavailable`), and any other child read failure fails the page with `502`. The instance event stream (`/v1/events`) has its own cursor and carries instance-wide events such as schedule changes.

For example, `include=artifacts` on a history read adds a page-level `turn_artifacts` list keyed by turn ID. It is not a list on each assistant message: several messages can refer to files produced by the same turn. The trace can show the same files alongside the calls that produced them, even if the turn failed. See the [history and trace schemas](../shared/contracts/src/runtime-api.ts) for the other optional fields.

## Workspace files and extensions

[`WorkspaceFiles`](src/runtime/files.ts) resolves workspace-relative paths, rejects traversal and symbolic links, and reserves `.opencode`, `opencode.json` and `opencode.jsonc` (`403 path_reserved`). Read-only workspaces are detected via write-permission checks and `EROFS`/`EACCES`/`EPERM` (`403 read_only`). Uploads create new files `0600`, preserve non-setuid/setgid permissions on overwrite, and sit behind Bun's 128 MiB body limit (ahead of the 100 MiB app limit, so >128 MiB `413` responses may omit a JSON body). Downloads send both ASCII `filename` and RFC 8187 `filename*`; directory deletion is recursive, non-atomic and does not follow symlinks; moves use no-overwrite rename. Turn attachments refer to regular workspace files by path and are checked before admission without copying; an attachments-only turn sends an empty non-synthetic text part so OpenCode still generates a thread title. The profile reads eligible images at model-request time, so replacing a file can change what the next request sees.

The [extension API](src/runtime/extensions.ts) manages project skills and remote MCP configuration separately from ordinary file operations:
- **Skills**: uncompressed ustar archive upload, size/count limits (10 MB/file, 50 MB total, 200 files, 51 MB transfer, 400 entries, 255-byte/16-segment paths), unpacking and frontmatter validation run outside the per-workspace disk transaction so slow uploads do not block the queue or reload. Publication uses hidden staging with a directory-bound ownership marker and Linux `renameat2` (`RENAME_NOREPLACE` for create, `RENAME_EXCHANGE` for replace). Protected skills (`extension_protected`) are queried dynamically from Adapter's `loadedSkills()`.
- **Remote MCP**: edits only the named `mcp` entry in `.opencode/opencode.json` (preserving JSONC comments and other fields; workspace-root `opencode.json`/`opencode.jsonc` returns `422 extension_invalid`). Omitting `headers` preserves existing headers, `{}` clears them and `null` is rejected on `PUT`. Unsupported entries emit safe diagnostics without leaking URLs or credentials.

After editing extensions, an explicit agent reload gates new turns and replaces OpenCode when idle, or cancels active work in `immediate` mode (giving native cancellation up to 5 seconds before controlled stop; if stopping fails, no replacement starts). A `waiting` `when_idle` reload escalates in place to `immediate` (same `id`); same-mode requests merge; `waiting` `immediate` + `when_idle` or any request during `reloading` returns `409 reload_busy`. Post-start/post-reload skill audit logs `skills.loaded`, `skills.skipped` or `skills.audit_failed` without blocking readiness. [`reload.ts`](src/runtime/reload.ts) serializes replacement with model settings application. The same home and workspace survive replacement; LRM stays running.

## Scheduling and memory callbacks

[`scheduler.ts`](src/runtime/scheduler.ts) submits [scheduled tasks](../docs/scheduling.md) through the same execution path as interactive turns, with unattended input. `SUPERCLAW_SCHEDULE_MIN_INTERVAL_MINUTES` overrides the minimum interval for tests (validated on store open). Turn registration uses wall clock so `trimThread` cut points match native message timestamps; corrupt schedule rows back off to per-minute retries with a single error log. The Adapter's private callback channel resolves the native caller to its root thread before invoking Runtime's `schedules(caller, request, event?)` or `memory` operations. [`schedule-confirmation.ts`](src/runtime/schedule-confirmation.ts) persists 15-minute pending confirmations in `runtime/schedule-confirmation.json` (atomic fsync+rename, consumed before non-idempotent task creation) and verifies bilingual confirmation phrases strictly against saved real user input. An out-of-policy time in an interactive root turn locks further schedule mutations and ends the turn with `schedule_time_invalid`; history then supplies a clarification. Earlier successful operations are not rolled back.

[`memory-store.ts`](src/runtime/memory-store.ts) owns [short-term memory notes and thread snapshots](../docs/short-term-memory.md) (`memory_notes`, `memory_settings` and `threads.memory_snapshot*`, with `memory_snapshot_stale` priority `compaction > unattended_ended > invalidated` and `instr(memory_snapshot, '\n[<id>] ')` invalidation). Runtime supplies `TurnInput.memory` for a turn and updates `unattended_ended` in `RuntimeStore.finish` and restart recovery; the profile obtains the snapshot through the Adapter callback during prompt construction. Tools request changes through [`memory-operations.ts`](src/runtime/memory-operations.ts), not by opening the database.

## Model wiring

Runtime forwards management requests to [LRM](../llm-router/llmrouter_manager/README.md) with `x-lrm-deadline-ms = lrm.management_wait_ms - lrm.deadline_margin_ms` (64 KiB request / 4 MiB response caps). [`model-settings.ts`](src/runtime/model-settings.ts) coordinates applying saved settings with turn admission, including checks on [reasoning effort overrides](../docs/reasoning-effort.md), retries transient sync errors (`1s`/`2s`/`4s`, max 3) and maps internal `model_settings_unavailable` to public `model_unavailable`. [`model-configuration.ts`](src/runtime/model-configuration.ts) checks LRM's `model-info` and maps each ready alias to OpenCode's context, net input and maximum output (setting native compaction reserve to zero because LRM has already subtracted that reserve; alias names must not contain `flash`, `nano`, `haiku` or `mini` so OpenCode does not pick them as `small_model`). A changed native configuration requires a controlled Adapter replacement; a revision-only update does not. Routing and upstream credentials stay in LRM.

## Persistent format and forward migration

[`store.ts`](src/runtime/store.ts) owns Runtime state; OpenCode owns its session database. Runtime never opens the native database to recover a conversation. [Runtime migrations](src/runtime/migrations.ts) support format 7 through 11: the steps add memory snapshots and notes, artifact and citation records, external artifacts and truncation markers, then the local model queue wait table. A fresh store starts at the current format. Upgrade runs the complete chain in one `BEGIN IMMEDIATE` transaction, verifies `PRAGMA foreign_key_check` before commit, and logs `migration.started` / `step_finished` / `finished` / `failed` before recovery or admission. Secondary performance indexes are ensured with idempotent DDL on open without bumping the format version. A newer database, an unsupported baseline or a failed migration (`unsupported_format`, `data_newer_than_image`, `migration_failed`) stops startup without resetting data. Restoring an older executable does not reverse committed migrations: use a cold backup of the matching data to recover, and stop native processes before rolling back coupled contract/adapter/asset changes. LRM has a [separate format and ledger](../llm-router/llmrouter_manager/README.md#persistent-state).
