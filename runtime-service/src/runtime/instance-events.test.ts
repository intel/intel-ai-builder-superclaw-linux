// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { instanceEventStream } from "./instance-events";
import { RuntimeStore } from "./store";

const homes: string[] = [];
const stores: RuntimeStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true });
});
function open(options: ConstructorParameters<typeof RuntimeStore>[1] = {}): RuntimeStore {
  const path = mkdtempSync(join(tmpdir(), "runtime-instance-events-"));
  homes.push(path);
  const store = new RuntimeStore(path, options);
  stores.push(store);
  return store;
}
const deleted = { type: "schedule.deleted", data: { schedule_id: "11111111-1111-4111-8111-111111111111" } } as const;

test("a subscriber that fell behind the kept events is dropped, and its stream ends", async () => {
  const store = open({ events: { max: 3 } });
  const response = instanceEventStream(store.events, new Request("http://runtime/v1/events"));
  // Written before the stream is woken: the events after its cursor are trimmed by then.
  for (let i = 0; i < 5; i++) store.events.append(deleted);
  expect(await response.text()).toBe(": subscribed\n\n");
});

test("a client that disconnects or cancels the stream is unsubscribed", async () => {
  const store = open();
  let subscribed = 0;
  const subscribe = store.events.subscribe.bind(store.events);
  store.events.subscribe = (listener) => {
    subscribed++;
    const unsubscribe = subscribe(listener);
    return () => { subscribed--; unsubscribe(); };
  };
  const disconnect = new AbortController();
  instanceEventStream(store.events, new Request("http://runtime/v1/events", { signal: disconnect.signal }));
  const cancelled = instanceEventStream(store.events, new Request("http://runtime/v1/events"));
  expect(subscribed).toBe(2);
  disconnect.abort();
  await cancelled.body!.cancel(); // the body was just created and is still unread
  expect(subscribed).toBe(0);
});
