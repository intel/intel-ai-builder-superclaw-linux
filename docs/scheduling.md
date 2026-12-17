<!-- SPDX-License-Identifier: Apache-2.0 -->
# Scheduled tasks and the instance event stream

A schedule owns a dedicated conversation thread. Creating it does not turn the conversation that requested it into a background job. Each run uses the dedicated thread, and the client decides where to deliver its result.

## From a request to a run

1. A client creates a task with a model alias and an idempotency key. Idempotency keys are scoped per endpoint: create compares `workspace_id` and the request body as sent (including `in_minutes` before timestamp conversion); **Run now** compares `workspace_id` and `schedule_id`. Keys are removed when their task or run is deleted. `GET .../schedules` returns all tasks without pagination (`next_cursor: null`), and renaming a dedicated schedule thread through `PATCH .../threads/{id}` returns `400 invalid_request` (rename the task instead).
2. The agent can also manage tasks through `sc_schedule`: the Adapter identifies the caller and Runtime takes the model alias from the originating turn. [Schedule operations](../runtime-service/src/runtime/schedule-operations.ts) and [confirmation checks](../runtime-service/src/runtime/schedule-confirmation.ts) enforce the conversation rules:
   - Before creating or modifying a task, the agent lists existing tasks in the current interactive turn.
   - When a one-time event overlaps an existing enabled one-time task, Runtime rejects the mutation without changing storage and records a pending confirmation with a 15-minute TTL. Confirmation must come from a subsequent real user turn (keep original time, move start time or cancel), not from the `question` tool (whose answer returns as a tool result inside the same turn). Direct HTTP API calls do not use this confirmation step.
   - An out-of-policy time value (`in_minutes <= 0`, below the minimum interval or over 366 days) locks further schedule mutations in that interactive turn and ends the turn with `schedule_time_invalid`; history supplies the clarification. Syntactic or calendar errors (such as past timestamps, DST gaps or invalid cron syntax) return ordinary tool rejections without locking the turn.
3. [Schedule time calculation](../runtime-service/src/runtime/schedule-time.ts) resolves one-time `at` tasks (dropping seconds; `in_minutes` from `1` to `527040` rounds up to the next whole minute and stores absolute UTC), fixed-interval `every` tasks (up to `527040` minutes, anchor dropping sub-minute precision) and five-field `cron` expressions (day-of-month and day-of-week OR semantics; no seconds or non-standard macros). Local times and cron use the instance's `TZ`; a DST-skipped local time returns `422 schedule_invalid`, and a DST-repeated local time resolves to the earlier occurrence. Changing `schedule` while a one-time task's scheduled run is queued or executing returns `409 schedule_running`. An interval keeps its anchor across restarts, skipped runs and manual runs; changing its schedule sets a new anchor.
4. The [scheduler](../runtime-service/src/runtime/scheduler.ts) sets a timer for the next due task and checks periodically for clock jumps. Trigger admission evaluates skip reasons in order: `previous_run_active`, shared FCFS queue wait (`instance_busy` after 10 minutes), `thread_busy`, `not_accepting_turns`; triggers delayed beyond 2 minutes record `timer_delayed`, and missed-trigger accounting caps `missed_count` at 100 per check. A skip has a run record but no turn. **Run now** leaves the regular trigger time alone and rejects an overlapping run of the same task.
5. An admitted run submits an unattended turn through the normal execution path, prefixed with an unattended notice (`[Scheduled task "{name}" · scheduled for {local time} ({timezone})]` or `run now at ...`). A user chatting directly in the same thread starts an interactive turn. Clients use `schedule.run.finished` to find the outcome and read the turn result when there is a turn. A completed reply equal to `[SILENT]` after trimming whitespace (case-sensitive) is stored as usual and signals that delivery can be suppressed.

```mermaid
flowchart LR
    Due[Task due] --> Admit{Run admitted?}
    Admit -->|No| Skip[Skipped run without a turn]
    Admit -->|Yes| Turn[Unattended turn on dedicated thread]
    Turn --> Finished[schedule.run.finished]
    Skip --> Finished
    Finished --> Client[Client checks outcome before delivery]
```

