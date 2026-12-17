// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { A2uiSurfaceSchema } from "@superclaw/contracts";
import card from "../../../../../shared/contracts/fixtures/a2ui/card.json";
import form from "../../../../../shared/contracts/fixtures/a2ui/form.json";
import uuidCarousel from "../../../../../shared/contracts/fixtures/a2ui/uuid-carousel.json";
import type { AdapterEvent } from "../../types";
import { Execution } from "./execution";
import { References } from "./refs";
import { historyMessage } from "./history";
import type { NativeObject } from "./values";

const refs = new References({ userid: "user", home: "/fixtures/user-home", workspace: "/workspace" });
const assistant = (id = "msg_final", parentID = "msg_input", summary = false): NativeObject => ({
  id, sessionID: "ses_root", parentID, role: "assistant", time: { created: 1, completed: 2 }, ...(summary ? { summary } : {}),
});
const assetId = "12345678-1234-4234-8234-123456789abc";
const asset = { id: assetId, asset_type: "IMAGE", original_filename: "private-key.jpg" };
async function ingestCarousel(imageAssets?: unknown[]) {
  const events: AdapterEvent[] = [];
  const execution = new Execution("ses_root", "msg_input", refs, (event) => { events.push(event); }, (value) => value.replaceAll("private-key", "[redacted]"), "/workspace");
  await execution.ingest({ info: assistant(), parts: [{ id: "prt_ui", type: "tool", sessionID: "ses_root", messageID: "msg_final",
    callID: "call_ui", tool: "sc_ui_carousel", state: { status: "completed", output: "Summary",
      metadata: { a2ui: uuidCarousel, ...(imageAssets ? { image_assets: imageAssets } : {}) } } }] });
  await execution.delivered(new AbortController().signal);
  execution.close();
  return { completion: events.find((event) => event.type === "tool.call.completed"), trace: events.find((event) => event.type === "trace.part") };
}
test("each completed root model call publishes its input-side context usage once; summaries, children and missing usage do not", async () => {
  const events: AdapterEvent[] = [];
  const execution = new Execution("ses_root", "msg_input", refs, (event) => { events.push(event); }, (value) => value, "/workspace", 2000);
  const tokens = { input: 100, output: 20, reasoning: 5, cache: { read: 300, write: 10 } };
  const updated = (info: NativeObject) => execution.event({ type: "message.updated", properties: { info } });
  await updated({ ...assistant("msg_running"), time: { created: 1 }, tokens });
  await updated({ ...assistant("msg_step"), tokens });
  await updated({ ...assistant("msg_step"), tokens });
  await updated({ ...assistant("msg_no_usage"), tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } });
  await updated({ ...assistant("msg_summary", "msg_input", true), tokens });
  await updated({ ...assistant("msg_other", "msg_previous"), tokens });
  await execution.delivered(new AbortController().signal);
  execution.close();
  expect(events.filter((event) => event.type === "context.usage")).toEqual([
    { type: "context.usage", agentRef: refs.agent("ses_root"), usedTokens: 410, usableTokens: 2000 }]);
});
test("valid asset metadata is redacted and forwarded with A2UI", async () => {
  const { completion, trace } = await ingestCarousel([asset]);
  const imageAssets = [{ ...asset, original_filename: "[redacted].jpg" }];
  expect(completion).toMatchObject({ status: "ok", a2ui: uuidCarousel, imageAssets });
  expect(trace).toMatchObject({ content: { imageAssets } });
});
test.each([
  ["missing", undefined, false],
  ["unreferenced", [{ ...asset, id: "12345678-1234-4234-8234-123456789abd" }], true],
  ["malformed", [{ ...asset, asset_type: "VIDEO" }], true],
] as const)("%s asset metadata does not affect valid A2UI", async (_kind, assets, rejected) => {
  const { completion, trace } = await ingestCarousel(assets && [...assets]);
  expect(completion).toMatchObject({ status: "ok", a2ui: uuidCarousel });
  expect(completion).not.toHaveProperty("imageAssets");
  if (trace?.type !== "trace.part") throw new Error("Missing trace");
  expect(trace.content).not.toHaveProperty("imageAssets");
  if (rejected) expect(completion).toHaveProperty("imageAssetsIssueCount");
  else expect(completion).not.toHaveProperty("imageAssetsIssueCount");
});
test("asset IDs adopt the Image.url spelling and invalid optional fields drop only themselves", async () => {
  const upper = assetId.toUpperCase();
  const { completion } = await ingestCarousel([
    { ...asset, id: upper, original_filename: "x".repeat(501), tags: [false], llm_summary: "kept" },
    { ...asset, id: assetId },
  ]);
  expect(completion).toMatchObject({ imageAssets: [{ id: assetId, asset_type: "IMAGE", llm_summary: "kept" }], imageAssetsIssueCount: 3 });
  if (completion?.type !== "tool.call.completed") throw new Error("Missing completion");
  expect(completion.imageAssets).toEqual([{ id: assetId, asset_type: "IMAGE", llm_summary: "kept" }]);
});
test("null asset fields are ignored and an invalid asset entry drops only itself", async () => {
  const [first, second] = ["12345678-1234-4234-8234-123456789abc", "12345678-1234-4234-8234-123456789abd"];
  const a2ui = [{ version: "1.0", createSurface: { surfaceId: "assets", catalogId: "urn:superclaw:a2ui:catalog:v1", components: [
    { id: "root", component: "Carousel", children: ["image_0", "image_1", "image_2"] },
    { id: "image_0", component: "Image", url: first, fit: "cover" },
    { id: "image_1", component: "Image", url: second, fit: "cover" },
    { id: "image_2", component: "Image", url: first.toUpperCase(), fit: "cover" },
  ] } }];
  const image_assets = [
    { id: first, asset_type: "IMAGE", original_filename: "a.jpg", mime_type: null, primary_date: null, tags: ["人物", null], llm_summary: null },
    { id: null, asset_type: "IMAGE", original_filename: "orphan.jpg" },
    { id: second, asset_type: "IMAGE", original_filename: "x".repeat(501) },
    { id: "12345678-1234-4234-8234-123456789abe", asset_type: "IMAGE" },
    { id: first.toUpperCase(), asset_type: "IMAGE", original_filename: "duplicate.jpg" },
    { id: second, asset_type: "IMAGE", tags: [null], mime_type: "image/png" },
  ];
  const events: AdapterEvent[] = [];
  const execution = new Execution("ses_root", "msg_input", refs, (event) => { events.push(event); }, (value) => value, "/workspace");
  await execution.ingest({ info: assistant(), parts: [{ id: "prt_ui", type: "tool", sessionID: "ses_root", messageID: "msg_final",
    callID: "call_ui", tool: "sc_ui_carousel", state: { status: "completed", output: "Summary", metadata: { a2ui, image_assets } } }] });
  await execution.delivered(new AbortController().signal);
  const imageAssets = [
    { id: first, asset_type: "IMAGE" as const, original_filename: "a.jpg", tags: ["人物"] },
    { id: second, asset_type: "IMAGE" as const },
  ];
  const completion = events.find((event) => event.type === "tool.call.completed");
  expect(completion).toMatchObject({ a2ui, imageAssets, imageAssetsIssueCount: 5 });
  if (completion?.type !== "tool.call.completed") throw new Error("Missing completion");
  expect(completion.imageAssets).toEqual(imageAssets);
  execution.close();
});
test("asset entries over the limit drop only themselves, and assets without a valid surface are counted as rejected", async () => {
  const ids = Array.from({ length: 21 }, (_, index) => `12345678-1234-4234-8234-${index.toString(16).padStart(12, "0")}`);
  const a2ui = [{ version: "1.0", createSurface: { surfaceId: "many", catalogId: "urn:superclaw:a2ui:catalog:v1", components: [
    { id: "root", component: "Column", children: ids.map((_, index) => `image_${index}`) },
    ...ids.map((url, index) => ({ id: `image_${index}`, component: "Image", url, fit: "cover" })),
  ] } }];
  const image_assets = ids.map((id) => ({ id, asset_type: "IMAGE" }));
  const events: AdapterEvent[] = [];
  const execution = new Execution("ses_root", "msg_input", refs, (event) => { events.push(event); }, (value) => value, "/workspace");
  await execution.ingest({ info: assistant(), parts: [
    { id: "prt_many", type: "tool", sessionID: "ses_root", messageID: "msg_final", callID: "call_many", tool: "sc_ui_carousel",
      state: { status: "completed", output: "Summary", metadata: { a2ui, image_assets } } },
    { id: "prt_bad", type: "tool", sessionID: "ses_root", messageID: "msg_final", callID: "call_bad", tool: "sc_ui_carousel",
      state: { status: "completed", output: "Fallback", metadata: { a2ui: [], image_assets: image_assets.slice(0, 2) } } },
  ] });
  await execution.delivered(new AbortController().signal);
  const completions = events.filter((event) => event.type === "tool.call.completed");
  expect(completions[0]).toMatchObject({ a2ui, imageAssets: image_assets.slice(0, 20), imageAssetsIssueCount: 1 });
  expect(completions[1]).toMatchObject({ status: "ok", output: "Fallback", imageAssetsIssueCount: 2 });
  expect(completions[1]).not.toHaveProperty("a2ui");
  expect(completions[1]).not.toHaveProperty("imageAssets");
  execution.close();
});
test("completed tool snapshots are redacted and forwarded in completion and trace content", async () => {
  const events: AdapterEvent[] = [];
  const execution = new Execution("ses_root", "msg_input", refs, (event) => { events.push(event); }, (value) => value.replaceAll("data-key", "[redacted]"), "/workspace");
  const snapshot = structuredClone(card);
  const title = snapshot[0].createSurface.components.find((item) => item.id === "title");
  if (!title) throw new Error("Expected fixture title");
  Object.assign(title, { text: "Title data-key" });
  await execution.ingest({ info: assistant(), parts: [{ id: "prt_ui", type: "tool", sessionID: "ses_root", messageID: "msg_final",
    callID: "call_ui", tool: "sc_ui_card", state: { status: "completed", output: "Readable summary", metadata: { a2ui: snapshot } } }] });
  await execution.delivered(new AbortController().signal);
  const completed = events.find((event) => event.type === "tool.call.completed");
  expect(completed).toMatchObject({ output: "Readable summary", a2ui: [{ version: "1.0" }] });
  if (completed?.type !== "tool.call.completed") throw new Error("Expected completed tool");
  const a2ui = A2uiSurfaceSchema.parse(completed.a2ui);
  expect(a2ui[0].createSurface.components).toContainEqual({ id: "title", component: "Text", text: "Title [redacted]", variant: "body" });
  expect(events.find((event) => event.type === "trace.part")).toMatchObject({ content: { a2ui } });
  expect(completed).not.toHaveProperty("a2uiIssueCount");
  execution.close();
});

