/**
 * Instance limits: the counts, sizes and durations the instance bounds itself by.
 *
 * Owner: the entry process (`superclaw-runtime-service`). Consumers: the entry and the Runtime,
 * which read `DEFAULT_LIMIT_TABLE`, and the Runtime API contracts. Every value carries its source, so a
 * reviewer can tell a measured number from a requirement from a placeholder.
 */
import { z } from "zod";

/** Where a limit value comes from. */
export const BudgetSourceSchema = z.discriminatedUnion("kind", [
  /** A requirement, not a measurement: `ref` names it (e.g. `file upload API: 100 MiB`). */
  z.object({ kind: z.literal("requirement"), ref: z.string().min(1) }).strict(),
  /**
   * Measured: the machine, the day, the percentile, how many runs, and the measured value (in
   * the unit of what it bounds). The default table may round it up, never down.
   */
  z
    .object({
      kind: z.literal("measured"),
      sku: z.string().min(1),
      date: z.iso.date(),
      percentile: z.literal("p95"),
      runs: z.number().int().positive(),
      value: z.number().nonnegative(),
    })
    .strict(),
  /** Not measured yet; the value is a stand-in until it is. */
  z.object({ kind: z.literal("placeholder") }).strict(),
]);
export type BudgetSource = z.infer<typeof BudgetSourceSchema>;

const placeholder = { kind: "placeholder" } as const;

export const LimitIdSchema = z.enum([
  "sse.replay_events",
  "sse.replay_reasoning_events",
  "sse.replay_activity_events",
  "sse.replay_artifact_events",
  "sse.replay_citation_events",
  "sse.replay_source_events",
  "sources.per_reply",
  "artifacts.per_turn",
  "external_artifacts.per_turn",
  "citations.per_text_part",
  "files.upload_bytes",
  "api.idempotency_keys",
  "api.ended_turns_kept",
  "api.page_limit_default",
  "api.request_burst",
  "api.requests_per_second",
  "startup.give_up_ms",
  "runtime.step_budget",
  "runtime.lineage_budget",
  "permission.ask_timeout_ms",
  "question.ask_timeout_ms",
  "engine.call_ms",
  "lrm.management_wait_ms",
  "lrm.deadline_margin_ms",
  "lrm.local_queue_poll_ms",
  "lrm.local_queue_poll_timeout_ms",
  "trace.queue_waits_per_turn",
  "trace.child_messages_read",
  "engine.abort_ms",
  "router.mock_stream_read_ms",
  "turns.attachments_max",
  "turns.attachment_bytes",
  "schedules.max",
  "schedules.completed_kept",
  "schedules.min_interval_minutes",
  "schedules.prompt_chars",
  "schedules.name_chars",
  "schedules.concurrent_runs",
  "schedules.queue_wait_seconds",
  "schedules.run_timeout_seconds",
  "schedules.failure_disable_count",
  "schedules.runs_kept",
  "schedules.context_turns",
  "schedules.turn_retention_hours",
  "events.retention_hours",
  "events.max",
  "memory.retention_hours",
  "memory.note_chars",
  "memory.snapshot_chars",
  "memory.notes_max",
  "memory.writes_per_turn",
  "memory.snapshot_refresh_idle_minutes",
]).meta({ id: "LimitId" });
export type LimitId = z.infer<typeof LimitIdSchema>;

export const LimitSchema = z
  .object({
    id: LimitIdSchema,
    value: z.number().int().positive(),
    unit: z.enum(["events", "bytes", "count", "ms", "seconds", "minutes", "hours"]),
    /** What the limit bounds, and what a client sees at it. */
    why: z.string().min(1),
    source: BudgetSourceSchema,
  })
  .strict();
export type Limit = z.infer<typeof LimitSchema>;

export const LimitTableSchema = z
  .object({
    contract_version: z.literal(1),
    limits: z.array(LimitSchema).min(1),
  })
  .strict();
export type LimitTable = z.infer<typeof LimitTableSchema>;

const schedulerPlan = { kind: "requirement", ref: "docs/scheduling.md" } as const;

