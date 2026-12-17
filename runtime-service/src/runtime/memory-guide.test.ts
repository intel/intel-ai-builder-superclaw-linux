// SPDX-License-Identifier: Apache-2.0
// The examples of the short-term memory section of the user guide, run as written with the real `curl` against the real
// Runtime HTTP handler (fake agent, no container): what the guide says each command prints is what it prints, and the
// four-step script for deleting a user's data does what it says. A guide that drifts from the Runtime fails here.
import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { RuntimeMemoryNotePageSchema, RuntimeMemorySettingsSchema } from "@superclaw/contracts";
import { runtimeHttp } from "./http";
import { AdapterError } from "../adapter/errors";
import { BOOT, endMemoryRuntimes, memoryRuntime, WS, type MemoryRuntimeOptions } from "./testing/memory-fixture";

const sourceTest = test.skipIf(!existsSync(new URL("../../../tools/opensource/source-checkout", import.meta.url)));

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  endMemoryRuntimes();
});

const GUIDE = fileURLToPath(new URL("../../../deploy/userguide/superclaw_user_guide.md", import.meta.url));
const TOKEN = "guide-test-token";
const writer = () => ({ threadId: randomUUID(), turnId: randomUUID() });

function memorySection(path: string): string {
  const guide = readFileSync(path, "utf8");
  const start = guide.indexOf("### 6.11 Short-term memory");
  const end = guide.indexOf("\n## ", start);
  if (start < 0 || end < 0) throw new Error(`The memory section is not in ${path}`);
  return guide.slice(start, end);
}

/** The fenced blocks of the short-term memory section, by language. */
function guideBlocks(language: string): string[] {
  const section = memorySection(GUIDE);
  return [...section.matchAll(new RegExp("```" + language + "\\n([\\s\\S]*?)```", "g"))].map((match) => match[1]!);
}

function serve(options: MemoryRuntimeOptions = {}, respond?: (request: Request) => Response | undefined | Promise<Response | undefined>) {
  const rt = memoryRuntime(options);
  const handler = runtimeHttp({ store: rt.store, execution: rt.execution, token: TOKEN, userid: "user", bootId: BOOT,
    adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) });
  const server = Bun.serve({ port: 0, fetch: async (request) => (await respond?.(request)) ?? handler(request) });
  servers.push(server);
  const base = `http://127.0.0.1:${server.port}`;
  /** Runs a block of the guide as it is written, with the variables it names. */
  const run = async (script: string, variables: Record<string, string> = {}) => {
    const child = Bun.spawn(["bash", "-c", script], { env: { PATH: process.env.PATH ?? "", BASE: base, TOKEN, ...variables }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, code };
  };
  return { ...rt, base, run };
}

sourceTest("the curl examples print what the guide says: the list, 204 for a delete and for a clear, the setting, and 404 for a note that is gone", async () => {
  const rt = serve();
  rt.store.memory.add(WS, writer(), "The user is vegetarian.");
  rt.store.memory.add(WS, writer(), "The user lives in Chengdu.");
  const [examples] = guideBlocks("sh");
  expect(examples).toBeDefined();

  const first = await rt.run(examples!, { NOTE_ID: "1" });
  expect(first.stderr).toBe("");
  expect(first.code).toBe(0);
  const lines = first.stdout.trim().split("\n");
  expect(lines).toHaveLength(5);
  const page = RuntimeMemoryNotePageSchema.parse(JSON.parse(lines[0]!));
  expect(page.items.map((note) => note.id)).toEqual(["2", "1"]); // newest first
  expect(page.next_cursor).toBeNull();
  expect(lines.slice(1, 3)).toEqual(["204", "204"]);
  expect(lines.slice(3).map((line) => RuntimeMemorySettingsSchema.parse(JSON.parse(line)))).toEqual([{ enabled: false }, { enabled: true }]);
  expect(rt.store.memory.list(WS)).toEqual([]);
  expect(rt.store.memory.isEnabled(WS)).toBe(true);

  // The delete line again, now that the note is gone, prints 404 as the comment says.
  const deleteOne = examples!.split("\n").find((line) => line.includes("-X DELETE") && line.includes("$NOTE_ID"))!;
  expect((await rt.run(deleteOne, { NOTE_ID: "1" })).stdout.trim()).toBe("404");
});

sourceTest("the example answer of the list is a list the Runtime could give", () => {
  const [example] = guideBlocks("json");
  const page = RuntimeMemoryNotePageSchema.parse(JSON.parse(example!));
  expect(page.items).toHaveLength(1);
  expect(Object.keys(page.items[0]!).sort()).toEqual(["created_at", "delivered", "expires_at", "id", "text", "thread_id", "turn_id", "updated_at"]);
});

