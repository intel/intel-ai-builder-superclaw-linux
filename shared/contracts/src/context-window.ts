/**
 * LRM owns the context window.
 *
 * A probed window uses the local service's `-c`, `--parallel`, `--kv-unified` and probes;
 * an endpoint window comes from the endpoint contract. Other layers use the reported value.
 *
 * Channels:
 * 1. load: the orchestrator writes `usable` into the materialised config's `limit`.
 * 2. per request: the router's response headers (`LRM_RESPONSE_HEADERS`) and the
 *    runtime's request headers (`RUNTIME_REQUEST_HEADERS`).
 * 3. change: a `context.window_changed{version}` event; it does not fire in v1.4, where the
 *    window is fixed for the instance's life.
 */
import { z } from "zod";

export const ModelAliasSchema = z.enum(["auto", "cloud-model", "local-model"]);
export type ModelAlias = z.infer<typeof ModelAliasSchema>;

/** Where the window came from. There is no "default": a window without a source is refused. */
export const ContextWindowSourceSchema = z.enum(["probe", "endpoint", "mock", "override"]);
export type ContextWindowSource = z.infer<typeof ContextWindowSourceSchema>;

const tokens = () => z.number().int().nonnegative();

/**
 * The window of one alias.
 *
 * `usable = context − output_reserve − safety`, and it is the router's admission cap for
 * the alias: equal by construction, never a second number. Build a window with
 * `contextWindow()`, which derives it; the schema refuses a window where it differs.
 *
 * `auto`: `usable` is the smallest `usable` among the slots `auto` may route to (the local
 * cap in the hybrid configuration), and `physical_model` and `tokenizer` are that slot's.
 * The runtime then compacts at the local limit whatever the router picks per request;
 * escalating to a larger window is the router's own routing decision.
 */
export const ContextWindowSchema = z
  .object({
    alias: ModelAliasSchema,
    physical_model: z.string().min(1),
    /** `llama.cpp:<bundle>`, or the family the endpoint declares. */
    tokenizer: z.string().min(1),
    /** Probed window: per-slot `n_ctx_seq` (`-c / parallel` unless kv-unified). Endpoint: `max_input_tokens`. */
    context: z.number().int().positive(),
    output_reserve: tokens(),
    safety: tokens(),
    usable: z.number().int().positive(),
    /** Endpoint windows always use `{ parallel: 1, kv_unified: false }`. */
    slots: z.object({ parallel: z.number().int().positive(), kv_unified: z.boolean() }).strict(),
    source: ContextWindowSourceSchema,
    /** Starts at 1; grows by one on each `context.window_changed`. */
    version: z.number().int().min(1),
  })
  .strict()
  .refine((w) => w.usable === w.context - w.output_reserve - w.safety, {
    message: "usable must equal context − output_reserve − safety",
    path: ["usable"],
  })
  .refine((w) => w.source !== "endpoint" || (w.slots.parallel === 1 && !w.slots.kv_unified), {
    message: "an endpoint window has slots { parallel: 1, kv_unified: false }",
    path: ["slots"],
  });
export type ContextWindow = z.infer<typeof ContextWindowSchema>;

/** A window with `usable` derived. Throws when the fields break the contract (no source, say). */
export function contextWindow(fields: Omit<ContextWindow, "usable">): ContextWindow {
  return ContextWindowSchema.parse({ ...fields, usable: fields.context - fields.output_reserve - fields.safety });
}

// ---------------------------------------------------------------------------------------
// Errors of `GET /llm-router/v1/context-window`
// ---------------------------------------------------------------------------------------

/**
 * `GET /llm-router/v1/context-window` distinguishes a pending local slot from a failed one:
 * - `context_window_unknown` (503): the local slot's commit is still in progress. Wait and
 *   read again, up to `startup.give_up_ms`.
 * - `local_slot_failed` (502): the startup commit failed for good (the local model could not
 *   be activated). `message` carries the router's cause, e.g.
 *   `model_binding_activation_failed: process exited early with code 1`. Stop now, naming the
 *   stage (`startup.llmrouter_ready`) and the cause.
 */
