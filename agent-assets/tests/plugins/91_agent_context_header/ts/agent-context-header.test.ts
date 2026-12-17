// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { loadPlugin } from "../../harness";

async function createHooks() {
  return loadPlugin("91_agent_context_header.ts", {
    client: {
      app: {
        log: async () => {},
      },
    } as never,
  });
}

describe("container agent context header", () => {
  test("adds only the instance LRM agent, message and turn headers without registry lookups", async () => {
    const hooks = await createHooks();
    const output = { headers: { Existing: "keep" } };
    await hooks["chat.headers"]?.(
      {
        agent: "Build Agent!",
        sessionID: "ses_123",
        message: { id: "msg_456" },
      } as never,
      output as never,
    );
    expect(output.headers).toEqual({
      Existing: "keep",
      "Superclaw-Agent": "build-agent",
      "X-Opencode-Message-Id": "msg_456",
      "X-Opencode-Turn-Id": "msg_456",
    });
  });

  test("preserves compaction identification and composes with the session header", async () => {
    const hooks = await createHooks();
    const session = await loadPlugin("91_session_context_header.ts", {
      client: { app: { log: async () => {} } } as never,
    });
    const output = { headers: {} as Record<string, string> };
    const input = { agent: "compaction", sessionID: "ses_child", message: { id: "msg_compaction" } };
    await session["chat.headers"]?.(input as never, output as never);
    await hooks["chat.headers"]?.(input as never, output as never);
    expect(output.headers).toEqual({
      "Superclaw-Agent": "compaction",
      "Superclaw-Session": "ses_child",
      "X-Opencode-Message-Id": "msg_compaction",
      "X-Opencode-Turn-Id": "msg_compaction",
    });
  });

  test("a delegated session's calls carry the root session's turn", async () => {
    const hooks = await createHooks();
    const created = (id: string, parentID: string) =>
      hooks.event?.({ event: { type: "session.created", properties: { info: { id, parentID } } } } as never);
    const headers = async (sessionID: string, messageID: string) => {
      const output = { headers: {} as Record<string, string> };
      await hooks["chat.headers"]?.({ agent: "build", sessionID, message: { id: messageID } } as never, output as never);
      return output.headers["X-Opencode-Turn-Id"];
    };
    await hooks["chat.message"]?.({} as never, { message: { id: "msg_turn1", sessionID: "ses_root" } } as never);
    await created("ses_child", "ses_root");
    await created("ses_grandchild", "ses_child");
    // The child's own prompt does not replace the root's turn.
    await hooks["chat.message"]?.({} as never, { message: { id: "msg_child", sessionID: "ses_child" } } as never);
    expect(await headers("ses_root", "msg_turn1")).toBe("msg_turn1");
    expect(await headers("ses_child", "msg_child")).toBe("msg_turn1");
    expect(await headers("ses_grandchild", "msg_grandchild")).toBe("msg_turn1");

    // The next root turn moves its delegated sessions along with it.
    await hooks["chat.message"]?.({} as never, { message: { id: "msg_turn2", sessionID: "ses_root" } } as never);
    expect(await headers("ses_child", "msg_child2")).toBe("msg_turn2");
  });

  test("a delegated session whose root turn is unknown sends no turn header", async () => {
    const hooks = await createHooks();
    await hooks.event?.({
      event: { type: "session.created", properties: { info: { id: "ses_child", parentID: "ses_root" } } },
    } as never);
    const output = { headers: {} as Record<string, string> };
    await hooks["chat.headers"]?.({ agent: "build", sessionID: "ses_child", message: { id: "msg_child" } } as never,
      output as never);
    expect(output.headers).toEqual({ "Superclaw-Agent": "build", "X-Opencode-Message-Id": "msg_child" });
  });

  test("preserves an existing header when optional context is missing", async () => {
    const hooks = await createHooks();
    const output = { headers: { Existing: "keep" } };
    await hooks["chat.headers"]?.({} as never, output as never);
    expect(output.headers).toEqual({
      Existing: "keep",
    });
  });
});
