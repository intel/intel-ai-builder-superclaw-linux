// SPDX-License-Identifier: Apache-2.0
import { LrmReasoningEffortSchema } from "@superclaw/contracts";
import { nativeFailure } from "../../errors";
import type { AdapterFailure, ChildOutcome, TraceReasoningEffort, TurnTokens } from "../../types";
import { messageTokens, object, type NativeMessage, type NativeObject } from "./values";

type Redact = (text: string) => string;

/** A native message's error, mapped as a turn failure and redacted; null when it has none. */
export function callError(info: NativeObject, redact: Redact): AdapterFailure | null {
  if (!info.error) return null;
  const failure = nativeFailure(info.error);
  return { ...failure, message: redact(failure.message) };
}

/** The pin stores the requested effort as the message's variant; `inherit` and unknown values are not efforts. */
export function reasoningEffort(info: NativeObject): TraceReasoningEffort | null {
  const parsed = LrmReasoningEffortSchema.safeParse(info.variant);
  return parsed.success ? parsed.data : null;
}

const timestamp = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

/**
 * From the message's creation to the earliest start of a text or reasoning part. Tool parts do not count: their start is
 * when execution began, after the model had finished the call.
 */
export function firstOutputMs(info: NativeObject, parts: readonly NativeObject[]): number | null {
  const created = timestamp(object(info.time)?.created);
  if (created === null) return null;
  let first: number | null = null;
  for (const part of parts) {
    if (part.type !== "text" && part.type !== "reasoning") continue;
    const start = timestamp(object(part.time)?.start);
    if (start !== null && (first === null || start < first)) first = start;
  }
  return first !== null && first >= created ? first - created : null;
}

/** Whether a tool's output was shortened, and how a failed call failed, from its native state; never its error text. */
export function toolFacts(part: NativeObject): { outputTruncated: boolean | null; errorKind: "interrupted" | "invalid_input" | "failed" | null } {
  const state = object(part.state), metadata = object(state?.metadata);
  const outputTruncated = typeof metadata?.truncated === "boolean" ? metadata.truncated : null;
  if (state?.status !== "error") return { outputTruncated, errorKind: null };
  if (metadata?.interrupted === true) return { outputTruncated, errorKind: "interrupted" };
  // The pin's tool argument validation error; the real pin test fails when an upgrade changes it.
  const invalid = typeof state.error === "string" && typeof part.tool === "string" &&
    state.error.startsWith(`The ${part.tool} tool was called with invalid arguments:`);
  return { outputTruncated, errorKind: invalid ? "invalid_input" : "failed" };
}

/**
 * The outcome of a child over its span, chronological. The last assistant message that is not a compaction summary
 * decides the outcome; every assistant message, summaries included, counts for tokens.
 */
export function spanOutcome(span: readonly NativeMessage[], redact: Redact): ChildOutcome {
  const sum = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  let counted = false, missing = false;
  let last: NativeObject | undefined;
  for (const { info } of span) {
    if (info.role !== "assistant") continue;
    if (info.summary !== true) last = info;
    const tokens = messageTokens(info);
    if (!tokens) { missing = true; continue; }
    counted = true;
    sum.input += tokens.input; sum.output += tokens.output; sum.reasoning += tokens.reasoning;
    sum.cacheRead += tokens.cacheRead; sum.cacheWrite += tokens.cacheWrite;
  }
  const error = last ? callError(last, redact) : null;
  const outcome: ChildOutcome["outcome"] = error ? (error.code === "execution_interrupted" ? "cancelled" : "failed")
    : last && timestamp(object(last.time)?.completed) !== null &&
      typeof last.finish === "string" && last.finish.length > 0 && last.finish !== "tool-calls" ? "completed"
    : "unfinished";
  const tokens: TurnTokens | null = counted ? { ...sum, complete: !missing && outcome !== "unfinished" } : null;
  return { outcome, error, tokens };
}