const memoryPlan = { kind: "requirement", ref: "docs/short-term-memory.md#who-can-write-a-note" } as const;

const referencesPlan = { kind: "requirement", ref: "docs/artifacts-and-citations.md#collection-and-replay-limits" } as const;

const localQueuePlan = { kind: "requirement", ref: "local model queue design: values" } as const;

const profileStepLimits = { kind: "requirement", ref: "agent profile: tool-call limits" } as const;

/** The limit table. Placeholder values are replaced by measurements. */
export const DEFAULT_LIMIT_TABLE: LimitTable = {
  contract_version: 1,
  limits: [
    { id: "sse.replay_events", value: 256, unit: "events", why: "events kept per turn stream for Last-Event-ID replay, not counting optional events; an older id gets 410 replay_unavailable", source: placeholder },
    { id: "sse.replay_reasoning_events", value: 256, unit: "events", why: "reasoning events kept per turn stream, counted apart so they never evict other events; an include=reasoning resume older than either window gets 410 replay_unavailable", source: placeholder },
    { id: "sse.replay_activity_events", value: 256, unit: "events", why: "activity events (tool.preparing, tool.progress, subagent.text.delta, subagent.delegated) kept per turn stream, counted apart so they never evict other events, with only the latest tool.progress of each call; an include=activity resume older than the windows it reads gets 410 replay_unavailable", source: placeholder },
    { id: "sse.replay_artifact_events", value: 256, unit: "events", why: "artifact events of both kinds kept per turn in an independent replay window", source: referencesPlan },
    { id: "sse.replay_citation_events", value: 256, unit: "events", why: "file citation events kept per turn in an independent replay window", source: referencesPlan },
    { id: "sse.replay_source_events", value: 256, unit: "events", why: "reply source snapshots kept per turn in an independent replay window", source: referencesPlan },
    { id: "sources.per_reply", value: 64, unit: "count", why: "distinct source URLs retained per reply in first-observed order; later sources are dropped", source: referencesPlan },
    { id: "artifacts.per_turn", value: 100, unit: "count", why: "workspace artifact publications or updates recorded per turn; later ones are dropped", source: referencesPlan },
    { id: "external_artifacts.per_turn", value: 100, unit: "count", why: "external file references registered per turn, independently of workspace artifacts; later ones are dropped", source: referencesPlan },
    { id: "citations.per_text_part", value: 100, unit: "count", why: "citations located per root reply text part; later ones are dropped", source: referencesPlan },
    { id: "files.upload_bytes", value: 104_857_600, unit: "bytes", why: "largest files.upload body (100 MiB); a larger one gets 413 payload_too_large", source: { kind: "requirement", ref: "file upload API: 100 MiB" } },
    { id: "api.idempotency_keys", value: 1_000, unit: "count", why: "Idempotency-Key entries the instance remembers", source: placeholder },
    { id: "api.ended_turns_kept", value: 100, unit: "count", why: "ended turns whose state and event log the instance keeps; an evicted turn's turns.get and turns.events answer 404 not_found", source: placeholder },
    { id: "api.request_burst", value: 500, unit: "count", why: "requests accepted at once per bucket (shared business routes and separate readiness); initial headroom for legitimate bursts before 429 rate_limited", source: placeholder },
    { id: "api.requests_per_second", value: 300, unit: "count", why: "tokens replenished per second per bucket; initial sustained rate chosen to bound extreme traffic without targeting normal use", source: placeholder },
    { id: "api.page_limit_default", value: 20, unit: "count", why: "items per page when a list request names no limit (the contract caps limit at 100)", source: placeholder },
    { id: "startup.give_up_ms", value: 60_000, unit: "ms", why: "after this an instance that isn't ready is failed; the entry and any service waiting on another stop waiting (a stage is overdue past its budget until then)", source: placeholder },
    { id: "runtime.step_budget", value: 100, unit: "count", why: "tool-call attempts per session and user turn before the step-horizon plugin (91) stops the agent; unset, the plugin uses 100", source: profileStepLimits },
    { id: "permission.ask_timeout_ms", value: 120_000, unit: "ms", why: "an unanswered approval request is denied after this timeout and emits approval.expired so the turn does not wait indefinitely", source: placeholder },
    { id: "question.ask_timeout_ms", value: 120_000, unit: "ms", why: "a question batch the user does not answer (questions.reply) is rejected after this, with question.expired, and the agent goes on without the answer, so no turn waits for ever", source: { kind: "requirement", ref: "agent questions design: timeout" } },
    { id: "runtime.lineage_budget", value: 250, unit: "count", why: "tool-call attempts across a session and its subagents in one user turn before the lineage-budget plugin (92) stops them; unset, the plugin uses 250", source: profileStepLimits },
    { id: "engine.call_ms", value: 30_000, unit: "ms", why: "maximum wait for one OpenCode call before returning upstream_failed, allowing time for an MCP tool fetch or a long session's message list; model turns use asynchronous prompts", source: placeholder },
    { id: "engine.abort_ms", value: 10_000, unit: "ms", why: "maximum wait for OpenCode to abort a session; on timeout turns.cancel returns upstream_failed and the turn fails with that reason", source: placeholder },
    { id: "lrm.management_wait_ms", value: 120_000, unit: "ms", why: "longest the Runtime waits for one LRM management answer (the /v1/lrm/* facade and model-settings coordination); past it the request fails as 504 lrm_timeout", source: placeholder },
    { id: "lrm.deadline_margin_ms", value: 10_000, unit: "ms", why: "taken off lrm.management_wait_ms in the deadline the Runtime sends LRM (x-lrm-deadline-ms), so LRM answers 504 model_probe_timeout, having saved nothing, before the Runtime stops waiting; covers the store write and response transfer after the last deadline check", source: placeholder },
    { id: "lrm.local_queue_poll_ms", value: 1_000, unit: "ms", why: "time between the end of one read of the LRM local queue and the start of the next while a turn runs", source: localQueuePlan },
    { id: "lrm.local_queue_poll_timeout_ms", value: 1_000, unit: "ms", why: "timeout of one read of the LRM local queue; a read past it fails and the next read decides", source: localQueuePlan },
    { id: "trace.queue_waits_per_turn", value: 64, unit: "count", why: "local model queue waits stored per turn for its trace; later waits are published as events and not stored", source: localQueuePlan },
    { id: "trace.child_messages_read", value: 1_000, unit: "count", why: "messages of a delegated child read for one delegation item of a trace page; when the delegation's start message is not reached within them, child_tokens is null and child_status is running or unknown", source: { kind: "requirement", ref: "turn trace design: values" } },
    { id: "router.mock_stream_read_ms", value: 120_000, unit: "ms", why: "read timeout for the mock upstream stream; the timeout and two retries fit inside the profile's 600 s OpenCode request timeout", source: placeholder },
    // Runtime API limits for turn attachments.
    { id: "turns.attachments_max", value: 10, unit: "count", why: "attachments one turns.create may reference; more is 400 invalid_request", source: placeholder },
    { id: "turns.attachment_bytes", value: 104_857_600, unit: "bytes", why: "largest single turns.create attachment (100 MiB, as files.upload_bytes); a larger one gets 413 attachment_too_large", source: placeholder },
    // Scheduled tasks and the instance event log (M1). A `completed` disabled schedule does not count towards schedules.max.
    { id: "schedules.max", value: 50, unit: "count", why: "schedules the instance holds, not counting those disabled as `completed`; creating or re-enabling one past it gets 409 schedule_limit_reached", source: schedulerPlan },
    { id: "schedules.completed_kept", value: 50, unit: "count", why: "schedules disabled as `completed` that the instance keeps; past it the one disabled longest ago is deleted, with its schedule thread", source: schedulerPlan },
    { id: "schedules.min_interval_minutes", value: 5, unit: "minutes", why: "shortest gap between two runs of a schedule (the smallest of the next 50 gaps for cron); a shorter one gets 422 schedule_invalid", source: schedulerPlan },
    { id: "schedules.prompt_chars", value: 4_000, unit: "count", why: "longest schedule prompt, in characters; a longer one gets 400 invalid_request", source: schedulerPlan },
    { id: "schedules.name_chars", value: 64, unit: "count", why: "longest schedule name, in characters; a longer one gets 400 invalid_request", source: schedulerPlan },
    { id: "schedules.concurrent_runs", value: 2, unit: "count", why: "schedule runs executing at once on the instance; further runs wait in one queue, first come first served. Ordinary turns are not counted", source: schedulerPlan },
    { id: "schedules.queue_wait_seconds", value: 600, unit: "seconds", why: "longest a schedule run waits for an execution slot; after it the run is skipped as `instance_busy`", source: schedulerPlan },
    { id: "schedules.run_timeout_seconds", value: 1_800, unit: "seconds", why: "longest a schedule run executes, from when its turn starts; past it the turn is cancelled and the turn and the run fail with `timeout`. Ordinary turns have no limit", source: placeholder },
    { id: "schedules.failure_disable_count", value: 10, unit: "count", why: "consecutive failed runs after which a schedule is disabled as `failures`", source: schedulerPlan },
    { id: "schedules.runs_kept", value: 10, unit: "count", why: "latest runs kept per schedule; older run records are deleted, their turns follow schedules.turn_retention_hours", source: schedulerPlan },
    { id: "schedules.context_turns", value: 10, unit: "count", why: "latest turns of a schedule thread kept in the agent's context; after each turn of the thread ends, older turns are removed from the agent's native session, and their trace answers 410 trace_unavailable while their result stays readable", source: schedulerPlan },
    { id: "schedules.turn_retention_hours", value: 24, unit: "hours", why: "how long a turn of a schedule thread stays readable after it was removed from the agent's context and finished; then it is deleted unless a kept run record names it. Matches events.retention_hours, so an event still kept names a readable turn, except one kept past its retention because no later write pruned it", source: schedulerPlan },
    { id: "events.retention_hours", value: 24, unit: "hours", why: "how long the instance event log keeps an event; a Last-Event-ID before the oldest kept event gets 410 replay_unavailable", source: schedulerPlan },
    { id: "events.max", value: 10_000, unit: "events", why: "events the instance event log keeps; older ones are deleted, and a Last-Event-ID before the oldest kept event gets 410 replay_unavailable", source: schedulerPlan },
    // Short-term memory (M1). The two snapshot rows are placeholders until measured on a real local upstream.
    { id: "memory.retention_hours", value: 168, unit: "hours", why: "how long a note lives from its last write (7 days); an expired note is deleted at the next read or write of notes or when the database opens, and no longer enters a snapshot or the list", source: memoryPlan },
    { id: "memory.note_chars", value: 500, unit: "count", why: "longest note, in characters, counted after whitespace is normalised and with `<`, `>` and `&` counted as `&lt;`, `&gt;` and `&amp;`, which is how the snapshot budget counts them; a longer text is refused as invalid_request, never truncated", source: memoryPlan },
    { id: "memory.snapshot_chars", value: 3_000, unit: "count", why: "most a snapshot's note lines take, in characters: each line as rendered (ID, local time, source counted as the longer 'another conversation', escaped text), without the fixed wording and tags; notes go in newest first, and the first that does not fit and all older ones stay out (undelivered). Keep it above the longest line a note of memory.note_chars can render (about 550 characters)", source: placeholder },
    { id: "memory.notes_max", value: 100, unit: "count", why: "notes a workspace stores; adding one past it first deletes the oldest, and the write does not fail. Provisional, to be set again from how many notes agents actually write", source: memoryPlan },
    { id: "memory.writes_per_turn", value: 20, unit: "count", why: "successful add, replace and remove calls together that one turn may make; a further one is refused as memory_write_limit_reached, and the next turn counts from zero", source: memoryPlan },
    { id: "memory.snapshot_refresh_idle_minutes", value: 10, unit: "minutes", why: "time since the thread's previous turn ended, after which the thread's next turn refreshes its snapshot, because the local model's prefix cache is then likely cold", source: placeholder },
  ],
};
