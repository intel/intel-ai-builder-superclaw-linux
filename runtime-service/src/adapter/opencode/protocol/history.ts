// SPDX-License-Identifier: Apache-2.0
import { AdapterError } from "../../errors";
import type { HistoryContent, HistoryMessage, HistoryPage, HistoryCursor } from "../../types";
import { attachmentPaths } from "./attachments";
import { redactStrings, toolA2ui, type ToolDisplay } from "./a2ui";
import type { OpenCodeClient } from "./client";
import type { References } from "./refs";
import { callError } from "./trace";
import { message, messageModel, object, string, text, type NativeMessage, type NativeObject } from "./values";

/** Tool arguments, redacted like tool output; null when the native part has none. */
export function toolInput(part: NativeObject, redact: (text: string) => string): Record<string, unknown> | null {
  const input = object(object(part.state)?.input);
  return input ? redactStrings(input, redact) as Record<string, unknown> : null;
}

export function toolContent(session: string, messageID: string, part: NativeObject, refs: References, redact: (text: string) => string,
  display?: ToolDisplay): Extract<HistoryContent, { type: "tool" }> | null {
  if (part.type !== "tool" || part.tool === "invalid") return null;
  const state = object(part.state);
  const status = state?.status;
  if (!["pending", "running", "completed", "error"].includes(text(status))) throw new AdapterError("protocol_error");
  const { a2ui, imageAssets } = display ?? toolA2ui(part, redact);
  return {
    type: "tool", callRef: refs.call(session, `${messageID}:${string(part.callID)}`), tool: string(part.tool),
    status: status === "completed" ? "ok" : status === "error" ? "error" : status === "running" ? "running" : "pending",
    output: redact(text(status === "error" ? state?.error : state?.output)),
    ...(a2ui ? { a2ui } : {}),
    ...(imageAssets ? { imageAssets } : {}),
  };
}

export function historyMessage(native: NativeMessage, refs: References, redact: (text: string) => string): HistoryMessage | null {
  const { info, parts } = native;
  if (info.summary === true) return null;
  if (info.role !== "user" && info.role !== "assistant") throw new AdapterError("protocol_error");
  const session = string(info.sessionID);
  const id = string(info.id);
  const created = object(info.time)?.created;
  if (typeof created !== "number" || !Number.isFinite(created)) throw new AdapterError("protocol_error");
  const content: HistoryContent[] = [];
  for (const part of parts) {
    const attached = attachmentPaths(part);
    if (attached) { content.push({ type: "attachments", paths: attached }); continue; }
    // The empty text part of an attachment-only user turn is a title anchor, not content.
    if (part.type === "text" && typeof part.text === "string" && !(info.role === "user" && !part.text)) content.push({ type: "text", text: redact(part.text), partRef: refs.part(session, string(part.id)) });
    const tool = toolContent(session, id, part, refs, redact);
    if (tool) content.push(tool);
  }
  if (!content.length && !info.error) return null;
  return { ref: refs.message(session, id), role: info.role, createdAt: created, content,
    error: callError(info, redact), model: info.role === "assistant" ? messageModel(info) : null };
}

export async function readHistory(client: OpenCodeClient, refs: References, session: string, redact: (text: string) => string,
  options: { readonly cursor?: HistoryCursor; readonly limit?: number } = {}): Promise<HistoryPage> {
  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new AdapterError("invalid_input");
  let before = options.cursor ? refs.before(session, options.cursor) : undefined;
  const seen = new Set<string>();
  for (let page = 0; page < 1000; page++) {
    const query = new URLSearchParams({ limit: String(limit), ...(before === undefined ? {} : { before }) });
    const response = await client.json("GET", `/session/${encodeURIComponent(session)}/message?${query}`);
    if (!Array.isArray(response.value)) throw new AdapterError("protocol_error");
    const items = response.value.map(message).map((item) => {
      if (item.info.sessionID !== session) throw new AdapterError("protocol_error");
      return historyMessage(item, refs, redact);
    }).filter((item): item is HistoryMessage => item !== null);
    const next = response.headers.get("x-next-cursor");
    if (next && (seen.has(next) || next === before)) throw new AdapterError("protocol_error");
    if (next) seen.add(next);
    if (items.length || !next) return { items, nextCursor: next ? refs.cursor(session, next) : null };
    before = next; // Skip native-only compaction bookkeeping, never expose its summary.
  }
  throw new AdapterError("protocol_error");
}