sourceTest("the four-step script switches the memory off, clears the notes and deletes every conversation, over more than one page", async () => {
  const rt = serve();
  rt.store.memory.add(WS, writer(), "The user is vegetarian.");
  for (let index = 0; index < 105; index++) rt.store.createThread(`Conversation ${index}`);
  rt.store.createThread(null);
  expect(rt.store.listThreads(200).items).toHaveLength(106);
  const [script] = guideBlocks("bash");
  expect(script).toBeDefined();

  const result = await rt.run(script!);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  const lines = result.stdout.trim().split("\n");
  expect(lines).toEqual(['{"enabled":false}', "204"]);
  expect(rt.store.memory.isEnabled(WS)).toBe(false);
  expect(rt.store.memory.list(WS)).toEqual([]);
  expect(rt.store.listThreads(200).items).toEqual([]);
}, 60_000);

sourceTest("the four-step script fails and names the conversation when its deletion cannot be confirmed", async () => {
  const rt = serve({ adapter: { deleteThread: async () => { throw new AdapterError("protocol_error"); } } });
  rt.store.memory.add(WS, writer(), "The user is vegetarian.");
  // A conversation the agent has a session for: its deletion cannot be confirmed, so it reads as gone at once while its DELETE answers 503.
  const turn = rt.execution.submit("hi", undefined, "auto", randomUUID());
  await rt.execution.waitForIdle();
  rt.store.createThread("Has no session");
  const [script] = guideBlocks("bash");

  const result = await Promise.race([rt.run(script!), Bun.sleep(20_000).then(() => "stuck" as const)]);
  if (result === "stuck") throw new Error("The script did not end");
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain(turn.threadId);
  expect(result.stderr).toContain("503");
  expect(rt.store.deletingThreads().map((thread) => thread.id)).toEqual([turn.threadId]);
  expect(rt.store.memory.list(WS)).toEqual([]);
}, 40_000);

sourceTest("the four-step script fails on invalid credentials without changing memory or deleting conversations", async () => {
  const rt = serve();
  rt.store.memory.add(WS, writer(), "A note that must remain.");
  const thread = rt.store.createThread("Must remain");
  const [script] = guideBlocks("bash");

  const result = await rt.run(script!, { TOKEN: "wrong-token" });
  expect(result.code).not.toBe(0);
  expect(rt.store.memory.isEnabled(WS)).toBe(true);
  expect(rt.store.memory.list(WS)).toHaveLength(1);
  expect(rt.store.listThreads(10).items.map((item) => item.id)).toEqual([thread.id]);
});

sourceTest("the four-step script reports a failed thread DELETE instead of listing and trying it indefinitely", async () => {
  const rt = serve({}, (request) => request.method === "DELETE" && new URL(request.url).pathname.startsWith("/v1/workspaces/default/threads/")
    ? Response.json({ error: "unavailable" }, { status: 500 }) : undefined);
  const thread = rt.store.createThread("Must remain");
  const [script] = guideBlocks("bash");

  const result = await Promise.race([rt.run(script!), Bun.sleep(5_000).then(() => "stuck" as const)]);
  if (result === "stuck") throw new Error("The script did not end");
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain(thread.id);
  expect(result.stderr).toContain("500");
  expect(rt.store.listThreads(10).items.map((item) => item.id)).toEqual([thread.id]);
}, 10_000);

sourceTest("the four-step script accepts 404 when a listed conversation has already been deleted", async () => {
  const rt = serve({}, async (request) => {
    const path = new URL(request.url).pathname;
    const prefix = "/v1/workspaces/default/threads/";
    if (request.method !== "DELETE" || !path.startsWith(prefix)) return undefined;
    // Simulate deletion winning the race between listing the thread and sending its DELETE.
    await rt.execution.deleteThread(path.slice(prefix.length));
    return new Response(null, { status: 404 });
  });
  rt.store.createThread("Already gone when deleted");
  const [script] = guideBlocks("bash");

  const result = await rt.run(script!);
  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  expect(rt.store.listThreads(10).items).toEqual([]);
  expect(rt.store.deletingThreads()).toEqual([]);
});

const failures = [
  { name: "switching memory off", method: "PATCH", path: "/memory/settings", status: 500, body: { error: "unavailable" }, notes: 1 },
  { name: "clearing memory", method: "DELETE", path: "/memory", status: 500, body: { error: "unavailable" }, notes: 1 },
  { name: "listing conversations", method: "GET", path: "/threads", status: 503, body: { error: "unavailable" }, notes: 0 },
  { name: "parsing the conversation list", method: "GET", path: "/threads", status: 200, body: { error: "malformed" }, notes: 0 },
];
for (const failure of failures) {
  sourceTest(`the four-step script stops before deleting conversations when ${failure.name} fails`, async () => {
    const rt = serve({}, (request) => request.method === failure.method && new URL(request.url).pathname === `/v1/workspaces/default${failure.path}`
      ? Response.json(failure.body, { status: failure.status }) : undefined);
    rt.store.memory.add(WS, writer(), "A note.");
    const thread = rt.store.createThread("Must remain");
    const [script] = guideBlocks("bash");

    const result = await rt.run(script!);
    expect(result.code).not.toBe(0);
    expect(rt.store.memory.list(WS)).toHaveLength(failure.notes);
    expect(rt.store.listThreads(10).items.map((item) => item.id)).toEqual([thread.id]);
    expect(rt.store.deletingThreads()).toEqual([]);
  });
}