test("Form snapshots agree in native completion, history and trace; private metadata is not published", async () => {
  const events: AdapterEvent[] = [];
  const execution = new Execution("ses_root", "msg_input", refs, (event) => { events.push(event); }, (value) => value, "/workspace");
  const native = { info: assistant(), parts: [{ id: "prt_form", type: "tool", sessionID: "ses_root", messageID: "msg_final",
    callID: "call_form", tool: "sc_ui_vlog", state: { status: "completed", output: "Review this plan",
      metadata: { a2ui: form, private_task: "not-public" } } }] };
  await execution.ingest(native);
  await execution.delivered(new AbortController().signal);
  const completed = events.find((event) => event.type === "tool.call.completed");
  const trace = events.find((event) => event.type === "trace.part");
  const history = historyMessage(native, refs, (value) => value);
  expect(completed).toMatchObject({ output: "Review this plan", a2ui: form });
  expect(trace).toMatchObject({ content: { output: "Review this plan", a2ui: form } });
  expect(history?.content).toContainEqual(expect.objectContaining({ output: "Review this plan", a2ui: form }));
  expect(JSON.stringify({ completed, trace, history })).not.toContain("not-public");
  execution.close();
});

test("an opaque image reference stays unchanged in completion, trace and history", async () => {
  const image = { id: "root", component: "Image", url: " asset:customer-fid-000042 " };
  const a2ui = [{ ...card[0], createSurface: { ...card[0].createSurface, components: [image] } }];
  const events: AdapterEvent[] = [];
  const execution = new Execution("ses_root", "msg_input", refs, (event) => { events.push(event); }, (value) => value, "/workspace");
  const native = { info: assistant(), parts: [{ id: "prt_ui", type: "tool", sessionID: "ses_root", messageID: "msg_final",
    callID: "call_ui", tool: "sc_ui_card", state: { status: "completed", output: "Readable summary", metadata: { a2ui } } }] };
  await execution.ingest(native);
  await execution.delivered(new AbortController().signal);
  expect(events.find((event) => event.type === "tool.call.completed")).toMatchObject({ status: "ok", a2ui });
  expect(events.find((event) => event.type === "trace.part")).toMatchObject({ content: { a2ui } });
  expect(historyMessage(native, refs, (value) => value)?.content).toContainEqual(expect.objectContaining({ a2ui }));
  execution.close();
});

