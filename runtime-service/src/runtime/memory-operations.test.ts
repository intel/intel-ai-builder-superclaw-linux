// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { RuntimeMemoryOperationResultSchema, type RuntimeMemoryOperation, type RuntimeMemoryOperationResult, type RuntimeMemoryRejectionCode } from "@superclaw/contracts";
import type { RuntimeScheduleCreateRequest } from "@superclaw/contracts";
import { call, endMemoryRuntimes, memoryRuntime, until, WS } from "./testing/memory-fixture";
import { completed } from "./testing/fake-adapter";

afterEach(endMemoryRuntimes);

const everyHour: RuntimeScheduleCreateRequest = { name: "Standup", prompt: "Summarise the news", schedule: { kind: "every", minutes: 60 }, model: "auto" };
const add = (text: string): RuntimeMemoryOperation => ({ action: "add", text });
/** A refusal with this code, and a message that is any text unless named. */
const rejected = (code: RuntimeMemoryRejectionCode, message: string = expect.any(String)): RuntimeMemoryOperationResult => ({ status: "rejected", code, message });

/** Runs `calls` as the agent of one ordinary turn, in a new thread or the one named, and returns what it got back. */
async function inTurn<T>(rt: ReturnType<typeof memoryRuntime>, calls: (handle: string) => Promise<T>, threadId?: string) {
  let out!: T;
  rt.behave(async (handle) => { out = await calls(handle); return completed("done"); });
  const turn = await rt.ask(threadId);
  return { ...turn, out };
}

test("an agent adds, replaces and removes notes, which are written in its thread and turn, and every result keeps the contract's shape", async () => {
  const rt = memoryRuntime();
  const { turn, out } = await inTurn(rt, async (handle) => {
    const first = await call(rt.ops, handle, add("  The user prefers   summaries in Chinese.  "));
    const id = first.status === "ok" && first.response.action === "add" ? first.response.note_id : "";
    const replaced = await call(rt.ops, handle, { action: "replace", note_id: id, text: "The user prefers summaries in English." });
    const second = await call(rt.ops, handle, add("a second note"));
    const secondId = second.status === "ok" && second.response.action === "add" ? second.response.note_id : "";
    const removed = await call(rt.ops, handle, { action: "remove", note_id: id });
    return { first, replaced, second, removed, id, secondId };
  });
  expect(out.first).toEqual({ status: "ok", response: { action: "add", note_id: out.id, undelivered: 0 } });
  expect(out.replaced).toEqual({ status: "ok", response: { action: "replace", note_id: out.id, undelivered: 0 } });
  expect(out.removed).toEqual({ status: "ok", response: { action: "remove", note_id: out.id } });
  for (const result of Object.values(out).filter((value): value is RuntimeMemoryOperationResult => typeof value === "object")) {
    RuntimeMemoryOperationResultSchema.parse(result);
  }
  expect(rt.store.memory.list(WS)).toEqual([expect.objectContaining({ id: out.secondId, text: "a second note", thread_id: turn.threadId, turn_id: turn.id })]);
});

test("a note the memory rules refuse is rejected with their code, and the message does not carry the text", async () => {
  const rt = memoryRuntime();
  const secret = "secret".repeat(100);
  const { out } = await inTurn(rt, async (handle) => ({
    empty: await call(rt.ops, handle, add("  \n ")),
    long: await call(rt.ops, handle, add(secret)),
    gone: await call(rt.ops, handle, { action: "remove", note_id: "99" }),
    goneReplace: await call(rt.ops, handle, { action: "replace", note_id: "99", text: "short" }),
    // The text is checked before the note is looked up.
    longAndGone: await call(rt.ops, handle, { action: "replace", note_id: "99", text: secret }),
  }));
  expect(out.empty).toEqual(rejected("invalid_request"));
  expect(out.long).toEqual(rejected("invalid_request"));
  expect(out.gone).toEqual(rejected("not_found", "The note does not exist or has expired."));
  expect(out.goneReplace).toEqual(rejected("not_found", "The note does not exist or has expired."));
  expect(out.longAndGone).toEqual(rejected("invalid_request"));
  expect(JSON.stringify(out)).not.toContain("secretsecret");
});