## Task lifecycle and failures

Disabling a task explicitly cancels its queued or executing runs; automatic disablement (`completed` or `failures`) cancels nothing. Repeating the same `enabled` value is a no-op (no failure reset, anchor change or `schedule.updated` event). If the agent deletes the current task during an unattended run, Runtime disables it as `completed` so the active run can finish and deliver. Deleting a task shares its dedicated thread's `deleting` mark (no separate deleting state): `schedule.deleted` and `thread.deleted` commit once on initial mark, and runs cancelled by deletion do not emit `turn.finished` or `schedule.run.finished`.

Consecutive failure counts increment on `failed`, reset to `0` on `completed`, and stay unchanged on `skipped` or `cancelled`. An unexpected pre-start fault on a queued run records `failed` / `internal` with no turn and counts toward consecutive failures. `schedules.run_timeout_seconds` excludes queue and model-settings waits; if a turn completes during timeout cancellation it is still recorded as `timeout`, and if the Adapter has not returned 30 seconds after cancellation Runtime force-ends the turn and releases the concurrency slot.

## Restart and retention

On restart, Runtime records queued runs as skipped and executing runs as interrupted failures. At readiness it accounts for triggers missed during downtime as skipped, then schedules the next future trigger; it does not send a burst of overdue reminders. A missed one-time task is completed and disabled.

The dedicated thread retains the latest `schedules.context_turns` turns, including interactive ones. Context trimming cuts at the `created_at` timestamp of the oldest kept turn rather than a raw message count, so a turn or compaction summary is never split; new prompts on that thread wait while trimming runs, and the scheduler releases its concurrency slot after trimming finishes. Trimming a turn's native messages makes its trace unavailable. Runtime keeps its result until the turn is outside that context, its finish time is older than `schedules.turn_retention_hours`, and no retained run record refers to it. Completed-task retention (`schedules.completed_kept`) skips tasks with active runs. The [schedule store](../runtime-service/src/runtime/schedule-store.ts) keeps the latest `schedules.runs_kept` records per task. Ordinary threads do not use this schedule-specific trim. The [limit table](../shared/contracts/src/instance-budgets.ts) defines the schedule, run and event retention budgets.

## Reconnect without missing a change

Runtime exposes an instance event stream (`GET /v1/events`) for clients to subscribe to rather than pushing outbound webhooks, keeping delivery compatible with restricted-egress environments and letting clients own push fan-out and retries.

Subscribe to `GET /v1/events` **before** reading the initial task and run lists. Buffer events during those reads, then apply them in sequence. The stream sends an immediate `: subscribed` comment line and 15-second keepalives so HTTP clients and proxies flush headers promptly. Persistent schedule changes and their events commit together (event pruning happens in the same transaction). The instance stream starts at the subscription point when no cursor is supplied; its sequence survives restarts. On reconnect, send the last processed sequence as `Last-Event-ID`. For `410 replay_unavailable`, or if a lagging subscriber is disconnected after its unread events are pruned, open a fresh subscription and read the state again.

The instance stream covers dedicated schedule threads, scheduled runs and `agent.reload.updated` (scoped to the current boot with `workspace_id: null`). It does not emit ordinary conversation deltas, traces, file changes, LRM settings changes or `status.changed`; text and tool progress belong to the separate [turn event stream](../runtime-service/README.md#events-history-and-trace). Closed approvals do not reappear in approval lists, `final_message_id` is carried on `turn.finished`, and `turn.finished` closes open approvals without separate approval events.

The [schedule contract](../shared/contracts/src/runtime-schedule.ts) defines the records. The [scheduler tests](../runtime-service/src/runtime/scheduler.test.ts) exercise triggering, admission and recovery; the [HTTP tests](../runtime-service/src/runtime/schedules-http.test.ts) cover the client entry points.