test.each([
  { name: "old two-message protocol", a2ui: [{ version: "v0.9.1", createSurface: {} }, { updateComponents: {} }] },
  { name: "missing root", a2ui: [{ ...card[0], createSurface: { ...card[0].createSurface, components: [{ id: "title", component: "Text", text: "Title" }] } }] },
  { name: "multiple parents", a2ui: [{ ...card[0], createSurface: { ...card[0].createSurface, components: [...card[0].createSurface.components,
    { id: "extra", component: "Card", child: "title" }] } }] },
  { name: "non-string image reference", a2ui: [{ version: "1.0", createSurface: { surfaceId: "invalid-test", catalogId: card[0].createSurface.catalogId,
    components: [{ id: "root", component: "Image", url: 42 }] } }] },
  { name: "Form action referencing a missing field", a2ui: [{ ...form[0], createSurface: { ...form[0].createSurface,
    components: form[0].createSurface.components.map((component) => ({ ...component,
      actions: [{ id: "apply", label: "Apply", mode: "new_turn", fields: ["missing"] }] })) } }] },
  { name: "null snapshot", a2ui: null },
  { name: "deeply nested snapshot", a2ui: JSON.parse("[".repeat(30000) + "]".repeat(30000)) as unknown },
])("$name is dropped without changing output or repeating completion", async ({ a2ui }) => {
  const events: AdapterEvent[] = [];
  const execution = new Execution("ses_root", "msg_input", refs, (event) => { events.push(event); }, (value) => value, "/workspace");
  const native = { info: assistant(), parts: [{ id: "prt_text", type: "text", text: "Other baseline text", sessionID: "ses_root", messageID: "msg_final" },
    { id: "prt_ui", type: "tool", sessionID: "ses_root", messageID: "msg_final",
    callID: "call_ui", tool: "sc_ui_card", state: { status: "completed", output: "Readable summary", metadata: { a2ui } } }] };
  await execution.ingest(native);
  await execution.ingest(native);
  await execution.delivered(new AbortController().signal);
  const completed = events.filter((event) => event.type === "tool.call.completed");
  expect(completed).toHaveLength(1);
  expect(completed[0]).toMatchObject({ output: "Readable summary", a2uiIssueCount: A2uiSurfaceSchema.safeParse(a2ui).error?.issues.length });
  expect(completed[0]).not.toHaveProperty("a2ui");
  const history = historyMessage(native, refs, (value) => value);
  expect(history?.content).toEqual([{ type: "text", text: "Other baseline text", partRef: expect.any(String) },
    { type: "tool", callRef: expect.any(String), tool: "sc_ui_card", status: "ok", output: "Readable summary" }]);
  for (const event of events.filter((event) => event.type === "trace.part")) expect(event.content).not.toHaveProperty("a2ui");
  execution.close();
});

