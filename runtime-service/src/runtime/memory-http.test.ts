// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { RUNTIME_ROUTES, RuntimeMemoryNotePageSchema, RuntimeMemorySettingsSchema, RuntimeProblemSchema } from "@superclaw/contracts";
import { runtimeHttp } from "./http";
import { completed } from "./testing/fake-adapter";
import { BOOT, call, endMemoryRuntimes, howSnapshot, memoryRuntime, MINUTE, WS, type MemoryRuntimeOptions } from "./testing/memory-fixture";

afterEach(endMemoryRuntimes);

const ROOT = "/v1/workspaces/default";
const HOUR = 60 * MINUTE;
const writer = () => ({ threadId: randomUUID(), turnId: randomUUID() });
const problem = async (response: Response) => RuntimeProblemSchema.parse(await response.json());

/** The Runtime's HTTP handler over a memory Runtime on a fake clock, called directly. */
function memoryHttp(options: MemoryRuntimeOptions = {}) {
  const rt = memoryRuntime(options);
  const api = runtimeHttp({ store: rt.store, execution: rt.execution, token: "secret", userid: "user", bootId: BOOT,
    adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) });
  const send = (method: string, path: string, payload?: unknown, headers: Record<string, string> = {}) => api(new Request(`http://localhost${path}`, {
    method, headers: { authorization: "Bearer secret", ...(payload === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) }));
  const notes = async () => RuntimeMemoryNotePageSchema.parse(await (await send("GET", `${ROOT}/memory`)).json()).items;
  const enabled = async () => RuntimeMemorySettingsSchema.parse(await (await send("GET", `${ROOT}/memory/settings`)).json()).enabled;
  /** Submits a turn over HTTP, waits for it to end, and says what the agent was handed for it. */
  const submit = async (threadId?: string) => {
    rt.lines.length = 0;
    const before = rt.prompts.length;
    const response = await send("POST", `${ROOT}/turns`, { input: [{ type: "text", text: "hi" }], model: "auto", ...(threadId ? { thread_id: threadId } : {}) },
      { "idempotency-key": randomUUID() });
    expect(response.status).toBe(202);
    const turn = await response.json() as { id: string; thread_id: string };
    await rt.execution.waitForIdle();
    const input = rt.prompts.length > before ? rt.prompts.at(-1)!.input : null;
    return { turnId: turn.id, threadId: turn.thread_id, memory: input?.memory, how: howSnapshot(rt.lines) };
  };
  return { ...rt, send, notes, enabled, submit };
}

test("every memory route answers 404 for a workspace other than default and changes nothing", async () => {
  const rt = memoryHttp();
  rt.store.memory.add(WS, writer(), "a note");
  const routes = Object.entries(RUNTIME_ROUTES).filter(([id]) => id.startsWith("memory."));
  expect(routes).toHaveLength(5);
  for (const [id, route] of routes) {
    const response = await rt.send(route.method, route.path.replace("{workspace_id}", "other").replace("{note_id}", "1"),
      id === "memory.settings.update" ? { enabled: false } : undefined);
    expect(response.status, id).toBe(404);
    expect((await problem(response)).type, id).toBe("urn:superclaw:not_found");
  }
  expect((await rt.notes()).map((note) => note.text)).toEqual(["a note"]);
  expect(await rt.enabled()).toBe(true);
});

test("the list holds every unexpired note newest first, marks those the snapshot has no room for, and is the same with the switch off", async () => {
  const rt = memoryHttp({ memory: { snapshotChars: 108 } });
  expect(await rt.notes()).toEqual([]);
  const start = rt.clock.now;
  const first = writer();
  rt.store.memory.add(WS, first, "a".repeat(15));
  rt.clock.now += MINUTE;
  rt.store.memory.add(WS, writer(), "b".repeat(10));
  rt.clock.now += MINUTE;
  rt.store.memory.add(WS, writer(), "c".repeat(10));

  const response = await rt.send("GET", `${ROOT}/memory`);
  expect(response.status).toBe(200);
  const page = RuntimeMemoryNotePageSchema.parse(await response.json());
  expect(page.next_cursor).toBeNull();
  // The two newest fill 108 characters, as lines of 54 (ID, time, source and text); the oldest does not fit.
  expect(page.items.map((note) => [note.id, note.text[0], note.delivered])).toEqual([["3", "c", true], ["2", "b", true], ["1", "a", false]]);
  expect(page.items[2]).toEqual({ id: "1", text: "a".repeat(15), thread_id: first.threadId, turn_id: first.turnId, delivered: false,
    created_at: new Date(start).toISOString(), updated_at: new Date(start).toISOString(), expires_at: new Date(start + 168 * HOUR).toISOString() });

  expect((await rt.send("PATCH", `${ROOT}/memory/settings`, { enabled: false })).status).toBe(200);
  expect(await (await rt.send("GET", `${ROOT}/memory`)).json()).toEqual(page);

  // A note is listed until its expiry, then no longer: the third was written a minute after the second, which was a minute after the first.
  rt.clock.now = start + 168 * HOUR + MINUTE + MINUTE / 2;
  expect((await rt.notes()).map((note) => note.id)).toEqual(["3"]);
});

