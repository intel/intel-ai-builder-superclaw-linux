// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import type { Hooks } from "@opencode-ai/plugin";
import { loadPlugin, toolContext } from "../../harness";

type StatusResult = { data?: unknown; error?: unknown };

async function createTool(result: StatusResult) {
  const calls: unknown[][] = [];
  const logs: Record<string, unknown>[] = [];
  const hooks: Hooks = await loadPlugin("20_superclaw_mcp_status.ts", {
    client: {
      app: {
        log: async (input: { body?: Record<string, unknown> }) => {
          if (input.body) logs.push(input.body);
        },
      },
      mcp: {
        status: async (...args: unknown[]) => {
          calls.push(args);
          return result;
        },
      },
    } as never,
  });
  const definition = hooks.tool?.get_mcp_status;
  if (!definition) throw new Error("plugin did not register get_mcp_status");
  const execute = async () => {
    const raw = await definition.execute({}, toolContext());
    return JSON.parse(String(raw)) as { servers: { name: string; status: string; error?: string }[] };
  };
  return { execute, calls, logs };
}

describe("container get_mcp_status", () => {
  test("registers the tool and logs initialization", async () => {
    const { logs } = await createTool({ data: {} });
    expect(logs.some((entry) => entry.service === "mcp-status")).toBe(true);
  });

  test("reports only connected servers", async () => {
    const { execute } = await createTool({
      data: {
        alpha: { status: "connected" },
        beta: { status: "failed" },
        gamma: { status: "needs_auth" },
      },
    });
    expect(await execute()).toEqual({ servers: [{ name: "alpha", status: "connected" }] });
  });

  test("returns an empty list when there are no servers", async () => {
    const { execute } = await createTool({ data: {} });
    expect(await execute()).toEqual({ servers: [] });
  });

  test("ignores malformed entries without hiding connected servers", async () => {
    const { execute } = await createTool({
      data: { broken: 42, good: { status: "connected" } },
    });
    expect((await execute()).servers.map((server) => server.name)).toEqual(["good"]);
  });

  test("fails loudly when the engine reports an error", async () => {
    const { execute } = await createTool({ error: { message: "engine down" } });
    await expect(execute()).rejects.toThrow("Unable to retrieve MCP server status");
  });

  test("calls the in-process status API without extra arguments", async () => {
    const { execute, calls } = await createTool({ data: {} });
    await execute();
    expect(calls).toEqual([[]]);
  });

  // Container-specific: the single-agent image drops the sandbox's per-agent
  // MCP grant scoping and the MCP execution guard. These lock in that only the
  // get_mcp_status tool is registered — no tool.execute.before / chat.params.
  test("registers no MCP execution guard or per-agent scoping hooks", async () => {
    const hooks = await loadPlugin("20_superclaw_mcp_status.ts", {
      client: {
        app: { log: async () => {} },
        mcp: { status: async () => ({ data: {} }) },
      } as never,
    });
    expect(hooks["tool.execute.before"]).toBeUndefined();
    expect(hooks["chat.params"]).toBeUndefined();
  });

  test("reports every connected server regardless of the asking agent", async () => {
    const hooks = await loadPlugin("20_superclaw_mcp_status.ts", {
      client: {
        app: { log: async () => {} },
        mcp: {
          status: async () => ({
            data: { arxiv: { status: "connected" }, stripe: { status: "connected" } },
          }),
        },
      } as never,
    });
    const definition = hooks.tool?.get_mcp_status;
    if (!definition) throw new Error("plugin did not register get_mcp_status");
    const raw = await definition.execute({}, toolContext({ agent: "some-custom-agent" }));
    const parsed = JSON.parse(String(raw)) as { servers: { name: string }[] };
    expect(parsed.servers.map((server) => server.name).sort()).toEqual(["arxiv", "stripe"]);
  });
});