test.each(["running", "error", "completed"])("%s without completed metadata preserves the ordinary tool shape", async (status) => {
  const events: AdapterEvent[] = [];
  const execution = new Execution("ses_root", "msg_input", refs, (event) => { events.push(event); }, (value) => value, "/workspace");
  await execution.ingest({ info: assistant(), parts: [{ id: "prt_ui", type: "tool", sessionID: "ses_root", messageID: "msg_final",
    callID: "call_ui", tool: "sc_ui_card", state: { status, output: "Summary", error: "Failure", metadata: status === "completed" ? {} : { a2ui: card } } }] });
  await execution.delivered(new AbortController().signal);
  for (const event of events) {
    expect(event).not.toHaveProperty("a2ui");
    expect(event).not.toHaveProperty("a2uiIssueCount");
    if (event.type === "trace.part") expect(event.content).not.toHaveProperty("a2ui");
  }
  execution.close();
});
test("GET snapshots, a different input and summaries never satisfy the final SSE barrier", async () => {
  const execution = new Execution("ses_root", "msg_input", refs, () => undefined, (value) => value, "/workspace");
  let observed = false;
  const waiting = execution.finalObserved("msg_final", new AbortController().signal).then(() => { observed = true; });
  await execution.info(assistant());
  await execution.ingest({ info: assistant(), parts: [] });
  await execution.event({ type: "message.updated", properties: { info: assistant("msg_old", "msg_old_input") } });
  await execution.event({ type: "message.updated", properties: { info: assistant("msg_summary", "msg_input", true) } });
  expect(observed).toBe(false);
  await execution.event({ type: "message.updated", properties: { info: assistant() } });
  await waiting;
  expect(observed).toBe(true);
  execution.close();
});
test("a serialized sink may reply to an approval without a recursive sink call or a deadlock", async () => {
  const received: AdapterEvent[] = [];
  let inSink = false;
  let execution!: Execution;
  execution = new Execution("ses_root", "msg_input", refs, async (event) => {
    expect(inSink).toBe(false);
    inSink = true;
    received.push(event);
    if (event.type === "approval.requested") await execution.closeApproval(event.approvalRef, "once");
    inSink = false;
  }, (value) => value, "/workspace");
  await execution.event({ type: "permission.asked", properties: { id: "per_one", sessionID: "ses_root", permission: "bash", patterns: ["echo *"] } });
  await execution.delivered(new AbortController().signal);
  expect(received.map((event) => event.type)).toEqual(["approval.requested", "approval.resolved"]);
  execution.close();
});
test("a blocked event sink has a bounded queue and cannot make overflow look delivered", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const execution = new Execution("ses_root", "msg_input", refs, async () => { calls++; await gate; }, (value) => value, "/workspace");
  for (let n = 0; n < 4200; n++) await execution.event({ type: "permission.asked", properties: { id: `per_${n}`, sessionID: "ses_root", permission: "bash" } });
  expect(execution.sinkError?.code).toBe("event_delivery_failed");
  expect(calls).toBe(1);
  release();
  await execution.delivered(new AbortController().signal);
  expect(calls).toBe(1);
  execution.close();
});
test("a child input is bound by task/SSE order, never by wall-clock time or a GET snapshot", async () => {
  const events: AdapterEvent[] = [];
  const execution = new Execution("ses_root", "msg_input", refs, (event) => { events.push(event); }, (value) => value, "/workspace");
  await execution.register("ses_child", "ses_root", "call_one", false, refs.message("ses_root", "msg_task"));
  const user = { id: "msg_child_input", sessionID: "ses_child", role: "user", time: { created: -100 } };
  await execution.info(user);
  expect(execution.eligibleMessage("ses_child", "msg_child_input")).toBe(false);
  await execution.info({ id: "msg_old", sessionID: "ses_child", role: "assistant", parentID: "msg_old_input", time: { created: Number.MAX_SAFE_INTEGER } });
  expect(execution.eligibleMessage("ses_child", "msg_old")).toBe(false);
  await execution.event({ type: "message.updated", properties: { info: user } });
  await execution.info({ id: "msg_current", sessionID: "ses_child", role: "assistant", parentID: user.id, time: { created: -99 } });
  expect(execution.eligibleMessage("ses_child", "msg_current")).toBe(true);
  expect(execution.usage.correlations.some((item) => item.scope === "input" && item.id === user.id)).toBe(true);
  await expect(execution.register("ses_child", "ses_root", "concurrent_call", false, refs.message("ses_root", "msg_task"))).rejects.toMatchObject({ code: "protocol_error" });
  await execution.delivered(new AbortController().signal);
  expect(events.filter((event) => event.type === "subagent.started")).toHaveLength(1);
  execution.close();
});

