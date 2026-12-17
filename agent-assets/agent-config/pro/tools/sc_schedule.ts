// SPDX-License-Identifier: Apache-2.0
import { tool } from "@opencode-ai/plugin"

/**
 * Scheduled tasks and reminders, managed through the Runtime.
 *
 * The tool holds no schedule state. It posts the call to the OpenCode Adapter's loopback callback, which names the
 * conversation it comes from, and the Runtime decides what that conversation may do. The address and token are
 * the Adapter's, given to this process as SC_ADAPTER_CALLBACK_URL and SC_ADAPTER_CALLBACK_TOKEN; the request is the
 * schedule operation of the Runtime contract plus this call's session ID.
 */

const TIMEOUT_MS = 30_000

type Result =
  | { status: "ok"; response: unknown }
  | { status: "rejected"; code: string; message: string }
  | { error?: string }

/** Shortens HH:MM:SS clock times in the event text to HH:MM, the form the Runtime compares with the event range. */
const withoutSeconds = (text: string): string =>
  text.replace(/(?<![\d:])((?:[01]\d|2[0-3]):[0-5]\d):[0-5]\d(?![\d:])/g, "$1")

export default tool({
  description:
    "Create and manage scheduled tasks and reminders. A scheduled task runs a prompt of yours at a planned time, on its own, in its own conversation, and its final reply is delivered to the user. " +
    "Always call action=list first in THIS turn before create/update, including confirmations. It returns the current local time (`now`), time zone and existing schedules. " +
    "Use point for reminders without an explicit duration; never invent occupancy. Preserve full event duration on edits; times in name/prompt must agree with the schedule, so when changing the time, also pass name/prompt with the new time or without times. Runtime adds the dated range. " +
    "Submit create/update even for an overlap: Runtime freezes conflicts WITHOUT writing. Explain its refusal and request one of its exact replies in a later user turn; then list and retry the pending action, restating name/prompt for the new time if it moves. Only the frozen proposal is authorized. Never change other tasks or add an end reminder. Unknown ranges and recurring events are not checked. " +
    "When the user asks what scheduled tasks or reminders exist, their status or their next run time, call action=list yourself and answer from the result; never tell the user to run it. " +
    "Then convert the user's words to a schedule: {kind:\"at\", in_minutes:N} for 'in N minutes' (N from 1 to 527040), {kind:\"at\", at:\"2026-11-03T09:00:00\"} for one date and time (read in the local time zone unless it has an offset), " +
    "{kind:\"every\", minutes:N} for a fixed interval (at least 5 minutes unless the instance is configured otherwise), or {kind:\"cron\", expr:\"0 9 * * 1-5\"} with five fields (minute hour day-of-month month day-of-week; no seconds, aliases such as @daily, or L, W, # forms). " +
    "After creating or changing one, repeat the planned time from `next_run_local` to the user so they can confirm it. " +
    "The prompt must be self-contained: the run cannot see this conversation, only the short-term memory notes, which may not hold what it needs, so include everything it needs (who, what, where to look, how to word the answer). " +
    "If a run has nothing worth telling the user (for example a check that found no change), the prompt should make it reply with exactly [SILENT] and nothing else. " +
    "Actions: list; create (name, prompt, schedule); get (schedule_id); update (schedule_id, and any of name, prompt, schedule, enabled; enabled=false pauses it, true resumes it); delete (schedule_id); run (schedule_id: run once now). " +
    "You cannot choose the model: a schedule you create uses the model of this conversation. " +
    "You cannot delete, or run now, the schedule whose own conversation you are in. Inside a scheduled run you can only list, get or delete that same schedule: delete ends it after this run, and your final reply is still delivered.",
  args: {
    action: tool.schema.enum(["list", "create", "get", "update", "delete", "run"]).describe("What to do."),
    schedule_id: tool.schema.string().optional().describe("The schedule, for get, update, delete and run: its `id` from list or create."),
    name: tool.schema.string().optional().describe("Short name, at most 64 characters, for create or update."),
    prompt: tool.schema.string().optional().describe("What each run is asked to do, at most 4000 characters, self-contained, for create or update."),
    event: tool.schema.discriminatedUnion("kind", [
      tool.schema.object({ kind: tool.schema.literal("point") }).strict(),
      tool.schema.object({
        kind: tool.schema.literal("event"),
        duration_minutes: tool.schema.number().int().min(1).max(1440).describe("Full duration in minutes, as a JSON number, not a string."),
      }).strict(),
    ]).optional().describe("One-time create metadata, separate from schedule (kind=at): {kind:\"point\"} or {kind:\"event\",duration_minutes:N}. Omit on edits/confirmations to retain duration."),
    schedule: tool.schema
      .object({
        kind: tool.schema.enum(["at", "every", "cron"]),
        at: tool.schema.string().optional().describe("kind=at: a date and time such as 2026-11-03T09:00:00, in the local time zone unless it ends in Z or an offset like +08:00."),
        in_minutes: tool.schema.number().optional().describe("kind=at: minutes from now, 1 to 527040; use this for 'in N minutes'. Give this or `at`, not both."),
        minutes: tool.schema.number().optional().describe("kind=every: the interval in whole minutes, at least 5."),
        expr: tool.schema.string().optional().describe("kind=cron: five fields, in the local time zone."),
      })
      .optional()
      .describe("When to run, for create, or to change it in update."),
    enabled: tool.schema.boolean().optional().describe("update only: false pauses the schedule, true resumes it."),
  },
  async execute(args, context) {
    const url = process.env.SC_ADAPTER_CALLBACK_URL
    const token = process.env.SC_ADAPTER_CALLBACK_TOKEN
    if (!url || !token) throw new Error("Scheduled tasks are not available in this deployment.")
    // Send only what was given: the Runtime refuses fields an action does not take.
    const request = Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined))
    for (const field of ["name", "prompt"] as const) {
      if (typeof request[field] === "string") request[field] = withoutSeconds(request[field])
    }
    let status = 0
    let result: Result = {}
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ ...request, session_id: context.sessionID }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      status = response.status
      result = (await response.json().catch(() => ({}))) as Result
    } catch (error) {
      throw new Error(`The scheduler could not be reached: ${error instanceof Error ? error.message : String(error)}`)
    }
    if ("status" in result && result.status === "ok") return JSON.stringify(result.response, null, 2)
    if ("status" in result && result.status === "rejected") throw new Error(`${result.code}: ${result.message}`)
    throw new Error(("error" in result && result.error) || `The scheduler failed (HTTP ${status}).`)
  },
})
