<!-- SPDX-License-Identifier: Apache-2.0 -->
# OpenCode Adapter

The Adapter translates between Runtime's in-process [`AgentAdapter`](types.ts) interface and OpenCode's private HTTP and SSE protocols. Runtime sees opaque thread handles, normalized events and a final outcome. The Adapter owns the native process and protocol; [Runtime](../../README.md) owns turn admission, persistence, replay and public IDs.

## Development

From the repository root, install the workspace dependencies with `pnpm install`, then run:

```sh
pnpm --filter @superclaw/runtime-service typecheck
pnpm --filter @superclaw/runtime-service test:adapter
```

The fast suite uses the [native protocol fixtures](opencode/testing/). Changes to event ordering, process startup or profile hooks also need the real executable: follow the [source build instructions](../../../agent-assets/README.md#source-and-version), set `SUPERCLAW_OPENCODE_BIN` to its absolute path and run `pnpm --filter @superclaw/runtime-service test:adapter:pin`. The tests use temporary homes and scripted upstream responses. A skipped pin test does not exercise the native protocol.

| To change… | Start here |
|---|---|
| The interface Runtime consumes | [`types.ts`](types.ts), [`errors.ts`](errors.ts) |
| Launch, environment, profile or process cleanup | [`opencode/driver/`](opencode/driver/) |
| Native events, history, approvals, questions or compaction | [`opencode/protocol/`](opencode/protocol/) and [`opencode/adapter.ts`](opencode/adapter.ts) |
| Calls from tools into Runtime | [`opencode/callback.ts`](opencode/callback.ts) |
| Reloading the native process | [`restarting-adapter.ts`](restarting-adapter.ts) |

## Starting OpenCode

The [entry factory](../entry/opencode-agent.ts) supplies the pinned executable, bundled profile, installed dependencies and LRM connection. The driver validates and materializes the profile (while OpenCode is stopped, rejecting source symlinks, out-of-bounds paths, sources nested inside the target and unsupported native plugins such as `opencode-scheduler`), including the [model variants for reasoning effort](../../../docs/reasoning-effort.md#which-effort-reaches-the-upstream), and prepares the offline SDK scaffold (`.superclaw-native-deps` with ownership/digest markers and root links only when `package.json`, `package-lock.json` and `node_modules` are all absent; existing or modified setups are skipped with `project_dependencies.skipped`) before launching `opencode serve` on a private loopback port with Basic authentication. A health response **and** the SSE `server.connected` handshake are required before `start()` succeeds. Persistent OpenCode data, state and cache sit under `home/opencode/`; OpenCode opens its own database. Session handles bind to the normalized workspace and owner, so a replacement process can reopen a session on the same home and workspace.

The driver constructs the child environment from permitted paths, locale, time zone, proxy and trust settings plus explicit overrides, and passes the first non-empty trimmed line of `prompts/superclaw.txt` in `SC_MEMORY_ROOT_PROMPT_HEAD` (if unreadable, omits it and logs `memory.root_prompt_unresolved`, disabling snapshot injection while writes remain active). The child connects to the instance LRM with a placeholder API key and no identity header; when no router is configured (`provider_unset`), `enabled_providers` is set to `[]` to mask profile presets. It receives neither the Runtime service token nor upstream credentials. Native requests disable Bun's default 300-second fetch timeout so it does not race with LRM's 300-second first-byte timeout. The [profile](../../../agent-assets/README.md#agent-profile) and the project extensions run as the agent and share its permissions.

## From native events to one result

```mermaid
sequenceDiagram
    participant R as Runtime
    participant A as Adapter
    participant O as OpenCode
    R->>A: prompt(handle, input, sink, signal)
    A->>O: Submit input to the root session
    O-->>A: Ordered SSE parts, tool calls and interactions
    A-->>R: Normalized events through the sink
    O-->>A: Final HTTP response to the prompt
    A->>A: Match final SSE frame, reconcile history, drain sink
    A-->>R: Completed, failed or interrupted outcome
```

The HTTP response and SSE travel independently and can arrive in either order. The Adapter waits for the completion frame for **this input**. An idle session, a completed text part or a temporarily empty delivery queue is insufficient. As soon as a tool part appears (including `pending`), the Adapter winds down preceding text parts with full redaction so delayed part-end frames cannot reorder output. Root text is the reply; child text, reasoning and compaction summaries are separate. Native intake and ordinary event sink queues are bounded at `4,096` items / `16 MiB`; sink callbacks may await answer, cancel or delete without deadlocking. The Runtime sink accepts events without waiting for a browser; failed or overflowing delivery cannot produce a successful result. `usage.complete` is always `false` (missing correlation is not zero usage).

Automatic compaction follows the ordered chain (`original input → auto marker → summary assistant → continuation/replay user → final assistant`): ordinary continuation matches a synthetic `compaction_continue` part with the same agent/model, while overflow replay matches cloned fields and an ordered parts fingerprint allowing image/PDF text conversion. When the chain adopts a continuation or replay as the turn's input, the Adapter reads that message and emits its user trace parts right away, so Runtime attributes it to the turn and history skips it from the end of the compaction, not only once the turn ends. `context.compaction` carries an internal `delegated: boolean` flag so Runtime marks memory snapshots stale only on completed root compaction (`delegated === false`). If a prompt returns a root summary with an error whose ordered `message.updated` was observed and whose parent is a claimed auto marker, the Adapter treats the runner as settled (`context_exceeded`, keeping the thread usable); any other summary response fails with `incomplete_reply` and enters `native_state_unknown`. A child session is attributed through the active parent `task` call and the observed child input, not just its timestamp.

Structured LRM data-plane errors are extracted from `APIError.data.responseBody`, `ContextOverflowError` and `UnknownError.data.message` (never by parsing English exception text); management-only LRM codes fall back to `internal`.

A successful tool can publish artifact declarations in `state.metadata.artifacts`, an A2UI snapshot in `state.metadata.a2ui`, and optional image asset records in the sibling field `state.metadata.image_assets`. The Adapter keeps only assets referenced by a valid snapshot. It validates each record and deduplicates UUIDs case-insensitively. Rejections are logged once on the live path as `tool.a2ui_rejected` or `tool.image_assets_rejected`. Workspace paths and external-file declarations are normalized separately, after tool completion. Runtime validates references before publishing them. Sensitive values known to the Adapter (including `SC_ADAPTER_CALLBACK_URL` and `SC_ADAPTER_CALLBACK_TOKEN`) are redacted; the sink still handles user content and tool arguments as private data. The [real-pin tests](opencode/real-opencode.test.ts) exercise these assumptions when the protocol changes.

## Interactions and tool callbacks

Approvals and questions carry opaque references to their native requests. Runtime owns the decision and timeout. On approval denial or timeout, the Adapter attaches an explicit message to the native reject so the model completes the turn with a tool error rather than halting with no final reply. `replyQuestion()` validates ordered answers against the published options; an empty selection skips that question. A rejected, timed-out or unattended question is delivered as an explanation answer to the model (bypassing `custom` restrictions) rather than a native reject, so it can continue without inventing a user answer; explicit turn cancellation sends a native reject after aborting and tracks any failed residual question cleanups across executions. A lost acknowledgement is not proof of failure: the Adapter waits for native confirmation rather than sending the decision twice.

The private loopback callback listener is enabled whenever `AdapterContext.schedules` or `AdapterContext.memory` is provided, authenticates Bearer tokens with SHA-256 constant-time comparison, and exposes three routes:
- `POST /`: schedule operations (strips and forwards the private `event` payload to `schedules(caller, request, event?)`; defers schedule-schema validation to Runtime so invalid time values still trigger turn locking).
- `POST /memory`: memory operations (`RuntimeMemoryOperationSchema + session_id`, schema-validated in the Adapter; `404` on unresolved thread).
- `POST /memory/snapshot`: snapshot reads (`{ session_id }` → `{ snapshot: string | null }`, returning `null` without warning for delegated, unknown or idle sessions).

The listener outlives native replacement; operations needing the agent return `503` during replacement (the memory plugin uses a 2-second timeout without retry, logging `memory.snapshot_fetch_failed` to OpenCode's log, while the Adapter logs `memory.snapshot_unavailable` once per replacement). If a completed turn had a prepared snapshot that was never fetched, the Adapter logs `memory.snapshot_unused` once per process. Plugin-side errors are written to OpenCode's own log; the Adapter does not forward native stdout or stderr to the container log.

## Cancellation, deletion and unknown results

One root session accepts one prompt at a time. Cancelling aborts the root and discovered child sessions. A native acknowledgement does not prove that every descendant OS process has exited. Deleting a thread drains its execution, deletes its native records and verifies their absence; it does not delete workspace files. An unconfirmed deletion leaves [Runtime's deletion intent](../../README.md#cancellation-and-deletion) intact so a retry can finish it.

If the Adapter sent a prompt but lost its matching final response, it cannot tell whether the process still owns that input. It marks that root unavailable: another prompt gets `native_state_unknown`, and deletion gets `deletion_unconfirmed`. Other roots remain usable. Replacing the native process clears the uncertainty; recreating a JavaScript object around the same running process does not. During cleanup the driver checks process identity before signalling observed descendants; final containment belongs to the entry and container.

## Model changes and reload

```mermaid
stateDiagram-v2
    [*] --> Available
    Available --> Running: submit input
    Running --> Available: matching final response
    Running --> Uncertain: input sent but final response unknown
    Uncertain --> Available: replace native process
    Available --> Deleted: confirm session deletion
```

Runtime maps [LRM metadata to native limits](../../README.md#model-wiring) and calls `applyModelConfig()`. For compaction summary generation, the Adapter reduces summary input to 85% of `usable` in five stages (drop reasoning → trim tool arguments to 2,000 chars → keep oldest messages user-only at 8,192/2,048 chars with omission counts → keep earliest and newest user messages → halve earliest user message, never shortening the current turn's input) and retries at 50% and 25% shares on LRM refusal.

A bare `OpenCodeAdapter` stages configuration before startup and accepts an equivalent configuration while running. [`RestartingAdapter`](restarting-adapter.ts) handles changes that require a new process, passing `TurnInput.memory`, `AdapterContext.schedules` and `AdapterContext.memory` through unchanged. Its operation gate drains non-turn calls (`history`, `traceMessage`, `childOutcome`, `delete`) and rejects defensively with `busy` during an active prompt — it never waits for an active prompt to finish, which would deadlock approval replies. It detaches the retiring process's failure observer from the live instance, stops that process, and launches its replacement with the same context. An unexpected exit of the active process propagates to the entry; it does not silently replay a prompt.

## Pinned OpenCode assumptions

Upgrading `agent-assets/PIN` requires re-checking these native behaviors that the Adapter and `pro` profile rely on:
- Submitting a second native prompt on the same session does not start independently (both callers receive the same final assistant), so the Adapter enforces single-flight per root session.
- `PATCH` on native configuration disposes the instance and active runner, so changing context windows or model wiring requires process replacement.
- Missing-provider failures can be folded into a generic HTTP 500 by native middleware; the Adapter neither assumes the runner is idle nor parses the body.
- Native HTTP 200 responses can still carry an assistant `error`; uncorrelated `session.error` events are not authoritative.
- Native messages sort by `time.created` with ID as secondary key within the same millisecond; Adapter input IDs align with the pin's 48-bit time/counter prefix.
- Overflow replay has no explicit source ID; compaction ownership relies on the Adapter being the sole prompt writer.
- `experimental.chat.system.transform` does not supply the agent name, so memory injection matches `SC_MEMORY_ROOT_PROMPT_HEAD` against `system[0]`.
- Native tool invocation does not enforce `args` length/count limits on `pro/tools/` tools and passes raw model arguments rather than zod-transformed values to `execute()`, so tools revalidate and coerce inputs inside `execute()`.

## Reading and trimming history

`history()` returns root user and assistant messages and tools in chronological order within each page. `nextCursor` retrieves an earlier page; native summary bookkeeping is hidden. Missing native sessions are reported, never implicitly recreated. `trimThread()` removes the oldest root messages before a cutoff on an idle dedicated thread. It leaves child sessions and workspace files alone. Removing oldest first keeps the retained history contiguous even if a delete fails partway through.

`traceMessage()` reads one observed message after checking that its session descends from the thread's root. Besides parts, model, tokens and finish reason, it returns the call's error (mapped and redacted as a turn failure), the requested reasoning effort (the native `variant` when it is an LRM effort value), the time from the message's creation to its first text or reasoning part, and per tool whether its output was truncated (`state.metadata.truncated`) and how a failed call failed: `interrupted` (`state.metadata.interrupted`), `invalid_input` (the pin's tool argument validation message) or `failed`. Native error text never leaves the Adapter. `childOutcome()` lists a child session from its newest message, 100 per request and at most the caller's cap, until it reaches the delegation's start message. Of the messages from that start up to the next given start message, the last assistant message that is not a compaction summary decides the outcome (`completed`, `failed`, `cancelled` or `unfinished`, also `unfinished` without one), and every assistant message counts for tokens. A span that could not be read in full is `unfinished` without tokens, and a missing child session rejects with `not_found`.
