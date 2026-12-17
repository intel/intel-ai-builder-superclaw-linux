// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, test } from "bun:test";
import { loadPlugin } from "../../harness";

const ENV = ["SC_ADAPTER_CALLBACK_URL", "SC_ADAPTER_CALLBACK_TOKEN", "SC_MEMORY_ROOT_PROMPT_HEAD"] as const;
const saved = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const name of ENV) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
});

const HEAD = "You are SuperClaw, a test assistant.";
const SNAPSHOT = "<short_term_memory>\nNotes.\n[12] 2026-11-03 09:00, another conversation: The user is vegetarian.\n</short_term_memory>";
type Answer = { status?: number; body?: string; delayMs?: number };
type Logged = { service: string; level: string; message: string; extra?: Record<string, unknown> };

/** The Adapter's callback channel, reduced to its snapshot route: records what it is asked and answers as told. */
function channel(answer: () => Answer = () => ({ body: JSON.stringify({ snapshot: SNAPSHOT }) })) {
  const requests: { path: string; authorization: string | null; body: unknown }[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    requests.push({ path: new URL(request.url).pathname, authorization: request.headers.get("authorization"), body: await request.json() });
    const { status = 200, body = "{}", delayMs = 0 } = answer();
    if (delayMs) await Bun.sleep(delayMs);
    return new Response(body, { status, headers: { "content-type": "application/json" } });
  } });
  servers.push(server);
  process.env.SC_ADAPTER_CALLBACK_URL = `http://127.0.0.1:${server.port}/`;
  process.env.SC_ADAPTER_CALLBACK_TOKEN = "callback-token";
  process.env.SC_MEMORY_ROOT_PROMPT_HEAD = HEAD;
  return { requests, address: server.port };
}

async function createHooks() {
  const logs: Logged[] = [];
  const hooks = await loadPlugin("90_superclaw_short_term_memory.ts", {
    client: { app: { log: async ({ body }: { body: Logged }) => { logs.push(body); } } } as never,
  });
  const transform = hooks["experimental.chat.system.transform"]!;
  const system = async (sessionID: string | undefined, first = `${HEAD}\nMore instructions.`): Promise<string[]> => {
    const output = { system: [first] };
    await transform({ sessionID, model: {} as never }, output);
    return output.system;
  };
  return { hooks, logs, system };
}

