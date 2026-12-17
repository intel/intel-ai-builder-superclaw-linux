// SPDX-License-Identifier: Apache-2.0
import { object, record, text, type NativeObject } from "../protocol/values";

/** Scripted model only; never pretends to implement the shared router contract. */
export interface ModelRequest {
  readonly body: NativeObject;
  readonly headers: Headers;
}
export type ModelReply = ({ readonly text: string } | { readonly tool: string; readonly arguments: NativeObject } |
  { readonly error: string; readonly status: number; readonly code?: string; readonly errorType?: string; readonly headers?: Record<string, string> }) & {
  /** Synthetic reported usage for deterministic native overflow/compaction tests. */
  readonly usage?: { readonly prompt_tokens: number; readonly completion_tokens: number; readonly total_tokens: number };
  /** Streamed reasoning chunks sent before the reply, in the named Chat Completions delta field. */
  readonly reasoning?: { readonly field: "reasoning_content" | "reasoning"; readonly chunks: readonly string[] };
};

export function scriptedModel(respond: (request: ModelRequest) => ModelReply | Promise<ModelReply>) {
  const requests: ModelRequest[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(request) {
    const url = new URL(request.url);
    if (!url.pathname.endsWith("/chat/completions")) return new Response(null, { status: 404 });
    const body = record(await request.json());
    const received = { body, headers: request.headers };
    requests.push(received);
    const answer = await respond(received);
    if ("error" in answer) return Response.json({ error: { message: answer.error, type: answer.errorType ?? "configuration_error", code: answer.code ?? "model_not_configured" } }, { status: answer.status, headers: answer.headers });
    const id = `chatcmpl-${crypto.randomUUID()}`;
    const call = `call_${crypto.randomUUID().replaceAll("-", "")}`;
    const toolCalls = "tool" in answer ? [{ index: 0, id: call, type: "function", function: { name: answer.tool, arguments: JSON.stringify(answer.arguments) } }] : undefined;
    const content = "text" in answer ? answer.text : null;
    const finish = toolCalls ? "tool_calls" : "stop";
    const usage = answer.usage ?? { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
    if (body.stream !== true) {
      return Response.json({ id, object: "chat.completion", model: body.model, choices: [{ index: 0, message: { role: "assistant", content, ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: finish }], usage });
    }
    const chunk = (delta: NativeObject, finish_reason: string | null, extra: NativeObject = {}): string =>
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: body.model, choices: [{ index: 0, delta, finish_reason }], ...extra })}\n\n`;
    const thinking = answer.reasoning?.chunks.map((value, index) =>
      chunk({ ...(index === 0 ? { role: "assistant" } : {}), [answer.reasoning!.field]: value }, null)).join("") ?? "";
    const stream = thinking + chunk({ role: "assistant", ...(toolCalls ? { tool_calls: toolCalls } : { content }) }, null) +
      chunk({}, finish, { usage }) + "data: [DONE]\n\n";
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  } });
  return { baseURL: `http://127.0.0.1:${server.port}/v1`, requests, stop: () => server.stop(true) };
}

/** Text of the last user message as the user wrote it, without the pin's leading `[Sent on <date>]` line. */
export function lastUser(body: NativeObject): string {
  const messages = Array.isArray(body.messages) ? body.messages.map(record) : [];
  const content = messages.findLast((item) => item.role === "user")?.content;
  const written = Array.isArray(content) ? content.map((part) => text(object(part)?.text)).join("\n") : text(content);
  return written.replace(/^\[Sent on [^\]\n]+\]\n?/, "");
}

export function hasToolResult(body: NativeObject): boolean {
  return Array.isArray(body.messages) && body.messages.some((item: unknown) => object(item)?.role === "tool");
}