test("deleting a note is 204 and the note is gone, and a deleted, expired, malformed or unknown ID is 404 and changes nothing", async () => {
  const rt = memoryHttp();
  const start = rt.clock.now;
  rt.store.memory.add(WS, writer(), "expires first");
  rt.clock.now += 100 * HOUR;
  rt.store.memory.add(WS, writer(), "kept");
  rt.store.memory.add(WS, writer(), "deleted");

  const deleted = await rt.send("DELETE", `${ROOT}/memory/3`);
  expect(deleted.status).toBe(204);
  expect(await deleted.text()).toBe("");
  expect((await rt.notes()).map((note) => note.text)).toEqual(["kept", "expires first"]);
  const again = await rt.send("DELETE", `${ROOT}/memory/3`);
  expect(again.status).toBe(404);
  expect((await problem(again)).type).toBe("urn:superclaw:not_found");

  rt.clock.now = start + 168 * HOUR + MINUTE;
  expect((await rt.send("DELETE", `${ROOT}/memory/1`)).status).toBe(404);

  // A segment that is not a positive decimal integer names no route; an integer too large for any note names a note that is not there.
  for (const id of ["0", "012", "-3", "1.5", "abc", "%31", "99999999999999999999"]) {
    const response = await rt.send("DELETE", `${ROOT}/memory/${id}`);
    expect(response.status, id).toBe(404);
    expect((await problem(response)).type, id).toBe("urn:superclaw:not_found");
  }
  expect((await rt.send("GET", `${ROOT}/memory/abc`)).status).toBe(404);
  // `settings` is a route of its own, which does not delete.
  const wrongMethod = await rt.send("DELETE", `${ROOT}/memory/settings`);
  expect(wrongMethod.status).toBe(405);
  expect(wrongMethod.headers.get("allow")).toBe("GET, PATCH");
  expect((await rt.notes()).map((note) => note.text)).toEqual(["kept"]);
});

test("clearing deletes every note, and is 204 also when there are none", async () => {
  const rt = memoryHttp();
  rt.store.memory.add(WS, writer(), "one");
  rt.store.memory.add(WS, writer(), "two");
  for (const round of [1, 2]) {
    const response = await rt.send("DELETE", `${ROOT}/memory`);
    expect(response.status, `round ${round}`).toBe(204);
    expect(await response.text()).toBe("");
    expect(await rt.notes()).toEqual([]);
  }
});

test("the memory is on until it is switched off, and the same value again is 200", async () => {
  const rt = memoryHttp();
  expect(await rt.enabled()).toBe(true);
  for (const value of [true, false, false, true]) {
    const response = await rt.send("PATCH", `${ROOT}/memory/settings`, { enabled: value });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enabled: value });
    expect(await rt.enabled()).toBe(value);
  }
  for (const bad of [{}, { enabled: "no" }, { enabled: true, extra: 1 }, [true]]) {
    const response = await rt.send("PATCH", `${ROOT}/memory/settings`, bad);
    expect(response.status, JSON.stringify(bad)).toBe(400);
    expect((await problem(response)).type).toBe("urn:superclaw:invalid_request");
  }
  expect(await rt.enabled()).toBe(true);
});

// ---- what the customer's changes do to the turns that follow --------------------------------------------------------------

test("a note deleted over HTTP is gone from the snapshot of the next turn in a thread that held it, the others stay", async () => {
  const rt = memoryHttp();
  rt.store.memory.add(WS, writer(), "The user is vegetarian.");
  rt.store.memory.add(WS, writer(), "The user lives in Chengdu.");
  const first = await rt.submit();
  expect(first.memory).toContain("The user is vegetarian.");

  expect((await rt.send("DELETE", `${ROOT}/memory/1`)).status).toBe(204);
  // At once: the thread is not idle, and has no other reason to refresh.
  const next = await rt.submit(first.threadId);
  expect(next.how).toBe("invalidated");
  expect(next.memory).toContain("The user lives in Chengdu.");
  expect(next.memory).not.toContain("vegetarian");
});

test("clearing the notes over HTTP leaves the next turn of a thread that held them without a snapshot", async () => {
  const rt = memoryHttp();
  rt.store.memory.add(WS, writer(), "The user is vegetarian.");
  const first = await rt.submit();
  expect(first.memory).toContain("vegetarian");

  expect((await rt.send("DELETE", `${ROOT}/memory`)).status).toBe(204);
  const next = await rt.submit(first.threadId);
  expect(next.memory).toBeUndefined();
});

test("a turn after the switch is off gets no snapshot, and the first turn after it is on again refreshes it", async () => {
  const rt = memoryHttp();
  rt.store.memory.add(WS, writer(), "The user is vegetarian.");
  const first = await rt.submit();
  expect(first.memory).toContain("vegetarian");

  await rt.send("PATCH", `${ROOT}/memory/settings`, { enabled: false });
  const off = await rt.submit(first.threadId);
  expect(off.memory).toBeUndefined();
  expect((await rt.submit()).memory).toBeUndefined();

  await rt.send("PATCH", `${ROOT}/memory/settings`, { enabled: true });
  const on = await rt.submit(first.threadId);
  expect(on.how).toBe("invalidated");
  expect(on.memory).toContain("The user is vegetarian.");
});

test("a turn running when the switch is turned off over HTTP keeps its snapshot and can no longer write", async () => {
  const rt = memoryHttp();
  rt.store.memory.add(WS, writer(), "The user is vegetarian.");
  let release!: () => void;
  const written: unknown[] = [];
  rt.behave(async (handle) => {
    await new Promise<void>((resolve) => { release = resolve; });
    written.push(await call(rt.ops, handle, { action: "add", text: "too late" }));
    return completed("done");
  });
  const running = rt.submit();
  for (let i = 0; i < 200 && rt.prompts.length === 0; i++) await Bun.sleep(5);
  expect(rt.prompts[0]!.input.memory).toContain("vegetarian");

  expect((await rt.send("PATCH", `${ROOT}/memory/settings`, { enabled: false })).status).toBe(200);
  release();
  await running;
  expect(written).toEqual([{ status: "rejected", code: "memory_disabled", message: expect.any(String) }]);
  expect((await rt.notes()).map((note) => note.text)).toEqual(["The user is vegetarian."]);
});
