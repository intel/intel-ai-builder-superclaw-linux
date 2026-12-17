// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPlugin } from "../../harness";

const ENV_NAME = "SC_REPEAT_MAX";
const savedMaximum = process.env[ENV_NAME];

afterEach(() => {
  if (savedMaximum === undefined) delete process.env[ENV_NAME];
  else process.env[ENV_NAME] = savedMaximum;
});

async function createHooks() {
  process.env[ENV_NAME] = "2";
  return loadPlugin("93_superclaw_repeat_command_guard.ts", {
    client: { app: { log: async () => {} } } as never,
  });
}

function call(sessionID: string, callID: string, command: string) {
  return [
    { tool: "bash", sessionID, callID },
    { args: { command } },
  ] as const;
}

describe("container repeat command guard", () => {
  test("appending a log does not reset the repeated command limit", async () => {
    process.env[ENV_NAME] = "2";
    const directory = await mkdtemp(join(tmpdir(), "repeat-check-"));
    try {
      const hooks = await loadPlugin("93_superclaw_repeat_command_guard.ts", {
        directory, client: { app: { log: async () => {} } } as never,
      });
      let sequence = 0;
      const run = async (command: string) => {
        const input = { tool: "bash", sessionID: "script-repair", callID: String(++sequence) };
        const args = { command };
        await hooks["tool.execute.before"]?.(input as never, { args } as never);
        const process = Bun.spawn(["bash", "-c", command], { cwd: directory, stdout: "ignore", stderr: "ignore" });
        const exit = await process.exited;
        await hooks["tool.execute.after"]?.({ ...input, args } as never,
          { title: "bash", output: "", metadata: { exit } } as never);
        return exit;
      };
      const command = "printf retry >> attempts.log";
      expect(await run(command)).toBe(0);
      expect(await run(command)).toBe(0);
      await expect(run(command)).rejects.toThrow(/already run/i);
      expect(await readFile(`${directory}/attempts.log`, "utf8")).toBe("retryretry");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  test("blocks the third identical bash command", async () => {
    const hooks = await createHooks();
    const [input, output] = call("ses_repeat", "call-1", "python analyze.py");
    await hooks["tool.execute.before"]?.(input as never, output as never);
    await hooks["tool.execute.before"]?.(input as never, output as never);
    await expect(
      hooks["tool.execute.before"]?.(input as never, output as never),
    ).rejects.toThrow(/already run/i);
  });

  test("normalizes whitespace when comparing commands", async () => {
    const hooks = await createHooks();
    for (const [index, command] of ["ls  -la", "ls -la", "  ls -la  "].entries()) {
      const [input, output] = call("ses_space", `call-${index}`, command);
      if (index < 2) await hooks["tool.execute.before"]?.(input as never, output as never);
      else {
        await expect(
          hooks["tool.execute.before"]?.(input as never, output as never),
        ).rejects.toThrow();
      }
    }
  });

  test("keeps counts separate by session and ignores unrelated tools", async () => {
    const hooks = await createHooks();
    for (const sessionID of ["ses_a", "ses_b"]) {
      for (let index = 0; index < 2; index++) {
        const [input, output] = call(sessionID, `call-${index}`, "python same.py");
        await hooks["tool.execute.before"]?.(input as never, output as never);
      }
    }
    const result = hooks["tool.execute.before"]?.(
      { tool: "read", sessionID: "ses_a", callID: "read-call" } as never,
      { args: { command: "python same.py" } } as never,
    );
    await expect(result).resolves.toBeUndefined();
  });

  test("allows the same command again on a new user turn", async () => {
    const hooks = await createHooks();
    const transform = hooks["chat.message"];
    for (const messageID of ["user-1", "user-2"]) {
      await transform?.(
        {} as never,
        {
          message: { id: messageID, role: "user", sessionID: "ses_turn" }, parts: [],
        } as never,
      );
      const [input, output] = call("ses_turn", messageID, "pytest -q");
      await expect(
        hooks["tool.execute.before"]?.(input as never, output as never),
      ).resolves.toBeUndefined();
    }
  });

  test("allows a repeated test command after an intervening edit", async () => {
    const hooks = await createHooks();
    for (const id of ["first", "second", "third"]) {
      const [input, output] = call("ses_progress", id, "pytest -q");
      await expect(hooks["tool.execute.before"]?.(input as never, output as never)).resolves.toBeUndefined();
      if (id === "third") continue;
      await hooks["tool.execute.before"]?.({ tool: "edit", sessionID: "ses_progress", callID: `edit-${id}` } as never,
        { args: { filePath: "a.py", oldString: id, newString: id + "-fixed" } } as never);
      await hooks["tool.execute.after"]?.({ tool: "edit", sessionID: "ses_progress", callID: `edit-${id}`, args: {} } as never,
        { title: "", output: "", metadata: {} } as never);
    }
  });

  test("reading between identical commands does not reset the streak", async () => {
    const hooks = await createHooks();
    for (const id of ["first", "second", "third"]) {
      await hooks["tool.execute.before"]?.({ tool: "read", sessionID: "ses_loop", callID: `read-${id}` } as never, {} as never);
      const [input, output] = call("ses_loop", id, "pytest -q");
      if (id !== "third") await hooks["tool.execute.before"]?.(input as never, output as never);
      else await expect(hooks["tool.execute.before"]?.(input as never, output as never)).rejects.toThrow(/already run/i);
    }
  });
  test("a pending write does not clear a command streak", async () => {
    const hooks = await createHooks();
    for (const id of ["a", "b"]) {
      const [input, output] = call("ses_pending", id, "pytest -q");
      await hooks["tool.execute.before"]?.(input as never, output as never);
    }
    await hooks["tool.execute.before"]?.({ tool: "write", sessionID: "ses_pending", callID: "pending" } as never, { args: {} } as never);
    const [input, output] = call("ses_pending", "c", "pytest -q");
    await expect(hooks["tool.execute.before"]?.(input as never, output as never)).rejects.toThrow(/already run/i);
  });
  test("alternating unchanged commands cannot bypass the repeat limit", async () => {
    const hooks = await createHooks();
    for (const [index, command] of ["ls", "pwd", "ls", "pwd"].entries()) {
      const [input, output] = call("ses_alternating", `call-${index}`, command);
      await hooks["tool.execute.before"]?.(input as never, output as never);
    }
    const [input, output] = call("ses_alternating", "call-5", "ls");
    await expect(hooks["tool.execute.before"]?.(input as never, output as never)).rejects.toThrow(/already run/i);
  });
  test("identical edits retain their full input and only successful writes reset the streak", async () => {
    const hooks = await createHooks();
    for (const id of ["a", "b"]) {
      await hooks["tool.execute.before"]?.({ tool: "edit", sessionID: "ses_edit", callID: id } as never,
        { args: { filePath: "file", oldString: "x".repeat(201) + "A", newString: "fixed" } } as never);
    }
    await expect(hooks["tool.execute.before"]?.({ tool: "edit", sessionID: "ses_edit", callID: "c" } as never,
      { args: { filePath: "file", oldString: "x".repeat(201) + "B", newString: "fixed" } } as never)).resolves.toBeUndefined();
    await hooks["tool.execute.after"]?.({ tool: "write", sessionID: "ses_edit", callID: "write", args: {} } as never,
      { title: "", output: "", metadata: {} } as never);
    await expect(hooks["tool.execute.before"]?.({ tool: "edit", sessionID: "ses_edit", callID: "d" } as never,
      { args: { filePath: "file", oldString: "x".repeat(201) + "A", newString: "fixed" } } as never)).resolves.toBeUndefined();
  });
  test("idle and error events do not reset a turn's attempt count", async () => {
    const hooks = await createHooks();
    for (const id of ["a", "b"]) {
      const [input, output] = call("ses_interrupted", id, "pytest -q");
      await hooks["tool.execute.before"]?.(input as never, output as never);
      await hooks.event?.({ event: { type: id === "a" ? "session.idle" : "session.error", properties: { sessionID: "ses_interrupted" } } } as never);
    }
    const [input, output] = call("ses_interrupted", "c", "pytest -q");
    await expect(hooks["tool.execute.before"]?.(input as never, output as never)).rejects.toThrow(/already run/i);
  });
  test("a failed edit does not reset a prior check command", async () => {
    const hooks = await createHooks();
    for (const id of ["a", "b"]) {
      const [input, output] = call("ses_failed_edit", id, "pytest -q");
      await hooks["tool.execute.before"]?.(input as never, output as never);
    }
    await hooks["tool.execute.before"]?.({ tool: "edit", sessionID: "ses_failed_edit", callID: "edit" } as never,
      { args: { filePath: "a.py", oldString: "missing", newString: "fixed" } } as never);
    const [input, output] = call("ses_failed_edit", "c", "pytest -q");
    await expect(hooks["tool.execute.before"]?.(input as never, output as never)).rejects.toThrow(/already run/i);
  });
});