test("a malformed call is invalid_request, whoever sends it, and its message does not echo what was sent", async () => {
  const rt = memoryRuntime();
  const { out } = await inTurn(rt, async (handle) => ({
    noAction: await rt.ops({ thread: handle, delegated: false }, { action: "list" } as unknown as RuntimeMemoryOperation),
    badId: await call(rt.ops, handle, { action: "remove", note_id: "secret-note-id" }),
    extra: await rt.ops({ thread: handle, delegated: false }, { action: "add", text: "x", note_id: "1" } as unknown as RuntimeMemoryOperation),
    badCaller: await rt.ops({ thread: "", delegated: false }, add("x")),
    notCaller: await rt.ops(undefined as never, add("x")),
  }));
  for (const result of Object.values(out)) expect(result).toEqual(rejected("invalid_request"));
  expect(JSON.stringify(out)).not.toContain("secret-note-id");
});

test("the checks run in the order of figure 6-2: the switch, then a delegated session, then an unknown thread, then no turn running", async () => {
  const rt = memoryRuntime();
  const { turn, out } = await inTurn(rt, async (handle) => {
    const unknown = await rt.ops({ thread: "no-such-thread", delegated: false }, add("x"));
    const delegatedUnknown = await rt.ops({ thread: "no-such-thread", delegated: true }, add("x"));
    const delegated = await call(rt.ops, handle, add("x"), true);
    rt.store.memory.setEnabled(WS, false);
    const disabled = await call(rt.ops, handle, add("x"));
    const disabledDelegated = await rt.ops({ thread: "no-such-thread", delegated: true }, add("x"));
    rt.store.memory.setEnabled(WS, true);
    return { unknown, delegatedUnknown, delegated, disabled, disabledDelegated, handle };
  });
  expect(out.unknown).toEqual(rejected("not_found", "The conversation is not known."));
  expect(out.delegatedUnknown).toEqual(rejected("memory_caller_delegated"));
  expect(out.delegated).toEqual(rejected("memory_caller_delegated"));
  expect(out.disabled).toEqual(rejected("memory_disabled"));
  expect(out.disabledDelegated).toEqual(rejected("memory_disabled"));
  expect(rt.store.memory.list(WS)).toEqual([]);

  // The turn is over: nobody is acting for the user, and a delegated call is still named first.
  expect(await call(rt.ops, out.handle, add("x"))).toEqual(rejected("memory_caller_inactive"));
  expect(await call(rt.ops, out.handle, add("x"), true)).toEqual(rejected("memory_caller_delegated"));
  expect(rt.store.getThread(turn.threadId)!.activeTurnId).toBeNull();
});

test("an unattended run can read the notes but not change them, while the user's own turn in the schedule thread can", async () => {
  const rt = memoryRuntime();
  const schedule = rt.scheduler.create(everyHour, { source: "api", key: "k" });
  const results: Record<string, RuntimeMemoryOperationResult> = {};
  rt.behave(async (handle, input) => {
    const kind = input.text.includes("Scheduled task") ? "run" : "user";
    results[kind] = await call(rt.ops, handle, add(kind));
    return completed("done");
  });
  rt.scheduler.run(schedule.id, randomUUID());
  await until(() => results.run);
  await rt.execution.waitForIdle();
  expect(results.run).toEqual(rejected("memory_write_forbidden"));
  expect(rt.store.memory.list(WS)).toEqual([]);

  await rt.ask(schedule.thread_id);
  expect(results.user).toMatchObject({ status: "ok" });
  expect(rt.store.memory.list(WS).map((note) => note.text)).toEqual(["user"]);
});

