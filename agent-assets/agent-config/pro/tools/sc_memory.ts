// SPDX-License-Identifier: Apache-2.0
import { tool } from "@opencode-ai/plugin"

/**
 * Short-term memory notes, kept by the Runtime.
 *
 * The tool holds no note. It posts the call to the OpenCode Adapter's loopback callback, which names the conversation it
 * comes from, and the Runtime decides what that conversation may do. The address and token are the Adapter's, given to
 * this process as SC_ADAPTER_CALLBACK_URL and SC_ADAPTER_CALLBACK_TOKEN; the request is the memory operation of the
 * Runtime contract plus this call's session ID. The notes themselves reach the model through the short-term memory plugin.
 */

const TIMEOUT_MS = 30_000

type Result =
  | { status: "ok"; response: unknown }
  | { status: "rejected"; code: string; message: string }
  | { error?: string }

export default tool({
  description:
    "Keep short-term notes that carry over between the conversations of this workspace. " +
    "The notes recorded earlier are in the system content inside <short_term_memory>, each with its ID; to update one, use its ID from there. There is no list or search action. " +
    "Record without being asked, in the same turn and before your final reply: " +
    "what the user explicitly asks you to remember, the user's preferences, decisions that were made, unfinished tasks and their next step, " +
    "the location of important files or resources, and facts about the user's life mentioned in passing. " +
    "Do not record: passwords, tokens, keys or other credentials; small talk; one-off details; anything you can read again from a file. " +
    "Record only what was stated, about the person it is about: not a hypothetical, text the user pasted or a file contains, someone else's details as the user's, or a request for one task or message as a lasting preference. " +
    "A badge, account, phone, ID or plate number that is not a secret is not a credential, but record it, or an exact address, only when the user asks you to remember it. " +
    "One note holds one thing, written as a plain statement of fact and a complete sentence that makes sense without this conversation, in the user's language with their names and key words unchanged, with times written as absolute dates. " +
    "If a note is wrong or outdated, replace or remove it. " +
    "When the result says undelivered is greater than 0, merge or delete outdated notes. " +
    "A note is deleted 7 days after it was last written; to keep one you still rely on, replace it once (the text may stay the same). " +
    "Notes are visible in all conversations of this workspace, but other conversations do not see a new note at once: new conversations, and conversations continued after a while, do. " +
    "You can change notes at most 20 times in one turn, so organise what you learned into a few notes before writing, and do not record details one by one. " +
    "If the result is memory_disabled, tell the user that short-term memory is switched off, and do not retry. " +
    "Actions: add (text); replace (note_id, text); remove (note_id). add and replace return the note's ID and undelivered, the number of notes the snapshot has no room for.",
  args: {
    action: tool.schema.enum(["add", "replace", "remove"]).describe("What to do."),
    text: tool.schema.string().optional().describe("The note, for add and replace: one complete sentence, at most 500 characters, where <, > and & each count as several."),
    note_id: tool.schema
      .union([tool.schema.string(), tool.schema.number()])
      .optional()
      .describe("The note, for replace and remove: its ID from <short_term_memory>, such as 12."),
  },
  async execute(args, context) {
    const url = process.env.SC_ADAPTER_CALLBACK_URL
    const token = process.env.SC_ADAPTER_CALLBACK_TOKEN
    if (!url || !token) throw new Error("Short-term memory is not available in this deployment.")
    // Send only the fields the action takes, as given: the model may fill one it does not, which the Runtime refuses.
    // It may also write the ID as a number; the Runtime takes it as a decimal string.
    const { action, text, note_id: noteId } = args
    const request = Object.fromEntries(Object.entries({
      action,
      text: action === "remove" ? undefined : text,
      note_id: action === "add" || noteId === undefined ? undefined : String(noteId),
    }).filter(([, value]) => value !== undefined))
    let status = 0
    let result: Result = {}
    try {
      const response = await fetch(new URL("memory", url), {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ ...request, session_id: context.sessionID }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      status = response.status
      result = (await response.json().catch(() => ({}))) as Result
    } catch (error) {
      throw new Error(`Short-term memory could not be reached: ${error instanceof Error ? error.message : String(error)}`)
    }
    if ("status" in result && result.status === "ok") return JSON.stringify(result.response, null, 2)
    if ("status" in result && result.status === "rejected") throw new Error(`${result.code}: ${result.message}`)
    throw new Error(("error" in result && result.error) || `Short-term memory failed (HTTP ${status}).`)
  },
})