describe("container short-term memory plugin", () => {
  test("appends the snapshot of the session after the main agent's system content, asking the Adapter with the token and the session", async () => {
    const { requests } = channel();
    const { system, logs } = await createHooks();
    expect(await system("ses_root")).toEqual([`${HEAD}\nMore instructions.`, SNAPSHOT]);
    expect(requests).toEqual([{ path: "/memory/snapshot", authorization: "Bearer callback-token", body: { session_id: "ses_root" } }]);
    expect(logs).toEqual([]);
  });

  test("asks again for every model call, so a refreshed or ended turn is followed", async () => {
    let next = SNAPSHOT;
    const { requests } = channel(() => ({ body: JSON.stringify({ snapshot: next }) }));
    const { system } = await createHooks();
    expect((await system("ses_root")).at(-1)).toBe(SNAPSHOT);
    next = "<short_term_memory>\nChanged.\n</short_term_memory>";
    expect((await system("ses_root")).at(-1)).toBe(next);
    expect(requests).toHaveLength(2);
  });

  test("leaves alone the calls whose first system content is not the main agent's prompt, without asking", async () => {
    const { requests } = channel();
    const { system } = await createHooks();
    expect(await system("ses_root", "You are a title generator.")).toEqual(["You are a title generator."]);
    expect(await system("ses_root", `Preamble. ${HEAD}`)).toEqual([`Preamble. ${HEAD}`]);
    expect(await system("ses_root", "")).toEqual([""]);
    expect(await system(undefined)).toEqual([`${HEAD}\nMore instructions.`]);
    expect(requests).toEqual([]);
  });

  test("appends nothing when the Adapter has no snapshot for the session", async () => {
    let body = JSON.stringify({ snapshot: null });
    const { requests } = channel(() => ({ body }));
    const { system, logs } = await createHooks();
    expect(await system("ses_child")).toEqual([`${HEAD}\nMore instructions.`]);
    body = JSON.stringify({ snapshot: "" });
    expect(await system("ses_child")).toEqual([`${HEAD}\nMore instructions.`]);
    expect(requests).toHaveLength(2);
    expect(logs).toEqual([]);
  });

  test("does nothing, and does not hook the model calls, when the Adapter gave it no address, token or prompt line", async () => {
    for (const missing of ENV) {
      channel();
      delete process.env[missing];
      const hooks = await loadPlugin("90_superclaw_short_term_memory.ts", { client: { app: { log: async () => {} } } as never });
      expect(hooks["experimental.chat.system.transform"], missing).toBeUndefined();
      process.env[missing] = "x";
    }
  });

  const failures: [string, Answer, { error_type: string; status_code?: number }][] = [
    ["a status other than 200", { status: 503, body: JSON.stringify({ error: "restarting" }) }, { error_type: "UnexpectedStatus", status_code: 503 }],
    ["a route the Adapter does not serve", { status: 404, body: "{}" }, { error_type: "UnexpectedStatus", status_code: 404 }],
    ["a body that is not JSON", { body: "{" }, { error_type: "SyntaxError" }],
    ["a body without a snapshot", { body: JSON.stringify({ text: SNAPSHOT }) }, { error_type: "InvalidResponse" }],
    ["a snapshot that is not text", { body: JSON.stringify({ snapshot: 12 }) }, { error_type: "InvalidResponse" }],
    ["a body that is not an object", { body: "null" }, { error_type: "InvalidResponse" }],
  ];
  for (const [name, answer, extra] of failures) {
    test(`${name} costs this model call its notes only: one warning in OpenCode's log with no text, and no retry`, async () => {
      const { requests } = channel(() => answer);
      const { system, logs } = await createHooks();
      expect(await system("ses_root")).toEqual([`${HEAD}\nMore instructions.`]);
      expect(requests).toHaveLength(1);
      expect(logs).toEqual([{ service: "superclaw-short-term-memory", level: "warn", message: "memory.snapshot_fetch_failed", extra }]);
    });
  }

  test("an unreachable Adapter is a warning too, said once however many calls fail, and every call tries again", async () => {
    channel();
    const { system, logs } = await createHooks();
    for (const server of servers.splice(0)) server.stop(true);
    for (let call = 0; call < 3; call++) expect(await system("ses_root")).toEqual([`${HEAD}\nMore instructions.`]);
    expect(logs).toHaveLength(1);
    expect(logs[0]!.message).toBe("memory.snapshot_fetch_failed");
    expect(typeof logs[0]!.extra!.error_type).toBe("string");
    expect(JSON.stringify(logs)).not.toContain("127.0.0.1");
    expect(JSON.stringify(logs)).not.toContain("callback-token");
  });

  test("failures in a row are logged when they begin and when they end with how many there were, and a new run of failures is logged again", async () => {
    let answer: Answer = { status: 503, body: "{}" };
    const { requests } = channel(() => answer);
    const { system, logs } = await createHooks();
    const call = () => system("ses_root");
    // Different failures in a row are one run: the first is the one said.
    await call();
    answer = { body: "{" };
    await call();
    answer = { status: 500 };
    await call();
    expect(requests).toHaveLength(3);
    expect(logs).toEqual([{ service: "superclaw-short-term-memory", level: "warn", message: "memory.snapshot_fetch_failed", extra: { error_type: "UnexpectedStatus", status_code: 503 } }]);

    // A call that is not the main agent's asks nothing and changes nothing.
    await system("ses_root", "You are a title generator.");
    expect(logs).toHaveLength(1);

    answer = { body: JSON.stringify({ snapshot: SNAPSHOT }) };
    expect(await call()).toEqual([`${HEAD}\nMore instructions.`, SNAPSHOT]);
    expect(logs.at(-1)).toEqual({ service: "superclaw-short-term-memory", level: "info", message: "memory.snapshot_fetch_recovered", extra: { failures: 3 } });
    // Calls that work say nothing more, whether or not there is a snapshot.
    await call();
    answer = { body: JSON.stringify({ snapshot: null }) };
    await call();
    expect(logs).toHaveLength(2);

    answer = { status: 503, body: "{}" };
    await call();
    expect(logs).toHaveLength(3);
    expect(logs[2]).toMatchObject({ level: "warn", message: "memory.snapshot_fetch_failed" });
    answer = { body: JSON.stringify({ snapshot: null }) };
    await call();
    expect(logs.at(-1)).toEqual({ service: "superclaw-short-term-memory", level: "info", message: "memory.snapshot_fetch_recovered", extra: { failures: 1 } });
    expect(logs).toHaveLength(4);
  });

  test("an answer with no snapshot is a success: it ends a run of failures", async () => {
    let answer: Answer = { status: 503, body: "{}" };
    channel(() => answer);
    const { system, logs } = await createHooks();
    await system("ses_root");
    answer = { body: JSON.stringify({ snapshot: null }) };
    expect(await system("ses_root")).toEqual([`${HEAD}\nMore instructions.`]);
    expect(logs.map((entry) => entry.message)).toEqual(["memory.snapshot_fetch_failed", "memory.snapshot_fetch_recovered"]);
  });

  test("an Adapter that does not answer holds a step up for 2 seconds at most", async () => {
    const { requests } = channel(() => ({ body: JSON.stringify({ snapshot: SNAPSHOT }), delayMs: 4000 }));
    const { system, logs } = await createHooks();
    const started = performance.now();
    expect(await system("ses_root")).toEqual([`${HEAD}\nMore instructions.`]);
    const waited = performance.now() - started;
    expect(waited).toBeGreaterThanOrEqual(1900);
    expect(waited).toBeLessThan(3500);
    expect(requests).toHaveLength(1);
    expect(logs).toEqual([{ service: "superclaw-short-term-memory", level: "warn", message: "memory.snapshot_fetch_failed", extra: { error_type: "TimeoutError" } }]);
  });

  test("a log that fails does not fail the model call, nor make the next failure be said again", async () => {
    channel(() => ({ status: 500 }));
    const attempts: string[] = [];
    const hooks = await loadPlugin("90_superclaw_short_term_memory.ts", {
      client: { app: { log: async ({ body }: { body: Logged }) => { attempts.push(body.message); throw new Error("log is down"); } } } as never,
    });
    const transform = hooks["experimental.chat.system.transform"]!;
    for (let call = 0; call < 3; call++) {
      const output = { system: [`${HEAD}\nMore instructions.`] };
      await transform({ sessionID: "ses_root", model: {} as never }, output);
      expect(output.system).toEqual([`${HEAD}\nMore instructions.`]);
    }
    expect(attempts).toEqual(["memory.snapshot_fetch_failed"]);
  });
});
