// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "vitest";
import type { z } from "zod";
import { RUNTIME_PATH_PARAMS, RUNTIME_ROUTES, type RuntimePathParam, type RuntimeRouteId } from "./runtime-routes";

type Samples = { valid: unknown[]; invalid: unknown[] };
type InputRoutes<K extends "request" | "query"> = {
  [Id in RuntimeRouteId]: (typeof RUNTIME_ROUTES)[Id][K] extends z.ZodType ? Id : never;
}[RuntimeRouteId];
const uuid = "123e4567-e89b-42d3-a456-426614174000";
const uuidCases = { valid: [uuid], invalid: ["", uuid.slice(1), uuid + "0", "not-an-id"] };
const upstreamIds = { valid: ["a", "x".repeat(63), "x".repeat(64)], invalid: ["", "x".repeat(65), "Upper", "-start"] };
const paths: Record<RuntimePathParam, Samples> = {
  workspace_id: { valid: ["default", "absent"], invalid: [""] },
  approval_id: uuidCases, question_id: uuidCases, thread_id: uuidCases, turn_id: uuidCases, schedule_id: uuidCases,
  note_id: { valid: ["1", "10"], invalid: ["0", "01", "-1", "1.5"] },
  upstream_id: { valid: [...upstreamIds.valid, "local"], invalid: upstreamIds.invalid },
  provider_id: { valid: upstreamIds.valid, invalid: [...upstreamIds.invalid, "local"] },
  extension_name: { valid: ["a", "a".repeat(63), "a".repeat(64)], invalid: ["", "a".repeat(65), "Upper"] },
  mcp_name: { valid: ["a", "a".repeat(127), "a".repeat(128), "MCP_1.0"], invalid: ["", ".", "..", "a".repeat(129)] },
};

const paging = { valid: [{}, ...[1, 2, 99, 100].map(limit => ({ limit: String(limit) }))],
  invalid: [0, 101, -1, 1.5, "text"].map(limit => ({ limit: String(limit) })) };
const include = { valid: [{}, { include: "artifacts" }], invalid: ["", "other", "artifacts,", "artifacts,artifacts"].map(value => ({ include: value })) };
const filePath = { valid: [{ path: "" }, { path: "docs/a.txt" }], invalid: [{}, { path: null }, { path: 1 }] };
const queries: Record<InputRoutes<"query">, Samples> = {
  "threads.list": { valid: [...paging.valid, { cursor: "opaque" }], invalid: [...paging.invalid, { cursor: "" }] },
  "threads.history": { valid: [...paging.valid, ...include.valid, { cursor: uuid, include: "citations,sources" }],
    invalid: [...paging.invalid, ...include.invalid, { include: "activity" }, { cursor: "bad" }] },
  "turns.result": { valid: include.valid, invalid: [...include.invalid, { include: "citations" }] },
  "turns.events": { valid: [...include.valid, { include: "reasoning,activity,artifacts,citations,sources" }], invalid: include.invalid },
  "turns.trace": { valid: [...paging.valid, { cursor: uuid, delegation_id: uuid }], invalid: [...paging.invalid, { delegation_id: "bad" }, { cursor: "" }] },
  "extensions.mcp.list": { valid: [{}, { type: "remote" }], invalid: [{ type: "" }, { type: "local" }] },
  "files.list": { valid: paging.valid.map(page => ({ path: "", ...page })), invalid: [...filePath.invalid, ...paging.invalid.map(page => ({ path: "", ...page }))] },
  "files.delete": filePath, "files.content.get": filePath, "files.content.put": filePath,
  "files.upload": filePath, "files.download": filePath, "files.metadata": filePath, "files.archive": filePath,
};