test("reusing a child after its input is bound emits a new call-level association", async () => {
  const events: AdapterEvent[] = [];
  const execution = new Execution("ses_root", "msg_input", refs, (event) => { events.push(event); }, (value) => value, "/workspace");
  const owner = refs.message("ses_root", "msg_owner");
  await execution.register("ses_child", "ses_root", "first-call", true, owner);
  await execution.event({ type: "message.updated", properties: { info: {
    id: "msg_first", sessionID: "ses_child", role: "user", time: { created: 1 },
  } } });
  await execution.register("ses_child", "ses_root", "second-call", false, owner);
  await execution.event({ type: "message.updated", properties: { info: {
    id: "msg_second", sessionID: "ses_child", role: "user", time: { created: 2 },
  } } });
  await execution.delivered(new AbortController().signal);
  expect(events.filter((value) => value.type === "trace.delegation").map((value) => value.type === "trace.delegation" && value.callRef))
    .toEqual(["first-call", "second-call"]);
  execution.close();
});
test("text written before a tool call completes, fully redacted, as soon as the tool part appears, even if its native end comes later", async () => {
  const events: AdapterEvent[] = [];
  // Like the Adapter's streaming redaction: hold back a tail until the text is final.
  const redact = (value: string, final = true) => (final ? value : value.slice(0, Math.max(0, value.length - 16))).replaceAll("secret", "[redacted]");
  const execution = new Execution("ses_root", "msg_input", refs, (event) => { events.push(event); }, redact, "/workspace");
  const info = { id: "msg_ask", sessionID: "ses_root", parentID: "msg_input", role: "assistant", time: { created: 1 } };
  const lead = { id: "prt_lead", type: "text", sessionID: "ses_root", messageID: "msg_ask", text: "You chose secret.", time: { start: 1 } };
  const ask = { id: "prt_ask", type: "tool", sessionID: "ses_root", messageID: "msg_ask", callID: "call_ask", tool: "question" };
  await execution.event({ type: "message.updated", properties: { info } });
  await execution.event({ type: "message.part.updated", properties: { part: lead } });
  // The model is still generating the tool's input.
  await execution.event({ type: "message.part.updated", properties: { part: { ...ask, state: { status: "pending", input: {} } } } });
  await Bun.sleep(1); // let queued delivery drain
  expect(events.filter((event) => event.type.startsWith("assistant.text.")).at(-1)).toMatchObject({ type: "assistant.text.completed", text: "You chose [redacted]." });
  await execution.event({ type: "message.part.updated", properties: { part: { ...ask, state: { status: "running", input: {} } } } });
  await execution.event({ type: "message.part.updated", properties: { part: { ...lead, time: { start: 1, end: 2 } } } });
  await execution.delivered(new AbortController().signal);
  execution.close();
  const order = events.filter((event) => event.type.startsWith("assistant.text.") || event.type === "tool.call.started").map((event) => event.type);
  expect(order.slice(-2)).toEqual(["assistant.text.completed", "tool.call.started"]);
  expect(order.filter((type) => type === "assistant.text.completed")).toHaveLength(1);
  const streamed = events.flatMap((event) => event.type === "assistant.text.delta" ? [event.text] : []).join("");
  expect(streamed).toBe("You chose [redacted].");
  expect(events.find((event) => event.type === "assistant.text.completed")).toMatchObject({ text: "You chose [redacted]." });
});

