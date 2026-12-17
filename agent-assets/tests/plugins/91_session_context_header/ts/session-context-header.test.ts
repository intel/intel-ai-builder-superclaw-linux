// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { loadPlugin } from "../../harness";

async function createHooks() {
  return loadPlugin("91_session_context_header.ts", {
    client: { app: { log: async () => {} } } as never,
  });
}

describe("container session context header", () => {
  test("sets Superclaw-Session from the session id", async () => {
    const hooks = await createHooks();
    const output = { headers: {} as Record<string, string> };
    await hooks["chat.headers"]?.({ sessionID: "ses_abc123" } as never, output as never);
    expect(output.headers["Superclaw-Session"]).toBe("ses_abc123");
  });

  test("sanitizes unsafe characters and limits the header length", async () => {
    const hooks = await createHooks();
    const output = { headers: {} as Record<string, string> };
    await hooks["chat.headers"]?.(
      { sessionID: `ses/${"x".repeat(80)}!!` } as never,
      output as never,
    );
    expect(output.headers["Superclaw-Session"]).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(output.headers["Superclaw-Session"].length).toBeLessThanOrEqual(64);
  });

  test("leaves existing headers alone when session id is missing", async () => {
    const hooks = await createHooks();
    const output = { headers: { Existing: "keep" } };
    await hooks["chat.headers"]?.({} as never, output as never);
    expect(output.headers).toEqual({ Existing: "keep" });
  });
});