const schedule = { name: "n", prompt: "p", model: "auto", schedule: { kind: "at", in_minutes: 1 } };
const mcp = { type: "remote", url: "https://example.test/mcp" };
const local = { base_url: "http://example.test/v1" };
const key = (length: number) => ({ api_key: "x".repeat(length) });
const message = { model: "auto", input: [{ type: "text", text: "" }] };
const jsonBodies: Record<InputRoutes<"request">, Samples> = {
  "agent.reload.request": { valid: [{}, { mode: "when_idle" }, { mode: "immediate" }], invalid: [{ mode: null }, { mode: "now" }] },
  "threads.create": { valid: [{}, { title: "x" }], invalid: [{ title: "" }, { title: " \t" }] },
  "threads.update": { valid: [{ title: "x" }], invalid: [{}, { title: "" }, { title: null }] },
  "turns.create": { valid: [{ ...message, attachments: [{ path: "file.png" }] }], invalid: [message, { ...message, attachments: [] }] },
  "schedules.create": { valid: [schedule, { ...schedule, name: "n".repeat(64), prompt: "p".repeat(4000), schedule: { kind: "at", in_minutes: 527040 } }],
    invalid: [{ ...schedule, name: "n".repeat(65) }, { ...schedule, prompt: "p".repeat(4001) },
      ...[0, 1.5, 527041].map(in_minutes => ({ ...schedule, schedule: { kind: "at", in_minutes } }))] },
  "schedules.update": { valid: [{ enabled: false }, { name: "x" }, { schedule: { kind: "cron", expr: "* * * * *" } }],
    invalid: [{ enabled: "false" }, { name: " " }, { schedule: { kind: "cron", expr: "" } }] },
  "memory.settings.update": { valid: [{ enabled: true }, { enabled: false }], invalid: [{}, { enabled: null }, { enabled: 0 }] },
  "approvals.reply": { valid: ["once", "always", "deny"].map(reply => ({ reply })), invalid: [{}, { reply: "allow" }] },
  "questions.reply": { valid: [{ reply: "answer", answers: [[]] }, { reply: "reject" }],
    invalid: [{ reply: "reject", answers: [] }, { reply: "answer" }, { reply: "answer", answers: ["yes"] }] },
  "extensions.mcp.put": { valid: [mcp, { ...mcp, timeout: 1, headers: {} }, { ...mcp, headers: { sample: "v".repeat(16384) } }],
    invalid: [{ ...mcp, url: "file:///demo" }, { ...mcp, timeout: 0 }, { ...mcp, headers: { sample: "v".repeat(16385) } }] },
  "files.directories.create": filePath,
  "files.move": { valid: [{ from: "a", to: "dir/b" }], invalid: [{ from: "a" }, { to: "b" }, { from: 2, to: "b" }] },
  "lrm.local.put": { valid: [local, { ...local, default_context: 1 }], invalid: [{}, { ...local, default_context: 0 }, { base_url: "not-a-url" }] },
  "lrm.cloud.providers.put": { valid: [{}, local, { ...local, display_name: "x".repeat(128) }],
    invalid: [{ display_name: "x".repeat(129) }, { ...local, type: "unknown" }] },
  "lrm.credentials.put": { valid: [key(1), key(4095), key(4096)], invalid: [key(0), key(4097), { api_key: "a b" }] },
  "lrm.model_settings.patch": { valid: [{ local: null }, { cloud: null }, ...[0, 0.5, 1].map(routing_balance => ({ routing_balance }))],
    invalid: [{}, ...[-0.01, 1.01, "0.5"].map(routing_balance => ({ routing_balance }))] },
};

function check(schema: z.ZodType, samples: Samples) {
  for (const value of samples.valid) expect(schema.safeParse(value).success, `accept ${JSON.stringify(value).slice(0, 160)}`).toBe(true);
  for (const value of samples.invalid) expect(schema.safeParse(value).success, `reject ${JSON.stringify(value).slice(0, 160)}`).toBe(false);
}

test("every registered JSON body, query and path parameter has accepted and rejected samples", () => {
  const routes = Object.entries(RUNTIME_ROUTES);
  expect(Object.keys(jsonBodies).sort()).toEqual(routes.filter(([, r]) => r.request !== null && typeof r.request !== "string").map(([id]) => id).sort());
  expect(Object.keys(queries).sort()).toEqual(routes.filter(([, r]) => r.query !== null).map(([id]) => id).sort());
  expect(Object.keys(paths).sort()).toEqual(Object.keys(RUNTIME_PATH_PARAMS).sort());
  for (const samples of [...Object.values(jsonBodies), ...Object.values(queries), ...Object.values(paths)]) {
    expect(samples.valid.length).toBeGreaterThan(0);
    expect(samples.invalid.length).toBeGreaterThan(0);
  }
});

test.each(Object.entries(paths))("path parameter %s", (name, samples) => check(RUNTIME_PATH_PARAMS[name as RuntimePathParam], samples));
test.each(Object.entries(queries))("query partitions: %s", (id, samples) => check(RUNTIME_ROUTES[id as InputRoutes<"query">].query, samples));
test.each(Object.entries(jsonBodies))("JSON body partitions: %s", (id, samples) => check(RUNTIME_ROUTES[id as InputRoutes<"request">].request, samples));
