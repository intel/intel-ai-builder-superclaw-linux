/**
 * mcp_status — authoritative MCP server status, read in-process from opencode.
 *
 * The cached MCP resources list omits connected servers that only provide tools.
 *
 * This registers a `get_mcp_status` tool that reads opencode's own MCP status via
 * the injected plugin `client`. That is the same source the engine itself uses, so
 * it reports tools-only servers correctly.
 *
 * Why a plugin and not a `tools/*.ts` file: a directory tool only receives the
 * tool context (`sessionID`, `directory`, `abort`, ...) and has no way to reach the
 * engine, so it would otherwise need an HTTP round trip and extra credentials
 * for a read-only status question. Plugins get `client`
 * injected (`PluginInput.client`), so `client.mcp.status()` costs no credentials,
 * no port, and no network hop out of the process.
 *
 * Tool naming: opencode registers plugin tools under the object key VERBATIM —
 * `fromPlugin(id, def)` over `Object.entries(p.tool ?? {})`, with no plugin-file
 * namespace (unlike directory tools, which are prefixed with their filename). So
 * this key must stay globally unique against builtins and other plugins, and the
 * `"get_mcp_status": "allow"` permission entries in opencode.jsonc /
 * opencode.minimal.jsonc match it as-is.
 */
import { tool, type Plugin } from "@opencode-ai/plugin";

/** One server as reported to the model. */
type McpServerStatus = {
  name: string;
  status: string;
  error?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Shape the engine's status record for the model.
 *
 * Deliberately tolerant PER SERVER: an entry we cannot read becomes
 * `status: "unknown"` instead of failing the whole call. Throwing on the batch
 * would leave the model with nothing and send it straight back to guessing from
 * resources — the exact bug this tool exists to fix.
 *
 * opencode's status union is `connected | disabled | failed | needs_auth |
 * needs_client_registration`; the value is passed through as a string rather than
 * matched against that list, so a new engine status shows up verbatim instead of
 * being reported as "unknown".
 */
function toServerList(raw: unknown): McpServerStatus[] {
  if (!isRecord(raw)) return [];

  return Object.entries(raw).map(([name, value]) => {
    if (!isRecord(value) || typeof value.status !== "string") {
      return { name, status: "unknown" };
    }
    return {
      name,
      status: value.status,
      ...(typeof value.error === "string" ? { error: value.error } : {}),
    };
  });
}

const SuperclawMcpStatus: Plugin = async ({ client }) => {
  await client.app.log({
    body: {
      service: "mcp-status",
      level: "info",
      message: "Plugin initialised — registers the get_mcp_status tool",
    },
  });

  return {
    tool: {
      get_mcp_status: tool({
        description:
          "Get the MCP servers currently CONNECTED and available to YOU (the current agent) from OpenCode. Use this for questions about which MCP servers are connected. Do not use MCP resources, resource templates, or available tools to infer connection status.",
        args: {},
        async execute() {
          const result = await client.mcp.status();
          if (result.error) {
            throw new Error(
              `Unable to retrieve MCP server status: ${JSON.stringify(result.error)}`,
            );
          }
          // Filter and only return mcp with status:connected, disabled | failed | needs_auth | needs_client_registration is stripped away.
          const servers = toServerList(result.data).filter((server) => server.status === "connected");
          return JSON.stringify({ servers }, null, 2);
        },
      }),
    },
  };
};

export default SuperclawMcpStatus;