test("a turn writes at most 20 times, refused calls and the next turn do not count, and a removal does", async () => {
  const rt = memoryRuntime();
  const { turn, out } = await inTurn(rt, async (handle) => {
    const ids: string[] = [];
    for (let i = 0; i < 19; i++) {
      const result = await call(rt.ops, handle, add(`note ${i}`));
      if (result.status === "ok") ids.push(result.response.note_id);
    }
    // Refused calls cost nothing.
    const refused = [await call(rt.ops, handle, add(" ")), await call(rt.ops, handle, { action: "remove", note_id: "9999" }),
      await call(rt.ops, handle, { action: "replace", note_id: "0", text: "x" })];
    const twentieth = await call(rt.ops, handle, { action: "remove", note_id: ids[0]! });
    const twentyFirst = await call(rt.ops, handle, add("one too many"));
    const alsoRemove = await call(rt.ops, handle, { action: "remove", note_id: ids[1]! });
    return { ids, refused, twentieth, twentyFirst, alsoRemove };
  });
  expect(out.ids).toHaveLength(19);
  expect(out.refused.map((result) => result.status)).toEqual(["rejected", "rejected", "rejected"]);
  expect(out.twentieth).toMatchObject({ status: "ok" });
  expect(out.twentyFirst).toEqual(rejected("memory_write_limit_reached", expect.stringContaining("20")));
  expect(out.alsoRemove).toEqual(rejected("memory_write_limit_reached"));
  expect(rt.store.memory.list(WS)).toHaveLength(18);

  // The next turn, in the same thread, counts from zero.
  const next = await inTurn(rt, (handle) => call(rt.ops, handle, add("a new turn")), turn.threadId);
  expect(next.out).toMatchObject({ status: "ok" });
});

test("an agent's removal makes the other threads whose snapshot holds the note refresh, but not its own", async () => {
  const rt = memoryRuntime();
  const { noteId } = rt.store.memory.add(WS, { threadId: randomUUID(), turnId: randomUUID() }, "a note");
  const own = await rt.ask();
  const other = await rt.ask();
  expect([own.memory, other.memory]).toEqual([expect.stringContaining("a note"), expect.stringContaining("a note")]);
  const removal = await inTurn(rt, (handle) => call(rt.ops, handle, { action: "remove", note_id: noteId }), own.turn.threadId);
  expect(removal.out).toMatchObject({ status: "ok" });
  expect((await rt.ask(own.turn.threadId)).how).toBe("reused");
  expect((await rt.ask(other.turn.threadId)).how).toBe("invalidated");
});

test("a call that fails unexpectedly is thrown, not refused, and does not count as a write", async () => {
  const rt = memoryRuntime({ writesPerTurn: 1 });
  const db = rt.raw();
  const { out } = await inTurn(rt, async (handle) => {
    db.exec("ALTER TABLE memory_notes RENAME TO gone");
    const broken = await call(rt.ops, handle, add("x")).then(() => "returned", () => "threw");
    db.exec("ALTER TABLE gone RENAME TO memory_notes");
    return { broken, first: await call(rt.ops, handle, add("first")), second: await call(rt.ops, handle, add("second")) };
  });
  expect(out.broken).toBe("threw");
  expect(out.first).toMatchObject({ status: "ok" });
  expect(out.second).toEqual(rejected("memory_write_limit_reached"));
});

test("a turn started before the memory was switched off keeps its snapshot but can no longer write", async () => {
  const rt = memoryRuntime();
  rt.store.memory.add(WS, { threadId: randomUUID(), turnId: randomUUID() }, "written before");
  let handed: string | undefined;
  const { turn, out } = await inTurn(rt, async (handle) => {
    handed = rt.prompts.at(-1)!.input.memory;
    rt.store.memory.setEnabled(WS, false);
    return call(rt.ops, handle, add("x"));
  });
  expect(handed).toContain("written before");
  expect(out).toEqual(rejected("memory_disabled"));
  expect(rt.prompts[0]!.input.memory).toBe(handed);
  expect(rt.store.memory.list(WS).map((note) => note.text)).toEqual(["written before"]);
  expect(turn.status).toBe("completed");
});

test("a refusal is logged with its code and ids, never with the text of a note", async () => {
  const rt = memoryRuntime({ writesPerTurn: 0 });
  const { turn } = await inTurn(rt, (handle) => call(rt.ops, handle, add("secret-note-text")));
  const line = rt.lines.find((entry) => entry.includes("memory.operation_rejected"))!;
  expect(line).toContain("WARN");
  for (const field of ["code=memory_write_limit_reached", "action=add", `thread_id=${turn.threadId}`, `turn_id=${turn.id}`]) expect(line).toContain(field);
  expect(rt.lines.join("\n")).not.toContain("secret-note-text");
});
