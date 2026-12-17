// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Wildcard } from "../../../../opencode/packages/core/src/util/wildcard";
import { PLUGINS_DIR, loadPlugin } from "../../harness";

async function createHooks() {
  return loadPlugin("01_projects_delete_guard.ts", {
    client: { app: { log: async () => {} } } as never,
  });
}

function bashInput(command: string) {
  return [
    { tool: "bash", sessionID: "ses_test", callID: "call_test" },
    { args: { command } },
  ] as const;
}

describe("container projects delete guard", () => {
  test.each([
    "sudo rm /config/settings.json",
    "rm -rf /data/cache",
    "cd /data/cache && rm -rf build",
  ])("blocks destructive command: %s", async (command) => {
    const hooks = await createHooks();
    const [input, output] = bashInput(command);
    await expect(hooks["tool.execute.before"]?.(input as never, output as never))
      .rejects.toThrow(/DENIED by projects-delete-guard/);
  });

  test.each([
    "cat /workspace/README.md",
    "rm -rf /workspace/project",
    "cd /workspace/project && rm -rf build",
    "rm -rf /tmp/cache",
    "rm -rf /database",
    "echo /workspace; rm -rf /tmp/cache",
  ])("leaves a non-protected or non-destructive command alone: %s", async (command) => {
    const hooks = await createHooks();
    const [input, output] = bashInput(command);
    await expect(hooks["tool.execute.before"]?.(input as never, output as never))
      .resolves.toBeUndefined();
  });

  test("ignores non-bash tools", async () => {
    const hooks = await createHooks();
    await expect(
      hooks["tool.execute.before"]?.(
        { tool: "read", sessionID: "ses_test", callID: "call_test" } as never,
        { args: { command: "rm -rf /data" } } as never,
      ),
    ).resolves.toBeUndefined();
  });
});

describe("superclaw-default bash permission rules", () => {
  const config = JSON.parse(
    readFileSync(resolve(PLUGINS_DIR, "../opencode.jsonc"), "utf8"),
  ) as { agent: Record<string, { permission: { bash: Record<string, string> } }> };
  const rules = Object.entries(config.agent["superclaw-default"].permission.bash);

  // Same last-match-wins evaluation as OpenCode's Permission.evaluate.
  const action = (command: string) =>
    rules.findLast(([pattern]) => Wildcard.match(command, pattern))?.[1];

  test.each([
    "rm -rf /workspace/tmp",
    "rm file.txt",
    "rmdir /workspace/empty",
    "unlink /workspace/link",
    "shred -u /workspace/secret",
    "truncate --size 0 /workspace/log",
    "sudo rm -rf /workspace/tmp",
    "env FOO=1 rm /workspace/a",
    "xargs rm",
    "/bin/rm -f /workspace/a",
    "/usr/bin/rm -f /workspace/a",
    "sudo /bin/rm -rf /workspace/tmp",
    "env FOO=1 /usr/bin/rm /workspace/a",
    "/bin/rmdir /workspace/empty",
    "/usr/bin/unlink /workspace/link",
    "/bin/shred -u /workspace/secret",
    "/usr/bin/truncate --size 0 /workspace/log",
  ])("asks before a destructive command: %s", (command) => {
    expect(action(command)).toBe("ask");
  });

  test.each([
    "ls /workspace",
    "cat /workspace/README.md",
    "mkdir -p /workspace/tmp",
    "git status",
    "echo remove",
  ])("allows a non-destructive command: %s", (command) => {
    expect(action(command)).toBe("allow");
  });

  test.each([
    "python3 -c 'import os; os.remove(\"/workspace/a\")'",
    "find /workspace -name '*.tmp' -delete",
  ])("does not claim to guard indirect deletion: %s", (command) => {
    expect(action(command)).toBe("allow");
  });
});
