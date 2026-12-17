// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeProblemSchema, RuntimeThreadPageSchema, RuntimeThreadSchema } from "@superclaw/contracts";
import { AdapterError } from "../adapter/errors";
import { RuntimeExecution } from "./execution";
import { runtimeHttp } from "./http";
import { RuntimeScheduler } from "./scheduler";
import { RuntimeStore } from "./store";
import { completed, fakeAdapter } from "./testing/fake-adapter";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function fixture(overrides: Parameters<typeof fakeAdapter>[0] = {}) {
  const home = mkdtempSync(join(tmpdir(), "runtime-thread-title-"));
  const adapter = fakeAdapter(overrides);
  let store = new RuntimeStore(home);
  let execution = new RuntimeExecution(store, adapter, "boot");
  const wire = () => runtimeHttp({ store, execution, token: "secret", userid: "user", bootId: "boot",
    adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) });
  let api = wire();
  cleanup.push(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const send = (method: string, suffix: string, body?: unknown, authenticated = true) => api(new Request(
    `http://localhost/v1/workspaces/default/threads${suffix}`, {
      method, headers: { ...(authenticated ? { authorization: "Bearer secret" } : {}), "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
  return {
    get store() { return store; },
    get execution() { return execution; },
    send,
    reopen() { store.close(); store = new RuntimeStore(home); execution = new RuntimeExecution(store, adapter, "boot"); api = wire(); },
  };
}

test("renaming ordinary threads persists only the title, preserves pagination and supports repeated writes", async () => {
  const f = fixture({ threadTitle: async () => { throw new Error("Renaming must not call the Agent"); } });
  const threads = [f.store.createThread(), f.store.createThread("Caller title"), f.store.createThread()];
  f.store.setTitleIfUnset(threads[2]!.id, "Generated title");
  for (const thread of threads) f.store.saveHandle(thread.id, `native-${thread.id}`);
  const before = f.store.listThreads(2);
  const tail = f.store.listThreads(2, before.nextCursor!);
  while (Date.now() <= Math.max(...threads.map((thread) => Date.parse(thread.updatedAt)))) await Bun.sleep(1);
  for (const thread of threads) {
    const original = RuntimeThreadSchema.parse(await (await f.send("GET", `/${thread.id}`)).json());
    const title = " Renamed 中文 " + thread.id;
    const response = await f.send("PATCH", `/${thread.id}`, { title });
    expect(response.status).toBe(200);
    const renamed = RuntimeThreadSchema.parse(await response.json());
    expect(renamed).toEqual({ ...original, title });
    expect(RuntimeThreadSchema.parse(await (await f.send("PATCH", `/${thread.id}`, { title })).json())).toEqual(renamed);
    expect(RuntimeThreadSchema.parse(await (await f.send("GET", `/${thread.id}`)).json())).toEqual(renamed);
  }
  const after = f.store.listThreads(2);
  expect(after.nextCursor).toBe(before.nextCursor);
  expect(after.items.map((thread) => thread.id)).toEqual(before.items.map((thread) => thread.id));
  expect(f.store.listThreads(2, before.nextCursor!).items.map((thread) => thread.id)).toEqual(tail.items.map((thread) => thread.id));
  const list = RuntimeThreadPageSchema.parse(await (await f.send("GET", "")).json());
  f.reopen();
  expect(RuntimeThreadPageSchema.parse(await (await f.send("GET", "")).json())).toEqual(list);
  const renamedAgain = await f.send("PATCH", `/${threads[0]!.id}`, { title: "Newest title" });
  expect(RuntimeThreadSchema.parse(await renamedAgain.json()).title).toBe("Newest title");
});

test("manual rename replaces an already persisted automatic title", async () => {
  const f = fixture({ threadTitle: async () => "Automatic title" });
  const thread = f.store.createThread();
  f.store.saveHandle(thread.id, "native");
  expect(RuntimeThreadSchema.parse(await (await f.send("GET", `/${thread.id}`)).json()).title).toBe("Automatic title");
  expect((await f.send("PATCH", `/${thread.id}`, { title: "Manual title" })).status).toBe(200);
  expect(RuntimeThreadSchema.parse(await (await f.send("GET", `/${thread.id}`)).json()).title).toBe("Manual title");
});

test("thread rename validates the existing title format, authentication, workspace and deletion state", async () => {
  const f = fixture();
  const thread = f.store.createThread("Original");
  for (const body of [undefined, {}, null, [], { title: null }, { title: "" }, { title: " \t\n" },
    { title: 7 }, { title: "x", extra: true }]) {
    const response = await f.send("PATCH", `/${thread.id}`, body);
    expect(response.status).toBe(400);
    expect(RuntimeProblemSchema.parse(await response.json()).title).toBe("invalid_request");
  }
  expect(f.store.getThread(thread.id)).toEqual(thread);
  expect((await f.send("PATCH", `/${thread.id}`, { title: "x" }, false)).status).toBe(401);
  expect((await f.send("PATCH", `/${crypto.randomUUID()}`, { title: "x" })).status).toBe(404);
  const api = runtimeHttp({ store: f.store, execution: f.execution, token: "secret", userid: "user", bootId: "boot",
    adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) });
  expect((await api(new Request(`http://localhost/v1/workspaces/other/threads/${thread.id}`, {
    method: "PATCH", headers: { authorization: "Bearer secret", "content-type": "application/json" }, body: '{"title":"x"}',
  }))).status).toBe(404);
  const longTitle = "x".repeat(4097);
  expect(RuntimeThreadSchema.parse(await (await f.send("PATCH", `/${thread.id}`, { title: longTitle })).json()).title).toBe(longTitle);
  f.store.markDeleting(thread.id);
  const deleting = await f.send("PATCH", `/${thread.id}`, { title: "Must not be written" });
  expect(deleting.status).toBe(404);
  expect(deleting.headers.get("retry-after")).toBeNull();
  expect(RuntimeProblemSchema.parse(await deleting.json()).title).toBe("not_found");
  expect((await f.send("GET", `/${thread.id}`)).status).toBe(404);
  f.reopen();
  const stillDeleting = await f.send("PATCH", `/${thread.id}`, { title: "Still deleting" });
  expect(stillDeleting.status).toBe(404);
  expect(stillDeleting.headers.get("retry-after")).toBeNull();
  f.store.completeDeletion(thread.id);
  expect((await f.send("PATCH", `/${thread.id}`, { title: "Deleted" })).status).toBe(404);
});

test.each(["generated", "missing", "failure"] as const)(
  "manual rename wins an in-flight automatic title read ending in %s, in GET and list responses",
  async (ending) => {
    for (const path of ["get", "list"] as const) {
      let release!: () => void, entered!: () => void;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      const started = new Promise<void>((resolve) => { entered = resolve; });
      const f = fixture({ threadTitle: async () => {
        entered(); await pending;
        if (ending === "failure") throw new AdapterError("not_ready");
        return ending === "missing" ? null : "Automatic title";
      } });
      const thread = f.store.createThread();
      f.store.saveHandle(thread.id, "native");
      const reading = f.send("GET", path === "get" ? `/${thread.id}` : "");
      try {
        await started;
        const response = await f.send("PATCH", `/${thread.id}`, { title: "User title" });
        expect(response.status).toBe(200);
        release();
        const result: unknown = await (await reading).json();
        if (path === "get") expect(RuntimeThreadSchema.parse(result).title).toBe("User title");
        else expect(RuntimeThreadPageSchema.parse(result).items).toMatchObject([{ id: thread.id, title: "User title" }]);
        expect(f.store.getThread(thread.id)).toMatchObject({ title: "User title", updatedAt: thread.updatedAt });
        f.reopen();
        expect(RuntimeThreadSchema.parse(await (await f.send("GET", `/${thread.id}`)).json()).title).toBe("User title");
      } finally { release(); await reading; }
    }
  },
);

test("threads that are titled or have no native session are listed without asking the Agent for a title", async () => {
  let lookups = 0;
  const f = fixture({ threadTitle: async () => { lookups++; return "Unexpected"; } });
  const titled = f.store.createThread("Manual");
  f.store.saveHandle(titled.id, "native");
  const unstarted = f.store.createThread();
  const list = RuntimeThreadPageSchema.parse(await (await f.send("GET", "")).json());
  expect(Object.fromEntries(list.items.map((thread) => [thread.id, thread.title])))
    .toEqual({ [titled.id]: "Manual", [unstarted.id]: null });
  expect(lookups).toBe(0);
});

test("a list rereads earlier threads after another thread's title lookup delays the response", async () => {
  let release!: () => void, entered!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const f = fixture({ threadTitle: async () => { entered(); await pending; return "Other automatic title"; } });
  const earlier = f.store.createThread("Earlier title");
  const other = f.store.createThread();
  f.store.saveHandle(other.id, "slow-native");
  const reading = f.send("GET", "");
  try {
    await started;
    expect((await f.send("PATCH", `/${earlier.id}`, { title: "Latest manual title" })).status).toBe(200);
    f.store.markDeleting(other.id);
    release();
    const list = RuntimeThreadPageSchema.parse(await (await reading).json());
    expect(list.items).toMatchObject([{ id: earlier.id, title: "Latest manual title" }]);
    expect(list.items).toHaveLength(1);
  } finally { release(); await reading; }
});

test("deletion during an automatic title read cannot resurrect a thread in GET or list", async () => {
  for (const path of ["get", "list"] as const) {
    let release!: () => void, entered!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const f = fixture({ threadTitle: async () => { entered(); await pending; return "Too late"; } });
    const thread = f.store.createThread();
    f.store.saveHandle(thread.id, "native");
    const reading = f.send("GET", path === "get" ? `/${thread.id}` : "");
    try {
      await started;
      f.store.markDeleting(thread.id);
      release();
      const response = await reading;
      if (path === "get") expect(response.status).toBe(404);
      else expect(RuntimeThreadPageSchema.parse(await response.json()).items).toEqual([]);
      expect(f.store.getThread(thread.id)).toBeNull();
    } finally { release(); await reading; }
  }
});

test("an active turn does not block rename or lose its handle, input or outcome", async () => {
  let release!: () => void, entered!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const f = fixture({ prompt: async () => { entered(); await pending; return completed("done"); } });
  const turn = f.execution.submit("hi", undefined, "auto", "active");
  try {
    await started;
    const before = f.store.getThread(turn.threadId)!;
    const response = await f.send("PATCH", `/${turn.threadId}`, { title: "While running" });
    expect(response.status).toBe(200);
    expect(f.store.getThread(turn.threadId)).toEqual({ ...before, title: "While running" });
    expect(f.store.getTurn(turn.id)).toMatchObject({ status: "running", input: "hi" });
    release();
    await f.execution.waitForIdle();
    expect(f.store.getTurn(turn.id)).toMatchObject({ status: "completed", finalReply: "done" });
    expect(f.store.getThread(turn.threadId)?.title).toBe("While running");
  } finally { release(); await f.execution.waitForIdle(); }
});

test("schedule threads keep the schedule-name invariant and reject the ordinary rename route", async () => {
  const f = fixture();
  const scheduler = new RuntimeScheduler({ store: f.store, execution: f.execution, accepting: async () => true, timeZone: "UTC" });
  try {
    const schedule = scheduler.create({ name: "Reminder", prompt: "Rest", schedule: { kind: "every", minutes: 60 }, model: "auto" },
      { source: "api", key: "schedule" });
    const before = f.store.getThread(schedule.thread_id)!;
    const response = await f.send("PATCH", `/${schedule.thread_id}`, { title: "Independent title" });
    expect(response.status).toBe(400);
    const problem = RuntimeProblemSchema.parse(await response.json());
    expect(problem.title).toBe("invalid_request");
    expect(problem.detail).toContain("through its schedule");
    expect(problem.detail).not.toContain("PATCH");
    expect(f.store.getThread(schedule.thread_id)).toEqual(before);
    expect(scheduler.get(schedule.id)).toEqual(schedule);
    scheduler.update(schedule.id, { name: "Renamed reminder" });
    expect(f.store.getThread(schedule.thread_id)).toEqual({ ...before, title: "Renamed reminder" });
  } finally { scheduler.stop(); }
});