export const CONTEXT_WINDOW_ERRORS = { context_window_unknown: 503, local_slot_failed: 502 } as const;
export type ContextWindowErrorCode = keyof typeof CONTEXT_WINDOW_ERRORS;

/** The error body of `GET /llm-router/v1/context-window`: the router's `{ error: { code, message } }` envelope. */
export const ContextWindowErrorBodySchema = z
  .object({
    error: z
      .object({
        code: z.enum(Object.keys(CONTEXT_WINDOW_ERRORS) as [ContextWindowErrorCode, ...ContextWindowErrorCode[]]),
        message: z.string().min(1),
      })
      .strict(),
  })
  .strict();
export type ContextWindowErrorBody = z.infer<typeof ContextWindowErrorBodySchema>;

// ---------------------------------------------------------------------------------------
// Channel 2: headers
// ---------------------------------------------------------------------------------------

/** The router's response headers, on every chat response: streaming, non-streaming and its own errors. */
export const LRM_RESPONSE_HEADERS = {
  /** The prompt count the router admitted the request against; OpenCode bases its local Read budget on it. */
  prompt_tokens: "x-lrm-prompt-tokens",
  /** `ContextWindow(<requested alias>).usable`. */
  context_window: "x-lrm-context-window",
  /** `ContextWindow.version`. */
  context_version: "x-lrm-context-version",
} as const;

/** The runtime's request headers the router reads. All optional to the router. */
export const RUNTIME_REQUEST_HEADERS = {
  /** `agent`, `compaction`, `title` or `summary` (`RequestKindSchema`). */
  request_kind: "x-opencode-request-kind",
  /** The number of messages in the request, where the runtime's anchor delta starts. */
  message_count: "x-opencode-message-count",
  /** The `x-lrm-context-version` the runtime's anchor holds, echoed back. */
  context_version: "x-opencode-context-version",
  /** The runtime's belief of the window (`oc_usable` in the ledger); must equal the router's. */
  context_usable: "x-opencode-context-usable",
  context_reserve: "x-opencode-context-reserve",
  baseline_prompt: "x-opencode-baseline-prompt",
  baseline_tools: "x-opencode-baseline-tools",
  next_request_estimate: "x-opencode-next-request-estimate",
} as const;

export const RequestKindSchema = z.enum(["agent", "compaction", "title", "summary"]);
export type RequestKind = z.infer<typeof RequestKindSchema>;

const decimal = (rule: "positive" | "non-negative") =>
  z.string().regex(rule === "positive" ? /^[1-9][0-9]*$/ : /^(0|[1-9][0-9]*)$/, `must be a ${rule} decimal integer`);

/** The three context `x-lrm-*` headers, all required. Other headers may be present. */
export const LrmResponseHeadersSchema = z.looseObject({
  "x-lrm-prompt-tokens": decimal("positive"),
  "x-lrm-context-window": decimal("positive"),
  "x-lrm-context-version": decimal("positive"),
});
export type LrmResponseHeaders = z.infer<typeof LrmResponseHeadersSchema>;

/** The runtime's request headers, each optional; a present one must be well formed. */
export const RuntimeRequestHeadersSchema = z.looseObject({
  "x-opencode-request-kind": RequestKindSchema.optional(),
  "x-opencode-message-count": decimal("non-negative").optional(),
  "x-opencode-context-version": decimal("positive").optional(),
  "x-opencode-context-usable": decimal("positive").optional(),
  "x-opencode-context-reserve": decimal("non-negative").optional(),
  "x-opencode-baseline-prompt": decimal("non-negative").optional(),
  "x-opencode-baseline-tools": decimal("non-negative").optional(),
  "x-opencode-next-request-estimate": decimal("non-negative").optional(),
});
export type RuntimeRequestHeaders = z.infer<typeof RuntimeRequestHeadersSchema>;
