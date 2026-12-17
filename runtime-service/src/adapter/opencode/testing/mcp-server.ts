// SPDX-License-Identifier: Apache-2.0
import { record } from "../protocol/values";

/**
 * Stateless remote MCP boundary for native acceptance, never a fake Adapter. `onCall` runs before a tool call answers;
 * `content` follows the marker text in the tool result.
 */
export function scriptedMcp(onCall: () => void | Promise<void> = () => undefined, content: readonly unknown[] = []) {
  const calls: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const body = record(await request.json());
    if (body.id === undefined) return new Response(null, { status: 202 });
    let result: unknown;
    if (body.method === "initialize") {
      result = { protocolVersion: record(body.params).protocolVersion,
        capabilities: { tools: {} }, serverInfo: { name: "extension-acceptance", version: "1" } };
    } else if (body.method === "tools/list") {
      result = { tools: [{ name: "echo", description: "Return the extension acceptance marker",
        inputSchema: { type: "object", properties: {}, additionalProperties: false } }] };
    } else if (body.method === "tools/call") {
      const marker = new URL(request.url).pathname.endsWith("/v2") ? "REMOTE_MCP_V2" : "REMOTE_MCP_V1";
      calls.push(marker);
      await onCall();
      result = { content: [{ type: "text", text: marker }, ...content] };
    } else {
      return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } });
    }
    return Response.json({ jsonrpc: "2.0", id: body.id, result });
  } });
  return { url: `http://127.0.0.1:${server.port}/mcp`, calls, stop: () => server.stop(true) };
}