test("a tool part first streamed as pending gets one tool.call.preparing before its start; other first sightings get none", async () => {
  const events: AdapterEvent[] = [];
  const execution = new Execution("ses_root", "msg_input", refs, (event) => { events.push(event); }, (value) => value, "/workspace");
  const info = { id: "msg_tools", sessionID: "ses_root", parentID: "msg_input", role: "assistant", time: { created: 1 } };
  const tool = (call: string, status: string, name = "bash") => ({ part: { id: `prt_${call}`, type: "tool", sessionID: "ses_root",
    messageID: "msg_tools", callID: call, tool: name, state: { status, input: {} } } });
  await execution.event({ type: "message.updated", properties: { info } });
  // Generated input first, then executed: one preparing, before the start, however often pending repeats.
  await execution.event({ type: "message.part.updated", properties: tool("call_prepared", "pending") });
  await execution.event({ type: "message.part.updated", properties: tool("call_prepared", "pending") });
  await execution.event({ type: "message.part.updated", properties: tool("call_prepared", "running") });
  // First seen running: no preparing.
  await execution.event({ type: "message.part.updated", properties: tool("call_running", "running") });
  // Read by a GET reconciliation while pending, then streamed: no preparing, the GET part is not "seen".
  await execution.ingest({ info, parts: [tool("call_reconciled", "pending").part] });
  await execution.event({ type: "message.part.updated", properties: tool("call_reconciled", "running") });
  // Repaired to the pin's non-public `invalid` tool: preparing only, never started.
  await execution.event({ type: "message.part.updated", properties: tool("call_invalid", "pending", "Read") });
  await execution.event({ type: "message.part.updated", properties: tool("call_invalid", "error", "invalid") });
  await execution.delivered(new AbortController().signal);
  execution.close();
  const call = (id: string) => refs.call("ses_root", `msg_tools:${id}`);
  const tools = events.flatMap((event) => event.type === "tool.call.preparing" || event.type === "tool.call.started" ? [[event.type, event.callRef]] : []);
  expect(tools).toEqual([
    ["tool.call.preparing", call("call_prepared")], ["tool.call.started", call("call_prepared")],
    ["tool.call.started", call("call_running")], ["tool.call.started", call("call_reconciled")],
    ["tool.call.preparing", call("call_invalid")],
  ]);
  expect(events.find((event) => event.type === "tool.call.preparing")).toEqual({ type: "tool.call.preparing", agentRef: refs.agent("ses_root"), callRef: call("call_prepared"), tool: "bash" });
});

