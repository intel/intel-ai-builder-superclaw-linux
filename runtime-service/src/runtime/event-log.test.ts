// SPDX-License-Identifier: Apache-2.0
import type { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventReplayWindowError } from "./event-log";
import { RuntimeStore } from "./store";

const homes: string[] = [];
const home = (): string => {
  const path = mkdtempSync(join(tmpdir(), "runtime-events-"));
  homes.push(path);
  return path;
};
afterEach(() => { for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true }); });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const deleted = (id: string) => ({ type: "schedule.deleted", data: { schedule_id: id } }) as const;
const ID = "11111111-1111-4111-8111-111111111111";

test("an event is written with the state it describes, and a transaction that fails leaves no event", async () => {
  const store = new RuntimeStore(home(), { bootId: "boot-1" });
  const schedule = store.schedules.create({ name: "n", prompt: "p", spec: { kind: "every", minutes: 60 }, anchorAt: 0, model: "auto",
    source: "api", sourceThreadId: null, nextRunAt: "2026-11-03T01:00:00Z" });
  expect(store.events.read(0).map((event) => event.type)).toEqual(["thread.created", "schedule.created"]);
  expect(store.events.read(0)[1]).toMatchObject({ seq: 2, boot_id: "boot-1", workspace_id: "default", data: { id: schedule.id } });

  const woken: number[] = [];
  store.events.subscribe(() => woken.push(store.events.read(2).length));
  const db = (store as unknown as { db: Database }).db;
  expect(() => db.transaction(() => { store.events.append(deleted(ID)); throw new Error("crash before commit"); })()).toThrow("crash before commit");
  await tick();
  expect(store.events.head()).toBe(2);
  expect(woken).toEqual([0]); // woken, and found nothing: the event never existed
  store.close();
});

test("sequence numbers survive a restart and replay accepts only a cursor whose following events are all kept", () => {
  const path = home();
  const store = new RuntimeStore(path, { events: { max: 3 } });
  for (let i = 0; i < 5; i++) store.events.append(deleted(ID));
  expect(store.events.head()).toBe(5);
  expect(store.events.read(2).map((event) => event.seq)).toEqual([3, 4, 5]);
  expect(store.events.read(5)).toEqual([]);
  expect(() => store.events.read(1)).toThrow(EventReplayWindowError); // events 2 was trimmed
  expect(() => store.events.read(6)).toThrow(EventReplayWindowError); // ahead of the newest
  store.close();

  const restored = new RuntimeStore(path, { events: { max: 3 } });
  expect(restored.events.head()).toBe(5);
  restored.events.append(deleted(ID));
  expect(restored.events.read(5).map((event) => event.seq)).toEqual([6]);
  restored.close();

  const emptied = new RuntimeStore(home());
  expect(emptied.events.head()).toBe(0);
  expect(emptied.events.read(0)).toEqual([]);
  expect(() => emptied.events.read(1)).toThrow(EventReplayWindowError);
  emptied.close();
});

test("events older than the retention window are removed when the next is written and when the store opens", () => {
  const path = home();
  let now = Date.parse("2026-11-03T00:00:00Z");
  const store = new RuntimeStore(path, { now: () => now, events: { retentionHours: 24 } });
  store.events.append(deleted(ID));
  now += 23 * 3_600_000;
  store.events.append(deleted(ID));
  expect(store.events.read(0).map((event) => event.seq)).toEqual([1, 2]);
  now += 2 * 3_600_000;
  store.events.append(deleted(ID));
  expect(store.events.read(1).map((event) => event.seq)).toEqual([2, 3]);
  expect(() => store.events.read(0)).toThrow(EventReplayWindowError);
  store.close();

  now += 30 * 3_600_000;
  const reopened = new RuntimeStore(path, { now: () => now, events: { retentionHours: 24 } });
  expect(reopened.events.head()).toBe(3);
  expect(reopened.events.read(3)).toEqual([]);
  expect(() => reopened.events.read(2)).toThrow(EventReplayWindowError);
  reopened.close();
});

test("subscribers are woken once, after the transaction that wrote the event has ended", async () => {
  const store = new RuntimeStore(home());
  const seen: number[][] = [];
  const unsubscribe = store.events.subscribe(() => seen.push(store.events.read(0).map((event) => event.seq)));
  store.events.append(deleted(ID));
  store.events.append(deleted(ID));
  expect(seen).toEqual([]);
  await tick();
  expect(seen).toEqual([[1, 2]]);
  unsubscribe();
  store.events.append(deleted(ID));
  await tick();
  expect(seen).toHaveLength(1);
  store.close();
});