test("a delegated session's text streams as subagent.text.delta, redacted like root text, and never as the reply's deltas", async () => {
  const events: AdapterEvent[] = [];
  // Like the Adapter's streaming redaction: hold back a tail, and never cut through a secret.
  const redact = (value: string, final = true) => {
    let end = final ? value.length : Math.max(0, value.length - 5);
    const at = value.lastIndexOf("secret", end);
    if (at >= 0 && at < end && at + "secret".length > end) end = at;
    return value.slice(0, end).replaceAll("secret", "[redacted]");
  };
  const execution = new Execution("ses_root", "msg_input", refs, (event) => { events.push(event); }, redact, "/workspace");
  await execution.register("ses_child", "ses_root", "call_task", false, refs.message("ses_root", "msg_task"));
  await execution.event({ type: "message.updated", properties: { info: { id: "msg_child_input", sessionID: "ses_child", role: "user", time: { created: 1 } } } });
  await execution.event({ type: "message.updated", properties: { info: { id: "msg_child", sessionID: "ses_child", parentID: "msg_child_input", role: "assistant", time: { created: 2 } } } });
  const part = { id: "prt_child", type: "text", sessionID: "ses_child", messageID: "msg_child", text: "", time: { start: 1 } };
  await execution.event({ type: "message.part.updated", properties: { part } });
  for (const delta of ["Found the ", "secret", " forecast: sunny"]) {
    await execution.event({ type: "message.part.delta", properties: { sessionID: "ses_child", messageID: "msg_child", partID: "prt_child", field: "text", delta } });
  }
  await execution.event({ type: "message.part.updated", properties: { part: { ...part, text: "Found the secret forecast: sunny", time: { start: 1, end: 2 } } } });
  await execution.delivered(new AbortController().signal);
  execution.close();
  const deltas = events.flatMap((event) => event.type === "subagent.text.delta" ? [event] : []);
  const completed = events.find((event) => event.type === "subagent.text.completed");
  expect(deltas.length).toBeGreaterThan(1);
  expect(completed).toMatchObject({ agentRef: refs.agent("ses_child"), text: "Found the [redacted] forecast: sunny" });
  expect(deltas.map((event) => event.text).join("")).toBe("Found the [redacted] forecast: sunny");
  for (const delta of deltas) expect(delta).toMatchObject({ agentRef: refs.agent("ses_child"), messageRef: refs.message("ses_child", "msg_child"), partRef: refs.part("ses_child", "prt_child") });
  expect(events.findLastIndex((event) => event.type === "subagent.text.delta")).toBeLessThan(events.indexOf(completed!));
  expect(events.some((event) => event.type === "assistant.text.delta" || event.type === "assistant.text.completed")).toBe(false);
});
