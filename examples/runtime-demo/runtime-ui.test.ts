// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";

const html = await Bun.file(new URL("./runtime-ui.html", import.meta.url)).text();

test("Runtime demo retries only explicit Runtime admission failures with a usable delay", async () => {
  const start = html.indexOf("  async function api(");
  const end = html.indexOf("  async function showBackendVersion(", start);
  const calls: unknown[] = [], delays: number[] = [];
  let status = 429, code = "rate_limited", header = "1", failures = 1;
  const { api } = runInNewContext(`${html.slice(start, end)}\n({ api })`, {
    state: { token: "test" },
    setTimeout: (resolve: () => void, ms: number) => { delays.push(ms); resolve(); },
    fetch: async (_path: string, init: RequestInit) => {
      calls.push(init.body);
      if (failures-- <= 0) return Response.json({ uploaded: true });
      return Response.json({ type: `urn:superclaw:${code}` }, { status, headers: { "retry-after": header } });
    },
  });
  const body = new File(["a"], "a.txt");
  const post = { method: "POST", body };
  expect(await api("/upload", post, true)).toEqual({ uploaded: true });
  expect(calls).toEqual([body, body]);
  expect(delays).toEqual([1000]);
  for (const scenario of [
    { status: 429, code: "upstream_rate_limited", header: "1", enabled: true, limits: 0 },
    { status: 429, code: "rate_limited", header: "", enabled: true, limits: 0 },
    { status: 429, code: "rate_limited", header: "60", enabled: true, limits: 0 },
    { status: 429, code: "rate_limited", header: "1", enabled: false, limits: 0 },
    { status: 503, code: "not_ready", header: "1", enabled: true, limits: 0 },
    { status: 429, code: "rate_limited", header: "1", enabled: true, limits: 2 },
  ]) {
    ({ status, code, header } = scenario); failures = 10; calls.length = delays.length = 0;
    await expect(api("/upload", post, scenario.enabled)).rejects.toMatchObject({ status, code });
    expect(delays).toEqual(Array(scenario.limits).fill(1000));
    expect(calls).toHaveLength(1 + scenario.limits);
  }
});

test.each([
  { version: `2.1.0+g.${"a".repeat(40)}.dirty`, fails: false },
  { version: "2.1.0+source.unbuilt", fails: false },
  { version: "", fails: true },
])("Runtime demo displays the full backend version or an unavailable state: %j", async ({ version, fails }) => {
  const start = html.indexOf("  async function showBackendVersion()");
  const end = html.indexOf("\n  }", start) + "\n  }".length;
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const element = { textContent: "Backend version: loading…" };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ showBackendVersion })`, {
    api: async (path: string) => {
      expect(path).toBe("/v1/info");
      if (fails) throw new Error("unavailable");
      return { version };
    },
    $: (id: string) => { expect(id).toBe("backendVersion"); return element; },
  }) as { showBackendVersion: () => Promise<void> };

  await ui.showBackendVersion();
  expect(element.textContent).toBe(fails ? "Backend version unavailable" : `Backend ${version}`);
});

// renderMessages builds a fragment and swaps it into the list in one replaceChildren call.
const createDocumentFragment = () => ({ nodes: [] as unknown[], append(...items: unknown[]) { this.nodes.push(...items); } });
type Fragment = { nodes: unknown[] };

test("Runtime demo renders stored tool output as text, not HTML", () => {
  const start = html.indexOf("  function renderMessages()");
  const end = html.indexOf("  function updateControls()", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);

  const nodes: { tag: string; textContent: string; children: unknown[]; append: (...items: unknown[]) => void }[] = [];
  const createElement = (tag: string) => {
    const node = { tag, textContent: "", children: [] as unknown[], append(...items: unknown[]) { this.children.push(...items); } };
    nodes.push(node);
    return node;
  };
  const area = { children: [] as unknown[], scrollTop: 0, scrollHeight: 0,
    replaceChildren(...lists: Fragment[]) { this.children = lists.flatMap((list) => list.nodes); } };
  const state = { messages: [{ role: "tool", tool: "bash", status: "ok", output: "<script>unsafe()</script>" }] };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ renderMessages })`, {
    state, $: () => area, document: { createElement, createDocumentFragment },
  }) as { renderMessages: () => void };

  ui.renderMessages();
  expect(nodes.find((node) => node.tag === "details")).toBeDefined();
  expect(nodes.find((node) => node.tag === "summary")?.textContent).toBe("bash · Done");
  expect(nodes.find((node) => node.tag === "pre")?.textContent).toBe("<script>unsafe()</script>");
});

test("Runtime demo separates attachment names with English punctuation", () => {
  const start = html.indexOf("  function renderMessages()");
  const end = html.indexOf("  function updateControls()", start);
  const nodes: { className: string; textContent: string; append: (...items: unknown[]) => void }[] = [];
  const createElement = () => {
    const node = { className: "", textContent: "", append() {} };
    nodes.push(node);
    return node;
  };
  const state = { messages: [{ role: "user", text: "hi", attachments: [{ path: "a.md" }, { path: "b.md" }] }] };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ renderMessages })`, {
    state, $: () => ({ replaceChildren() {}, append() {}, scrollTop: 0, scrollHeight: 0 }), document: { createElement, createDocumentFragment },
  }) as { renderMessages: () => void };

  ui.renderMessages();
  expect(nodes.find((node) => node.className === "attached")?.textContent).toBe("📎 a.md, b.md");
});

test("Runtime demo shows streamed reasoning as text, collapsed when done, before its message's history items", () => {
  const start = html.indexOf("  function renderMessages()");
  const end = html.indexOf("  function updateControls()", start);
  const handler = html.slice(html.indexOf("  // reasoning.delta appends"), html.indexOf("  function subagentGroup("));
  expect(start).toBeGreaterThanOrEqual(0);
  expect(handler).toContain("function reasoningEvent(");
  const render = `${html.slice(start, end)}\n${handler}`;
  type Node = { tag: string; className: string; textContent: string; open?: boolean; children: Node[]; append: (...items: Node[]) => void };
  const createElement = (tag: string): Node => ({ tag, className: "", textContent: "", children: [], append(...items) { this.children.push(...items); } });
  const fragment = (): Node => createElement("#fragment");
  const area = { children: [] as Node[], scrollTop: 0, scrollHeight: 0,
    replaceChildren(...lists: Node[]) { this.children = lists.flatMap((list) => list.children); } };
  // The page already holds a finished turn's history; its reasoning streamed earlier on this page.
  const state = { threadId: "t", messages: [{ role: "user", text: "hi", turn_id: "turn", message_id: "u1" },
    { role: "assistant", text: "answer", turn_id: "turn", message_id: "m1" }], reasoning: new Map(), turns: new Map() };
  const active = { id: "turn2", threadId: "t", done: false, items: [] as unknown[], reply: {} };
  const ui = runInNewContext(`${render}\n({ renderMessages, reasoningEvent })`, {
    state, $: () => area, document: { createElement, createDocumentFragment: fragment },
    insertLive: (_active: unknown, card: unknown) => { active.items.push(card); },
    scheduleRender: () => {}, setTimeout: () => 1, showTurnUsage: async () => {}, turnUsage: new Map(),
  }) as { renderMessages: () => void; reasoningEvent: (active: unknown, type: string, event: unknown) => void };

  ui.reasoningEvent(active, "reasoning.delta", { message_id: "m1", part_id: "p1", text: "<b>step " });
  ui.reasoningEvent(active, "reasoning.delta", { message_id: "m1", part_id: "p1", text: "one</b>" });
  const card = state.reasoning.get("p1");
  expect(card).toMatchObject({ role: "reasoning", text: "<b>step one</b>", done: false, open: true });
  ui.reasoningEvent(active, "reasoning.completed", { message_id: "m1", part_id: "p1", text: "<b>step one</b>" });
  expect(card).toMatchObject({ done: true, open: false });
  expect(active.items).toEqual([card]);

  ui.renderMessages();
  const rows = area.children;
  expect(rows.map((row) => row.className)).toEqual(["message user", "message reasoning", "message assistant"]);
  const flat = (node: Node): Node[] => [node, ...(node.children ?? []).flatMap(flat)];
  const nodes = flat(rows[1]!);
  expect(nodes.find((node) => node.tag === "details")?.open).toBe(false);
  expect(nodes.find((node) => node.tag === "summary")?.textContent).toBe("Reasoning · 15 chars");
  expect(nodes.find((node) => node.tag === "pre")?.textContent).toBe("<b>step one</b>");
});

test("Runtime demo page script is syntactically valid", () => {
  const script = html.slice(html.indexOf("<script>") + "<script>".length, html.lastIndexOf("</script>"));
  expect(() => new Function(script)).not.toThrow();
});

test("Runtime demo opens a thread, restoring its last model, without depending on removed inline trajectory state", async () => {
  const start = html.indexOf("  function renderApprovals()");
  const end = html.indexOf("  function newThread()", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const approvals = { items: [] as unknown[], classList: { toggle: () => {} }, replaceChildren() { this.items = []; } };
  const state = { threadId: null as string | null, selection: 0, messages: [] as unknown[], turns: new Map(), readyModels: ["local-model", "cloud-model"] };
  const saved: Record<string, string> = {};
  let refresh = () => {};
  const chosen: string[] = [];
  const items = [{ role: "assistant", text: "a", model: { provider_id: "llmrouter", model_id: "local-model" } },
    { role: "user", text: "hello" }, { role: "assistant", text: "b", model: null }];
  const ui = runInNewContext(`${html.slice(start, end)}\n({ selectThread, renderApprovals })`, {
    state, $: () => approvals, window: { innerWidth: 1200 }, renderMessages: () => {}, updateControls: () => refresh(),
    api: async () => ({ items, next_cursor: null }), chooseModel: (alias: string) => chosen.push(alias), savedModel: (id = "") => saved[id] ?? "",
    base: "/v1/workspaces/default", resumeTurn: async () => {}, notify: () => {},
  }) as { selectThread: (id: string) => Promise<void>; renderApprovals: () => void };
  refresh = ui.renderApprovals;
  await ui.selectThread("thread-1");
  expect(state.threadId).toBe("thread-1");
  expect(state.messages).toEqual(items);
  expect(chosen).toEqual(["local-model"]);
  items[0] = { role: "assistant", text: "a", model: { provider_id: "llmrouter", model_id: "retired-model" } };
  await ui.selectThread("thread-2");
  expect(chosen).toEqual(["local-model"]); // a model that is no longer ready must not clear the current choice
  saved["thread-3"] = "cloud-model"; // the thread's own choice wins over its history and over other threads' choices
  saved[""] = "local-model";
  items[0] = { role: "assistant", text: "a", model: { provider_id: "llmrouter", model_id: "local-model" } };
  await ui.selectThread("thread-3");
  expect(chosen).toEqual(["local-model", "cloud-model"]);
  items[0] = { role: "assistant", text: "a", model: null };
  await ui.selectThread("thread-4"); // no own choice and no history model: falls back to the last global choice
  expect(chosen.at(-1)).toBe("local-model");
});

test("Runtime demo sends the chosen model with every turn and sends nothing until one is chosen", async () => {
  const start = html.indexOf("  async function submit(event)");
  const end = html.indexOf("  async function cancelTurn()", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const bodies: unknown[] = [];
  const notices: string[] = [];
  const remembered: string[][] = [];
  const prompt = { value: "", focus: () => {} };
  const state = { model: "", busy: false, turns: new Map<string, unknown>(), threadId: "t1" as string | null, selection: 0, attachments: [] as string[], messages: [] as unknown[] };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ submit })`, {
    state, $: () => prompt, crypto: { randomUUID: () => "key" }, notify: (message: string) => notices.push(message),
    json: (method: string, value: unknown) => ({ method, body: value }),
    api: async (_path: string, init: { body: unknown }) => { bodies.push(init.body); return { id: "turn-1", thread_id: "t1" }; },
    renderMessages: () => {}, updateControls: () => {}, renderAttachments: () => {}, loadThreads: async () => {},
    watchTurn: async () => {},
    rememberModel: (alias: string, threadId: string) => remembered.push([alias, threadId]),
  }) as { submit: (event: { preventDefault: () => void }) => Promise<void> };
  const event = { preventDefault: () => {} };
  prompt.value = "hi";
  await ui.submit(event);
  expect(bodies).toEqual([]);
  expect(notices).toEqual(["Choose a model for this message first"]);
  expect(prompt.value).toBe("hi");
  state.model = "cloud-model";
  await ui.submit(event);
  expect(bodies).toEqual([{ input: [{ type: "text", text: "hi" }], model: "cloud-model", thread_id: "t1" }]);
  expect(remembered).toEqual([["cloud-model", "t1"]]); // the accepted turn's thread keeps the model it was sent with
});

const composerCases = ["", " \t\n", "what is in the image?"].flatMap((text) =>
  [[], ["photo.png"]].map((paths) => ({ text, paths, sends: Boolean(text.trim() || paths.length) })),
);

test.each(composerCases)("Runtime demo submits text=$text with attachments=$paths: $sends", async ({ text, paths, sends }) => {
  const start = html.indexOf("  async function submit(event)");
  const end = html.indexOf("  async function cancelTurn()", start);
  const prompt = { value: text, focus() {} };
  const state = { model: "cloud-model", attachments: [...paths], busy: false, turns: new Map(), threadId: null, messages: [], selection: 0 };
  const requests: unknown[] = [];
  const ui = runInNewContext(`${html.slice(start, end)}\n({ submit })`, {
    state, $: (id: string) => id === "prompt" ? prompt : { disabled: true }, crypto,
    json: (_method: string, body: unknown) => body,
    api: async (_path: string, body: unknown) => { requests.push(body); return { id: "turn", thread_id: "thread" }; },
    updateControls() {}, renderMessages() {}, renderAttachments() {}, rememberModel() {}, loadThreads() {}, watchTurn() {},
  }) as { submit(event: { preventDefault(): void }): Promise<boolean> };
  expect(await ui.submit({ preventDefault() {} })).toBe(sends);
  expect(requests).toEqual(sends ? [{ model: "cloud-model", input: [{ type: "text", text: text.trim() }],
    ...(paths.length ? { attachments: paths.map((path) => ({ path })) } : {}),
  }] : []);
});

test("Runtime demo sends to another thread while one thread's turn is running, but not to the busy thread", async () => {
  const start = html.indexOf("  async function submit(event)");
  const end = html.indexOf("  async function cancelTurn()", start);
  const sent: unknown[] = [];
  const prompt = { value: "", focus: () => {} };
  const running = { id: "turn-1", threadId: "t1" };
  const state = { model: "cloud-model", busy: false, turns: new Map<string, unknown>([["t1", running]]), threadId: "t1" as string | null,
    selection: 0, attachments: [] as string[], messages: [] as unknown[] };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ submit })`, {
    state, $: () => prompt, crypto: { randomUUID: () => "key" }, notify: () => {}, json: (method: string, value: unknown) => ({ method, body: value }),
    api: async (_path: string, init: { body: { thread_id: string } }) => { sent.push(init.body); return { id: "turn-2", thread_id: init.body.thread_id }; },
    renderMessages: () => {}, updateControls: () => {}, renderAttachments: () => {}, loadThreads: async () => {}, watchTurn: async () => {}, rememberModel: () => {},
  }) as { submit: (event: { preventDefault: () => void }) => Promise<void> };
  const event = { preventDefault: () => {} };
  prompt.value = "again";
  await ui.submit(event);
  expect(sent).toEqual([]);
  state.threadId = "t2";
  await ui.submit(event);
  expect(sent).toEqual([{ input: [{ type: "text", text: "again" }], model: "cloud-model", thread_id: "t2" }]);
  expect(state.turns.get("t1")).toBe(running);
  expect(state.turns.get("t2")).toMatchObject({ id: "turn-2", threadId: "t2" });
});

test("Runtime demo opens the trajectory in a dialog and links back to the linked thread on return", () => {
  const start = html.indexOf("  // The trajectory viewer opens in a dialog");
  const end = html.indexOf("  // After a reload, reattach", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const ui = runInNewContext(`${html.slice(start, end)}\n({ trajectoryUrl, linkedThread })`, {
    URLSearchParams,
  }) as { trajectoryUrl: (thread: string | null) => string; linkedThread: (search: string, threads: { id: string }[]) => string | null };
  expect(ui.trajectoryUrl(null)).toBe("/runtime-trajectory.html");
  expect(ui.trajectoryUrl("thread & 2")).toBe("/runtime-trajectory.html?thread_id=thread+%26+2");
  expect(html).not.toContain('target="_blank" rel="noopener noreferrer">Trajectory');
  expect(html.indexOf('id="memory"')).toBeLessThan(html.indexOf('id="trajectory"'));
  const threads = [{ id: "thread-1" }, { id: "thread & 2" }];
  expect(ui.linkedThread("?thread_id=thread+%26+2", threads)).toBe("thread & 2");
  expect(ui.linkedThread("?thread_id=deleted", threads)).toBeNull();
  expect(ui.linkedThread("", threads)).toBeNull();
});

test("Runtime demo shows streamed text parts and tool cards in event order before the status bubble", () => {
  const start = html.indexOf("  function subagentMeta(");
  const end = html.indexOf("  async function finishTurn(", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);

  let renders = 0;
  const frames: (() => void)[] = [];
  const reply = { role: "assistant", text: "thinking", meta: "" };
  const state = { threadId: "t1", messages: [{ role: "user", text: "hi" }, reply] as object[] };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ textEvent, toolEvent })`, {
    state, renderMessages: () => { renders++; }, requestAnimationFrame: (callback: () => void) => frames.push(callback),
  }) as { textEvent: (active: object, type: string, event: object) => void; toolEvent: (active: object, type: string, event: object) => void };
  const active = { threadId: "t1", done: false, tools: new Map(), parts: new Map(), items: [] as object[], subagents: new Map(), reply };
  const part = (id: string, text: string) => ({ message_id: "m", part_id: id, text });
  const call = { tool: "read", tool_call_id: "c1", agent_ref: "root" };
  const shown = () => state.messages.map((message) => ({ ...message }));

  ui.textEvent(active, "message.delta", part("a", "Let me "));
  ui.textEvent(active, "message.delta", part("a", "look"));
  expect(frames).toHaveLength(1);
  frames[0]!();
  expect(renders).toBe(1);
  expect(reply.text).toBe("");

  ui.toolEvent(active, "tool.started", call);
  ui.toolEvent(active, "tool.finished", { ...call, status: "ok", output: "<b>file</b>" });
  ui.textEvent(active, "message.delta", part("b", "Done"));
  ui.textEvent(active, "message.completed", part("a", "Let me look."));

  expect(shown()).toEqual([
    { role: "user", text: "hi" },
    { role: "assistant", text: "Let me look.", message_id: "m", sources: undefined, usage_turn: undefined },
    { role: "tool", tool: "read", tool_call_id: "c1", status: "ok", output: "<b>file</b>", open: false },
    { role: "assistant", text: "Done", message_id: "m", sources: undefined, usage_turn: undefined },
    reply,
  ]);
  expect(active.items).toHaveLength(3);
  expect(reply.meta).toContain("read finished");

  ui.toolEvent(active, "tool.finished", { tool: "bash", tool_call_id: "c2", agent_ref: "root", status: "error", output: "boom" });
  expect(state.messages.at(-2)).toMatchObject({ role: "tool", tool: "bash", status: "error", output: "boom" });

  const before = state.messages.length;
  ui.textEvent(active, "message.delta", { message_id: "m", text: "malformed" });
  ui.toolEvent(active, "tool.started", { tool: "read" });
  active.done = true;
  ui.textEvent(active, "message.delta", part("a", "ignored"));
  ui.toolEvent(active, "tool.started", { tool: "late", tool_call_id: "c3", agent_ref: "root" });
  expect(state.messages).toHaveLength(before);
});

test("Runtime demo keeps the chat's context usage and compaction count in the composer, live and after turns end", () => {
  const start = html.indexOf("  function turnContext(");
  const end = html.indexOf("  async function replayContext(", start);
  const renderStart = html.indexOf("  function renderContext(");
  const renderEnd = html.indexOf("  function renderApprovals(", renderStart);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(renderStart).toBeGreaterThan(end);
  const element = () => {
    const node = { textContent: "", title: "", classes: new Set<string>(), props: new Map<string, string>(),
      classList: { toggle: (name: string, on: boolean) => { if (on) node.classes.add(name); else node.classes.delete(name); } },
      style: { setProperty: (name: string, value: string) => { node.props.set(name, value); } } };
    return node;
  };
  const nodes = new Map<string, ReturnType<typeof element>>();
  const $ = (id: string) => { if (!nodes.has(id)) nodes.set(id, element()); return nodes.get(id)!; }; // Created on first use.
  const state = { threadId: "t1" as string | null, turns: new Map<string, object>(), contexts: new Map<string, object>() };
  const ui = runInNewContext(`${html.slice(start, end)}${html.slice(renderStart, renderEnd)}\n({ turnContext, contextEvent, foldContext, renderContext })`, { state, $ }) as {
    turnContext: () => object; contextEvent: (active: object, type: string, event: object) => void;
    foldContext: (active: object) => void; renderContext: () => void };
  const text = () => $("contextText").textContent;
  state.contexts.set("t1", { used: null, usable: null, stale: false, count: 0, loading: false, dirty: false, turnIds: [] });
  const first = { id: "turn1", threadId: "t1", done: false, context: ui.turnContext() };
  state.turns.set("t1", first);
  ui.renderContext();
  expect([text(), $("contextStatus").classes.has("hidden"), $("composerHint").classes.has("hidden")]).toEqual(["Context unknown · 0 compactions", false, true]);

  ui.contextEvent(first, "context.usage", { agent_ref: "root", used_tokens: 1234, usable_tokens: 2000 });
  expect(text()).toBe("61.7% · 1,234 / 2,000 · 0 compactions");
  expect($("contextStatus").props.get("--context")).toBe("61.7%");
  ui.contextEvent(first, "subagent.started", { agent_ref: "child", parent_agent_ref: "root" });
  ui.contextEvent(first, "context.compaction", { agent_ref: "child", phase: "completed" });
  ui.contextEvent(first, "context.usage", { agent_ref: "child", used_tokens: 10, usable_tokens: 2000 });
  ui.contextEvent(first, "context.compaction", { agent_ref: "root", phase: "started" });
  expect(text()).toBe("61.7% · 1,234 / 2,000 · 0 compactions · Compacting…");
  ui.contextEvent(first, "context.compaction", { agent_ref: "root", phase: "completed" });
  expect(text()).toBe("61.7% · 1,234 / 2,000 · 1 compaction · awaiting update");
  ui.contextEvent(first, "context.usage", { agent_ref: "root", used_tokens: -1, usable_tokens: 2000 });
  expect(text()).toBe("61.7% · 1,234 / 2,000 · 1 compaction · awaiting update");

  // The turn ends: the value stays, dimmed, and the next turn adds to the chat's count.
  ui.foldContext(first); first.done = true; state.turns.delete("t1");
  ui.renderContext();
  expect([text(), $("contextStatus").classes.has("idle")]).toEqual(["61.7% · 1,234 / 2,000 · 1 compaction · awaiting update", true]);
  const second = { id: "turn2", threadId: "t1", done: false, context: ui.turnContext() };
  state.turns.set("t1", second);
  ui.contextEvent(second, "context.compaction", { agent_ref: "root", phase: "completed" });
  ui.contextEvent(second, "context.usage", { agent_ref: "root", used_tokens: 2200, usable_tokens: 2000 });
  expect([text(), $("contextStatus").props.get("--context"), $("contextStatus").classes.has("full")]).toEqual(["110.0% · 2,200 / 2,000 · 2 compactions", "100%", true]);

  // A chat whose earlier turns could not be replayed has an unknown count; a new chat shows the input hint instead.
  state.contexts.set("t2", { used: 500, usable: 2000, stale: false, count: null, loading: false, dirty: false, turnIds: ["old"] });
  state.threadId = "t2"; ui.renderContext();
  expect(text()).toBe("25.0% · 500 / 2,000 · ? compactions");
  state.threadId = null; ui.renderContext();
  expect([$("contextStatus").classes.has("hidden"), $("composerHint").classes.has("hidden")]).toEqual([true, false]);
});

test("Runtime demo shows activity events: tool preparation and heartbeat on one card, and sub-agent text as it streams", () => {
  const start = html.indexOf("  function subagentMeta(");
  const end = html.indexOf("  async function finishTurn(", start);
  const reply = { role: "assistant", text: "thinking", meta: "" };
  const state = { threadId: "t1", messages: [{ role: "user", text: "hi" }, reply] as object[] };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ toolEvent, subagentStarted, subagentText })`, {
    state, renderMessages: () => {}, requestAnimationFrame: () => {},
  }) as Record<"toolEvent" | "subagentText", (active: object, type: string, event: object) => void> & { subagentStarted: (active: object, event: object) => void };
  const active = { threadId: "t1", done: false, tools: new Map(), parts: new Map(), items: [] as object[], subagents: new Map(), reply };
  const call = { tool: "sc_search_web", tool_call_id: "c1", agent_ref: "root" };

  ui.toolEvent(active, "tool.preparing", call);
  const card = state.messages.at(-2);
  expect(card).toMatchObject({ role: "tool", tool: "sc_search_web", status: "preparing" });
  ui.toolEvent(active, "tool.progress", { ...call, elapsed_ms: 5000 }); // a heartbeat before the start is ignored
  expect(card).not.toHaveProperty("elapsed_ms");
  ui.toolEvent(active, "tool.started", { ...call, input: {} });
  ui.toolEvent(active, "tool.preparing", call); // a repeat never resets a started call
  ui.toolEvent(active, "tool.progress", { ...call, elapsed_ms: 10000 });
  expect(card).toMatchObject({ status: "running", elapsed_ms: 10000 });
  expect(reply.meta).toContain("Tools running: sc_search_web");
  ui.toolEvent(active, "tool.finished", { ...call, status: "ok", output: "found" });
  ui.toolEvent(active, "tool.progress", { ...call, elapsed_ms: 15000 });
  expect(card).toMatchObject({ status: "ok", output: "found", elapsed_ms: 10000 });
  expect(state.messages.filter((message) => (message as { role: string }).role === "tool")).toHaveLength(1);

  ui.subagentStarted(active, { agent_ref: "child", parent_agent_ref: "root" });
  const text = (value: string) => ({ agent_ref: "child", message_id: "m", part_id: "p", text: value });
  ui.subagentText(active, "subagent.text.delta", text("Sunny "));
  ui.subagentText(active, "subagent.text.delta", text("today"));
  const group = active.subagents.get("child");
  expect(group).toMatchObject({ text: "Sunny today", status: "running" });
  ui.subagentText(active, "subagent.text.completed", text("Sunny today."));
  expect(group).toMatchObject({ text: "Sunny today.", status: "done" });
  // Sub-agent text never becomes the reply.
  expect(reply.text).toBe("");
});

test("Runtime demo drops a preparing tool card that never starts once a later call of the same agent starts", () => {
  const start = html.indexOf("  function subagentMeta(");
  const end = html.indexOf("  async function finishTurn(", start);
  const reply = { role: "assistant", text: "thinking", meta: "" };
  const state = { threadId: "t1", messages: [{ role: "user", text: "hi" }, reply] as object[] };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ toolEvent })`, {
    state, renderMessages: () => {}, requestAnimationFrame: () => {},
  }) as { toolEvent: (active: object, type: string, event: object) => void };
  const active = { threadId: "t1", done: false, tools: new Map(), parts: new Map(), items: [] as object[], subagents: new Map(), reply };
  const tools = () => state.messages.flatMap((message) => (message as { role: string }).role === "tool" ? [message as { tool_call_id: string; status: string }] : []);

  // The model wrote an input the runtime could not parse ("bad" never starts), then retried as "good".
  ui.toolEvent(active, "tool.preparing", { tool: "Read", tool_call_id: "bad", agent_ref: "root" });
  ui.toolEvent(active, "tool.preparing", { tool: "read", tool_call_id: "other-agent", agent_ref: "child" });
  ui.toolEvent(active, "tool.preparing", { tool: "read", tool_call_id: "good", agent_ref: "root" });
  ui.toolEvent(active, "tool.started", { tool: "read", tool_call_id: "good", agent_ref: "root", input: {} });
  expect(tools().map((tool) => [tool.tool_call_id, tool.status])).toEqual([["other-agent", "preparing"], ["good", "running"]]);
  expect(active.tools.has("bad")).toBe(false);
});

function runningTurnHarness(history: object[] | (() => object[]), turnArtifacts: () => object[] = () => []) {
  const open = html.slice(html.indexOf("  function renderApprovals()"), html.indexOf("  function newThread()"));
  const live = html.slice(html.indexOf("  function subagentMeta("), html.indexOf("  async function finishTurn("));
  const reply = { role: "assistant", text: "thinking", meta: "" };
  const active = { id: "turn-2", threadId: "t1", done: false, user: null as object | null, reply,
    tools: new Map(), parts: new Map(), items: [] as object[], subagents: new Map() };
  const state = { threadId: null as string | null, selection: 0, messages: [] as object[], turns: new Map([["t1", active]]), readyModels: [] as string[] };
  const paths: string[] = [];
  const ui = runInNewContext(`${open}\n${live}\n({ selectThread, textEvent, toolEvent, artifactEvent, artifactTruncatedEvent, citationEvent })`, {
    state, scheduleFilesCheck: () => {}, $: () => ({ classList: { toggle: () => {} }, replaceChildren: () => {} }), window: { innerWidth: 1200 },
    renderMessages: () => {}, updateControls: () => {}, requestAnimationFrame: () => 0,
    api: async (path: string) => { paths.push(path); return { items: typeof history === "function" ? history() : history, next_cursor: null, turn_artifacts: turnArtifacts() }; },
    chooseModel: () => {}, savedModel: () => "", base: "/v1/workspaces/default", resumeTurn: async () => {}, notify: () => {},
  }) as { selectThread: (id: string, refresh?: boolean) => Promise<void>; textEvent: (active: object, type: string, event: object) => void;
    toolEvent: (active: object, type: string, event: object) => void; artifactEvent: (active: object, event: object) => void;
    artifactTruncatedEvent: (active: object, event: object) => void; citationEvent: (active: object, event: object) => void };
  return { ui, state, active, reply, paths };
}

// History of the running turn, already persisted by the agent: early text m0, a finished tool c1, current text m1.
const runningHistory = () => [
  { role: "user", text: "old question", turn_id: "turn-1", message_id: "u1" },
  { role: "assistant", text: "old answer", turn_id: "turn-1", message_id: "a1" },
  { role: "user", text: "question", turn_id: "turn-2", message_id: "u2" },
  { role: "assistant", text: "early", turn_id: "turn-2", message_id: "m0" },
  { role: "tool", tool: "read", status: "ok", output: "file", tool_call_id: "c1", turn_id: "turn-2", message_id: "m0" },
  { role: "assistant", text: "partial", turn_id: "turn-2", message_id: "m1" },
];

function outcomeHarness(history: object[], turns: Record<string, object>, turnArtifacts: object[] = []) {
  const open = html.slice(html.indexOf("  function renderApprovals()"), html.indexOf("  function newThread()"));
  const finish = html.slice(html.indexOf("  async function finishTurn("), html.indexOf("  // The agent generates the title"));
  const state = { threadId: null as string | null, selection: 0, messages: [] as object[], turns: new Map(), outcomes: new Map(), readyModels: [] as string[] };
  const paths: string[] = [], resumed: [string, boolean][] = [], refreshed: string[] = [];
  const ui = runInNewContext(`${open}\n${finish}\n({ selectThread, finishTurn })`, {
    state, scheduleFilesCheck: () => {}, $: () => ({ classList: { toggle: () => {} }, replaceChildren: () => {} }), window: { innerWidth: 1200 },
    renderMessages: () => {}, updateControls: () => {}, chooseModel: () => {}, savedModel: () => "", base: "/v1/workspaces/default",
    resumeTurn: async (id: string, _sequence: number, latestRunning: boolean) => { resumed.push([id, latestRunning]); }, notify: () => {}, subagentMeta: () => "", refreshTitle: async () => {}, refreshModelChoices: async () => { refreshed.push("models"); },
    terminal: (status: string) => !["accepted", "running"].includes(status),
    api: async (path: string) => {
      paths.push(path);
      if (path.includes("/history")) return { items: history, next_cursor: null, turn_artifacts: turnArtifacts };
      return turns[path.slice(path.lastIndexOf("/") + 1)];
    },
  }) as { selectThread: (id: string, refresh?: boolean) => Promise<void>; finishTurn: (active: object, turn: object) => Promise<void> };
  return { ui, state, paths, resumed, refreshed };
}

const failedTurn = { id: "turn-2", thread_id: "t1", status: "failed", error: { code: "execution_failed", message: "The agent failed to execute the turn" } };
const shownText = (messages: object[]) => messages.map((m) => (m as { text: string }).text);

test("Runtime demo shows the latest turn's failure from GET /turns/{id} when opening a chat, asking once", async () => {
  const history = [
    { role: "user", text: "old question", turn_id: "turn-1", message_id: "u1" },
    { role: "assistant", text: "old answer", turn_id: "turn-1", message_id: "a1" },
    { role: "user", text: "question", turn_id: "turn-2", message_id: "u2" },
    // The empty message the failed run left behind, which the Runtime could not attribute to it.
    { role: "assistant", text: "", turn_id: null, message_id: "a2", model: null },
  ];
  const { ui, state, paths } = outcomeHarness(history, { "turn-2": failedTurn });
  await ui.selectThread("t1");
  expect(shownText(state.messages)).toEqual(["old question", "old answer", "question", "This run failed"]);
  expect(state.messages.at(-1)).toMatchObject({ role: "assistant", meta: "The agent failed to execute the turn", error: true });
  await ui.selectThread("t2");
  await ui.selectThread("t1");
  expect(paths.filter((path) => path.includes("/turns/"))).toEqual(["/v1/workspaces/default/turns/turn-2"]);

  const done = outcomeHarness(history.slice(0, 2), { "turn-1": { id: "turn-1", thread_id: "t1", status: "completed", error: null } });
  await done.ui.selectThread("t1");
  expect(shownText(done.state.messages)).toEqual(["old question", "old answer"]);
});

test("Runtime demo shows each history turn's artifact list from turn_artifacts below the turn's last item and before its outcome", async () => {
  const artifacts = [{ kind: "workspace", artifact_id: "art-1", path: "report.md", size: 4, updated_at: "2026-12-01T00:00:00.000Z", tool_call_id: "call-1" }];
  const history = [{ role: "user", text: "first", turn_id: "turn-1", message_id: "u1" },
    { role: "assistant", text: "done", turn_id: "turn-1", message_id: "a1" },
    { role: "user", text: "second", turn_id: "turn-2", message_id: "u2" },
    // The turn was cancelled as the model began its reply, after a tool had written a file.
    { role: "assistant", text: "", turn_id: "turn-2", message_id: "a2" }];
  const { ui, state } = outcomeHarness(history, { "turn-2": { id: "turn-2", thread_id: "t1", status: "cancelled", error: null } },
    [{ turn_id: "turn-1", artifacts: [] }, { turn_id: "turn-2", artifacts, artifacts_truncated: true }, { turn_id: "turn-9", artifacts }]);
  await ui.selectThread("t1");
  expect((state.messages as { role: string; text?: string; turn_id?: string }[]).map((item) => [item.role, item.text ?? item.turn_id])).toEqual([
    ["user", "first"], ["assistant", "done"], ["artifacts", "turn-1"], ["user", "second"], ["artifacts", "turn-2"], ["assistant", "This run was cancelled"]]);
  expect(state.messages[4]).toEqual({ role: "artifacts", turn_id: "turn-2", artifacts, artifacts_truncated: true });
});

test("Runtime demo tells the reattach step when the latest turn was still running, except on a refresh", async () => {
  const history = [{ role: "user", text: "question", turn_id: "turn-2", message_id: "u2" }];
  const { ui, state, resumed } = outcomeHarness(history, { "turn-2": { id: "turn-2", thread_id: "t1", status: "running", error: null } });
  await ui.selectThread("t1");
  expect(shownText(state.messages)).toEqual(["question"]);
  await ui.selectThread("t1", true);
  expect(resumed).toEqual([["t1", true], ["t1", false]]);
});

test("Runtime demo keeps a watched turn's failure after the history refresh that ends it", async () => {
  const history = [{ role: "user", text: "question", turn_id: "turn-2", message_id: "u2" },
    { role: "assistant", text: "", turn_id: null, message_id: "a2", model: null }];
  const { ui, state, paths } = outcomeHarness(history, {});
  const user = { role: "user", text: "question", attachments: [] };
  const reply = { role: "assistant", text: "Thinking…", meta: "" };
  const active = { id: "turn-2", threadId: "t1", done: false, user, reply, tools: new Map(), parts: new Map(), items: [], subagents: new Map(), approvals: [] };
  state.threadId = "t1"; state.turns.set("t1", active); state.messages = [user, reply];
  // Status polling saw the failure first; the SSE stream that would have carried it is cancelled.
  await ui.finishTurn(active, failedTurn);
  expect(shownText(state.messages)).toEqual(["question", "This run failed"]);
  expect(state.messages.at(-1)).toBe(reply);
  expect(reply).toMatchObject({ meta: "The agent failed to execute the turn", error: true });
  expect(paths.filter((path) => path.includes("/turns/"))).toEqual([]);
});

test("Runtime demo refreshes model choices for a specific LRM failure without losing its outcome", async () => {
  const history = [{ role: "user", text: "question", turn_id: "turn-2", message_id: "u2" }];
  const { ui, state, refreshed } = outcomeHarness(history, {});
  const user = { role: "user", text: "question", attachments: [] };
  const reply = { role: "assistant", text: "Thinking…", meta: "" };
  const active = { id: "turn-2", threadId: "t1", done: false, user, reply, tools: new Map(), parts: new Map(), items: [], subagents: new Map(), approvals: [] };
  state.threadId = "t1"; state.turns.set("t1", active); state.messages = [user, reply];
  await ui.finishTurn(active, { status: "failed", error: { code: "auto_route_unavailable", message: "Routing unavailable" } });
  expect(refreshed).toEqual(["models"]);
  expect(state.messages.at(-1)).toMatchObject({ text: "This run failed", meta: "Routing unavailable", error: true });
});

test("Runtime demo shows a running turn once when returning to its thread mid-turn, keeping history the live view missed", async () => {
  const { ui, state, active, reply } = runningTurnHarness(runningHistory());
  const user = { role: "user", text: "question", attachments: [] };
  active.user = user;
  // This page watched the turn from c1 onwards; the early text m0 never reached it (bounded replay).
  ui.toolEvent(active, "tool.finished", { tool: "read", tool_call_id: "c1", agent_ref: "root", status: "ok", output: "file" });
  ui.textEvent(active, "message.delta", { message_id: "m1", part_id: "p1", text: "partial and more" });
  await ui.selectThread("t1");
  expect(state.messages.map((m) => (m as { text?: string; tool?: string }).text ?? (m as { tool: string }).tool)).toEqual(
    ["old question", "old answer", "question", "early", "read", "partial and more", ""]);
  expect(state.messages[2]).toBe(user);
  expect(state.messages.at(-1)).toBe(reply);
});

test("Runtime demo replaces history copies as replayed events arrive after a reload", async () => {
  const { ui, state, active } = runningTurnHarness(runningHistory());
  await ui.selectThread("t1"); // resumed turn: user is null and nothing has been replayed yet, so history stays whole
  expect(state.messages).toHaveLength(6 + 1);
  ui.toolEvent(active, "tool.started", { tool: "read", tool_call_id: "c1", agent_ref: "root" });
  ui.textEvent(active, "message.completed", { message_id: "m1", part_id: "p1", text: "partial" });
  const shown = state.messages.map((m) => (m as { text?: string; tool?: string }).text ?? (m as { tool: string }).tool);
  expect(shown).toEqual(["old question", "old answer", "question", "early", "read", "partial", ""]);
  expect(state.messages.filter((m) => (m as { turn_id?: string }).turn_id === "turn-2").map((m) => (m as { message_id: string }).message_id))
    .toEqual(["u2", "m0"]);
});

test("Runtime demo folds consecutive tool calls into one group that lists each call", () => {
  const start = html.indexOf("  function renderMessages()");
  const end = html.indexOf("  function updateControls()", start);
  type El = { tag: string; className: string; textContent: string; open?: boolean; children: El[]; append: (...items: (El | string)[]) => void };
  const createElement = (tag: string): El => ({ tag, className: "", textContent: "", children: [],
    append(...items) { this.children.push(...items.filter((item): item is El => typeof item !== "string")); } });
  const area = { scrollTop: 0, scrollHeight: 0, clientHeight: 0, rows: [] as El[], replaceChildren(list: Fragment) { this.rows = list.nodes as El[]; } };
  const tools = ["read", "grep", "bash"].map((tool) => ({ role: "tool", tool, status: "ok", output: tool + " output" }));
  const state = { threadId: "t1", messages: [{ role: "assistant", text: "" }, ...tools, { role: "assistant", text: "" }, tools[0]], renderedThread: "t1", followOnce: false };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ renderMessages })`, {
    state, $: () => area, document: { createElement, createDocumentFragment }, matchMedia: () => ({ matches: true }),
  }) as { renderMessages: () => void };
  ui.renderMessages();
  const descend = (node: El): El[] => [node, ...node.children.flatMap(descend)];
  const groups = area.rows.flatMap(descend).filter((node) => node.className === "tool-group");
  expect(groups).toHaveLength(1);
  expect(groups[0]!.children[0]!.textContent).toBe("3 tool calls · read, grep, bash");
  expect(groups[0]!.children.slice(1).map((item) => descend(item).filter((node) => node.tag === "summary")[0]!.textContent))
    .toEqual(["read · Done", "grep · Done", "bash · Done"]);
  // A lone call after a reply stays a plain card.
  expect(area.rows.filter((row) => row.className === "message tool")).toHaveLength(2);
});

test("Runtime demo re-renders without passing through an empty list or animating the scroll", () => {
  const start = html.indexOf("  function renderMessages()");
  const end = html.indexOf("  function updateControls()", start);
  const createElement = () => ({ className: "", textContent: "", append() {} });
  // Like a browser, an emptied list clamps scrollTop; with smooth scrolling the restore then animates from the top.
  const seen: number[] = [];
  const area = { scrollTop: 0, scrollHeight: 0, clientHeight: 300,
    clamp() { this.scrollTop = Math.min(this.scrollTop, Math.max(0, this.scrollHeight - this.clientHeight)); seen.push(this.scrollTop); },
    replaceChildren(...lists: Fragment[]) { this.scrollHeight = 100 * lists.flatMap((list) => list.nodes).length; this.clamp(); },
    append() { this.scrollHeight += 100; this.clamp(); } };
  const state = { threadId: "t1", messages: Array.from({ length: 10 }, (_, i) => i % 2 ? { role: "assistant", text: "" } : { role: "tool", tool: "sc_search_web", status: "running", output: `${i}` }),
    renderedThread: "t1", followOnce: false };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ renderMessages })`, {
    state, $: () => area, document: { createElement, createDocumentFragment },
  }) as { renderMessages: () => void };
  area.scrollHeight = 1000; area.scrollTop = 200; // reading mid-thread while a search runs
  ui.renderMessages();
  expect(Math.min(...seen)).toBe(200);
  expect(area.scrollTop).toBe(200);
  expect(html).not.toMatch(/\.messages\{[^}]*scroll-behavior:smooth/);
});

test("Runtime demo keeps the reader's scroll position while output streams, following only at the bottom", () => {
  const start = html.indexOf("  function renderMessages()");
  const end = html.indexOf("  function updateControls()", start);
  const createElement = () => ({ textContent: "", append() {} });
  // Each rendered message adds 100px; the visible window is 300px.
  const area = { scrollTop: 0, scrollHeight: 0, clientHeight: 300,
    replaceChildren(...lists: Fragment[]) { this.scrollHeight = 100 * lists.flatMap((list) => list.nodes).length; } };
  const messages = Array.from({ length: 10 }, (_, i) => ({ role: "assistant", text: `m${i}` }));
  const state = { threadId: "t1", messages, renderedThread: undefined as string | undefined, followOnce: false };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ renderMessages })`, {
    state, $: () => area, document: { createElement, createDocumentFragment },
  }) as { renderMessages: () => void };

  ui.renderMessages(); // first render of a thread shows its end
  expect(area.scrollTop).toBe(1000);
  area.scrollTop = 200; // the reader scrolls up
  messages.push({ role: "assistant", text: "streamed" });
  ui.renderMessages();
  expect(area.scrollTop).toBe(200);
  area.scrollTop = area.scrollHeight - area.clientHeight; // back at the bottom
  messages.push({ role: "assistant", text: "more" });
  ui.renderMessages();
  expect(area.scrollTop).toBe(1200);
  area.scrollTop = 0;
  state.followOnce = true; // sending a message
  ui.renderMessages();
  expect(area.scrollTop).toBe(1200);
  area.scrollTop = 0;
  state.threadId = "t2"; // opening another thread
  ui.renderMessages();
  expect(area.scrollTop).toBe(1200);
});

function delegationHarness(pages: Record<string, { items: object[]; next_cursor: string | null }>) {
  const start = html.indexOf("  function renderMessages()");
  const end = html.indexOf("  function updateControls()", start);
  const nodes: { tag: string; textContent: string; onclick: (() => void) | null }[] = [];
  const createElement = (tag: string) => {
    const node = { tag, textContent: "", open: false, onclick: null as (() => void) | null, ontoggle: null, append() {} };
    nodes.push(node);
    return node;
  };
  const area = { scrollTop: 0, scrollHeight: 0, clientHeight: 0, replaceChildren() {}, append() {} };
  const requested: string[] = [];
  const task = { role: "tool", tool: "task", status: "ok", output: "final answer", open: false, tool_call_id: "c2", turn_id: "turn-1" } as
    { role: string; tool: string; delegation?: Record<string, unknown> } & Record<string, unknown>;
  const state = { threadId: "t1", messages: [task, { role: "tool", tool: "task", status: "running", output: "", open: false }] };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ renderMessages, loadDelegation })`, {
    state, $: () => area, document: { createElement, createDocumentFragment }, URLSearchParams,
    api: async (path: string) => {
      requested.push(path);
      const query = new URL(path, "http://ui").searchParams;
      const page = pages[(query.get("delegation_id") ?? "root") + ":" + (query.get("cursor") ?? "")];
      if (!page) throw new Error("unexpected " + path);
      return page;
    },
  }) as { renderMessages: () => void; loadDelegation: (message: object) => Promise<void> };
  return { ui, nodes, task, requested };
}

test("Runtime demo loads a finished task's sub-agent steps from the turn trace on demand", async () => {
  const delegation = (call: string, id: string) => ({ role: "delegation", tool_call_id: call, delegation_id: id, status: "ok", summary: null });
  const { ui, nodes, task, requested } = delegationHarness({
    "root:": { items: [{ role: "user", text: "q" }, delegation("c1", "d1")], next_cursor: "k1" },
    "root:k1": { items: [delegation("c2", "d2")], next_cursor: null },
    "d2:": { items: [{ role: "tool", tool: "sc_search_web", status: "ok", output: "sunny" }], next_cursor: "k2" },
    "d2:k2": { items: [{ role: "assistant", text: "It is sunny." }, { ...delegation("c3", "d3"), summary: "nested" }], next_cursor: null },
  });

  ui.renderMessages(); // only the history task card (it has turn_id and tool_call_id) offers the button
  const buttons = nodes.filter((node) => node.tag === "button");
  expect(buttons.map((node) => node.textContent)).toEqual(["View sub-agent activity"]);
  await ui.loadDelegation(task);
  expect(task.delegation).toMatchObject({ role: "subagent", index: 2, status: "done", text: "It is sunny.", open: true,
    items: [{ tool: "sc_search_web", status: "ok", output: "sunny" }, { tool: "task", output: "nested" }] });
  expect(requested).toHaveLength(4);
  expect(requested.every((path) => path.startsWith("/v1/workspaces/default/turns/turn-1/trace?limit=100"))).toBe(true);

  nodes.length = 0;
  ui.renderMessages();
  expect(nodes.some((node) => node.tag === "summary" && node.textContent.startsWith("Sub-agent 2 · Replied · 2 tool calls"))).toBe(true);
});

test("Runtime demo reports a sub-agent trace that cannot be loaded and offers a retry", async () => {
  const { ui, nodes, task } = delegationHarness({ "root:": { items: [], next_cursor: null } });
  await ui.loadDelegation(task);
  expect(task.delegation).toEqual({ error: "The trace has no such delegation" });
  nodes.length = 0;
  ui.renderMessages();
  expect(nodes.find((node) => node.tag === "button")?.textContent).toBe("Retry");
});

test("Runtime demo keeps a tool card expanded across re-renders and hides empty text", () => {
  const start = html.indexOf("  function renderMessages()");
  const end = html.indexOf("  function updateControls()", start);
  const nodes: { tag: string; open: boolean; ontoggle: (() => void) | null; children: unknown[]; append: (...items: unknown[]) => void }[] = [];
  const createElement = (tag: string) => {
    const node = { tag, textContent: "", open: false, ontoggle: null as (() => void) | null, children: [] as unknown[],
      append(...items: unknown[]) { this.children.push(...items); } };
    nodes.push(node);
    return node;
  };
  const area = { scrollTop: 0, scrollHeight: 0, replaceChildren() {}, append() {} };
  const tool = { role: "tool", tool: "read", status: "running", output: "", open: false };
  const state = { messages: [tool, { role: "assistant", text: "", meta: "working" }] };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ renderMessages })`, {
    state, $: () => area, document: { createElement, createDocumentFragment },
  }) as { renderMessages: () => void };

  ui.renderMessages();
  const details = nodes.find((node) => node.tag === "details")!;
  expect(nodes.find((node) => node.tag === "summary")).toMatchObject({ textContent: "read · Running" });
  expect(nodes.find((node) => node.tag === "pre")).toMatchObject({ textContent: "(running, no output yet)" });
  expect(nodes.some((node) => node.className === "text")).toBe(false);

  details.open = true;
  details.ontoggle!();
  nodes.length = 0;
  ui.renderMessages();
  expect(nodes.find((node) => node.tag === "details")!.open).toBe(true);
});

test("Runtime demo groups sub-agent tools and final text into one card instead of the main timeline", () => {
  const start = html.indexOf("  function subagentMeta(");
  const end = html.indexOf("  async function finishTurn(", start);
  const reply = { role: "assistant", text: "thinking", meta: "" };
  const state = { threadId: "t1", messages: [{ role: "user", text: "weather" }, reply] as object[] };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ textEvent, toolEvent, subagentStarted, subagentText })`, {
    state, renderMessages: () => {}, requestAnimationFrame: () => 0,
  }) as Record<"toolEvent" | "subagentStarted" | "subagentText", (active: object, ...args: unknown[]) => void> & { toolEvent: (active: object, type: string, event: object) => void };
  const active = { threadId: "t1", done: false, tools: new Map(), parts: new Map(), items: [] as object[], subagents: new Map(), reply };
  const root = "root-ref", child = "child-ref";

  ui.toolEvent(active, "tool.started", { tool: "task", tool_call_id: "c1", agent_ref: root });
  ui.subagentStarted(active, { agent_ref: child, parent_agent_ref: root });
  ui.subagentStarted(active, { agent_ref: child, parent_agent_ref: root });
  ui.toolEvent(active, "tool.started", { tool: "sc_search_web", tool_call_id: "c2", agent_ref: child });
  ui.toolEvent(active, "tool.finished", { tool: "sc_search_web", tool_call_id: "c2", agent_ref: child, status: "ok", output: "sunny" });

  expect(state.messages.map((message) => (message as { role: string }).role)).toEqual(["user", "tool", "subagent", "assistant"]);
  const group = state.messages[2] as { items: { tool: string; output: string }[]; status: string; index: number };
  expect(group).toMatchObject({ index: 1, status: "running" });
  expect(group.items).toMatchObject([{ tool: "sc_search_web", output: "sunny" }]);
  expect(reply.meta).toContain("Called 1 sub-agent · ");

  ui.subagentText(active, "subagent.text.completed", { agent_ref: child, message_id: "m", part_id: "p1", text: "Chongqing 30C" });
  expect(state.messages[2]).toMatchObject({ status: "done", text: "Chongqing 30C" });

  ui.subagentText(active, "subagent.text.completed", { agent_ref: "other", message_id: "m", part_id: "p2", text: "late start" });
  expect(active.subagents.size).toBe(2);
  ui.subagentStarted(active, { agent_ref: "other", parent_agent_ref: root });
  expect(reply.meta).toContain("Called 2 sub-agents");
  ui.subagentText(active, "subagent.text.completed", { agent_ref: child, text: "malformed" });
  expect(state.messages[2]).toMatchObject({ text: "Chongqing 30C" });
});

test("Runtime demo renders a sub-agent card with nested tool cards and its text", () => {
  const start = html.indexOf("  function renderMessages()");
  const end = html.indexOf("  function updateControls()", start);
  const nodes: { tag: string; textContent: string; open: boolean; ontoggle: (() => void) | null }[] = [];
  const createElement = (tag: string) => {
    const node = { tag, textContent: "", open: false, ontoggle: null as (() => void) | null, append() {} };
    nodes.push(node);
    return node;
  };
  const area = { scrollTop: 0, scrollHeight: 0, replaceChildren() {}, append() {} };
  const group = { role: "subagent", index: 2, status: "done", open: true, text: "<i>result</i>", parts: new Map(),
    items: [{ role: "tool", tool: "sc_search_web", status: "ok", output: "sunny", open: false }] };
  const state = { messages: [group] };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ renderMessages })`, {
    state, $: () => area, document: { createElement, createDocumentFragment },
  }) as { renderMessages: () => void };

  ui.renderMessages();
  const summaries = nodes.filter((node) => node.tag === "summary").map((node) => node.textContent);
  expect(summaries).toEqual(["Sub-agent 2 · Replied · 1 tool call", "sc_search_web · Done"]);
  expect(nodes.filter((node) => node.tag === "details")[0]!.open).toBe(true);
  expect(nodes.find((node) => node.className === "text")?.textContent).toBe("<i>result</i>");
  expect(nodes.find((node) => node.tag === "pre")?.textContent).toBe("sunny");

  nodes.filter((node) => node.tag === "details")[0]!.open = false;
  nodes.filter((node) => node.tag === "details")[0]!.ontoggle!();
  expect(group.open).toBe(false);
});

function resumeHarness(thread: object | Error, turn?: object) {
  const start = html.indexOf("  // After a reload, reattach");
  const end = html.indexOf("  function subagentMeta(", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);

  const watched: { id: string; threadId: string; user: unknown }[] = [];
  const state = { selection: 1, threadId: "t1", turns: new Map<string, unknown>(), messages: [] as unknown[] };
  const reselected: string[] = [], paths: string[] = [];
  const ui = runInNewContext(`${html.slice(start, end)}\n({ resumeTurn })`, {
    state, renderMessages: () => {}, updateControls: () => {},
    api: async (path: string) => {
      paths.push(path);
      if (path.includes("/threads/")) { if (thread instanceof Error) throw thread; return thread; }
      return turn;
    },
    watchTurn: (active: { id: string; threadId: string; user: unknown }) => { watched.push(active); },
    selectThread: async (id: string) => { reselected.push(id); },
  }) as { resumeTurn: (threadId: string, sequence: number) => Promise<void> };
  return { ui, state, watched, reselected, paths };
}

test("Runtime demo resumes watching the thread's active turn after a reload", async () => {
  const { ui, state, watched, paths } = resumeHarness({ id: "t1", active_turn_id: "turn-1" }, { id: "turn-1", thread_id: "t1", status: "running" });
  await ui.resumeTurn("t1", 1);
  expect(paths).toEqual(["/v1/workspaces/default/threads/t1", "/v1/workspaces/default/turns/turn-1"]);
  expect(watched.map((active) => active.id)).toEqual(["turn-1"]);
  expect(state.turns.get("t1")).toBe(watched[0]);
  expect(state.messages).toHaveLength(1);
});

test("Runtime demo reattaches a thread's running turn while another thread's turn is being watched", async () => {
  const { ui, state, watched } = resumeHarness({ id: "t1", active_turn_id: "turn-1" }, { id: "turn-1", thread_id: "t1", status: "running" });
  const other = { id: "turn-0", threadId: "t0" };
  state.turns.set("t0", other);
  await ui.resumeTurn("t1", 1);
  expect(watched.map((active) => active.id)).toEqual(["turn-1"]);
  expect(state.turns.get("t0")).toBe(other);
  expect(state.turns.get("t1")).toBe(watched[0]);
});

test("Runtime demo reattaches nothing when the thread is idle, its turn just ended, or the thread is unreadable", async () => {
  const idle = resumeHarness({ id: "t1", active_turn_id: null });
  await idle.ui.resumeTurn("t1", 1);
  expect(idle.paths).toEqual(["/v1/workspaces/default/threads/t1"]);
  expect(idle.watched).toHaveLength(0);
  expect(idle.reselected).toEqual([]);

  // History showed the latest turn running, but it ended before the thread was read: reload to show its outcome.
  const endedBetween = resumeHarness({ id: "t1", active_turn_id: null });
  await endedBetween.ui.resumeTurn("t1", 1, true);
  expect(endedBetween.watched).toHaveLength(0);
  expect(endedBetween.reselected).toEqual(["t1"]);

  const ended = resumeHarness({ id: "t1", active_turn_id: "turn-1" }, { id: "turn-1", thread_id: "t1", status: "completed" });
  await ended.ui.resumeTurn("t1", 1);
  expect(ended.watched).toHaveLength(0);
  expect(ended.reselected).toEqual(["t1"]);

  const missing = resumeHarness(new Error("Thread not found"));
  await missing.ui.resumeTurn("t1", 1);
  expect(missing.watched).toHaveLength(0);
});

test("Runtime demo downloads workspace files through the attachment endpoint", async () => {
  const start = html.indexOf("  async function download(path)");
  const end = html.indexOf("  function renderAttachments()", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const requests: { path: string; authorization: string }[] = [];
  const anchor = { href: "", download: "", click: () => {} };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ download })`, {
    base: "/v1/workspaces/default", state: { token: "test" }, encodeURIComponent,
    fetch: async (path: string, init: { headers: { authorization: string } }) => {
      requests.push({ path, authorization: init.headers.authorization });
      return { ok: true, blob: async () => new Blob(["hello"]) };
    },
    URL: { createObjectURL: () => "blob:test", revokeObjectURL: () => {} },
    document: { createElement: () => anchor }, setTimeout: () => 0, notify: () => {},
  }) as { download: (path: string) => Promise<void> };

  await ui.download("docs/report.txt");
  expect(requests).toEqual([{ path: "/v1/workspaces/default/files/download?path=docs%2Freport.txt", authorization: "Bearer test" }]);
  expect(anchor.download).toBe("report.txt");
});

test("Runtime demo uploads multiple files to the current directory and attaches only up to the turn limit", async () => {
  const start = html.indexOf("  function attach(path)");
  const end = html.indexOf("  async function previewFile(", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);

  const notices: string[] = [];
  const requests: { path: string; method: string; body: unknown }[] = [];
  const input = { files: [{ name: "a.md" }, { name: "b.md" }, { name: "c.md" }], value: "selected" };
  const status = { textContent: "" };
  const buttons = [{ disabled: false }, { disabled: false }];
  const state = { directory: "docs", fileCursor: null, attachments: [] as string[], attachmentsMax: 2 };
  const ui = runInNewContext(`let uploading = false;\n${html.slice(start, end)}\n({ attach, upload })`, {
    state, $: (id: string) => id === "uploadStatus" ? status : id === "upload" ? buttons[0] : buttons[1],
    notify: (message: string) => notices.push(message), renderAttachments: () => {},
    listFiles: async () => {}, api: async (path: string, init: { method: string; body: unknown }) => { requests.push({ path, ...init }); },
    base: "/v1/workspaces/default", encodeURIComponent, json: (method: string, body: unknown) => ({ method, body }),
  }) as { attach: (path: string) => boolean; upload: (input: typeof input, folder: boolean) => Promise<void> };

  await ui.upload(input, false);
  expect(requests.map(({ path }) => path)).toEqual([
    "/v1/workspaces/default/files/upload?path=docs%2Fa.md",
    "/v1/workspaces/default/files/upload?path=docs%2Fb.md",
    "/v1/workspaces/default/files/upload?path=docs%2Fc.md",
  ]);
  expect(requests.every(({ method }) => method === "POST")).toBe(true);
  expect(state.attachments).toEqual(["docs/a.md", "docs/b.md"]);
  expect(notices.at(-1)).toContain("3 succeeded");
  expect(notices.at(-1)).toContain("attached to the next message: 2");
  expect(status.textContent).toContain("3/3");
  expect(input.value).toBe("");
  expect(buttons.every(({ disabled }) => !disabled)).toBe(true);
  await ui.upload(input, false);
  expect(state.attachments).toEqual(["docs/a.md", "docs/b.md"]);
  expect(notices.at(-1)).toContain("attached to the next message: 0");
  expect(ui.attach("docs/d.md")).toBe(false);
  expect(notices.at(-1)).toBe("At most 2 files per message");
});

test("Runtime demo uploads a folder with its root path, reuses existing directories and reports partial failures", async () => {
  const start = html.indexOf("  function attach(path)");
  const end = html.indexOf("  async function previewFile(", start);
  const requests: string[] = [];
  const input = { files: [
    { name: "a.txt", webkitRelativePath: "project/sub/a.txt" },
    { name: "b.txt", webkitRelativePath: "project/sub/b.txt" },
    { name: "c.txt", webkitRelativePath: "project/other/c.txt" },
  ], value: "selected" };
  const status = { textContent: "" };
  const notices: string[] = [];
  const state = { directory: "inbox", fileCursor: null, attachments: [] as string[], attachmentsMax: 10 };
  const ui = runInNewContext(`let uploading = false;\n${html.slice(start, end)}\n({ upload })`, {
    state, $: (id: string) => id === "uploadStatus" ? status : { disabled: false },
    notify: (message: string) => notices.push(message), renderAttachments: () => {}, listFiles: async () => {},
    base: "/v1/workspaces/default", encodeURIComponent, json: (method: string, body: unknown) => ({ method, body }),
    api: async (path: string, init?: { method: string; body: { path: string } }) => {
      const mkdir = path.endsWith("/files/directories");
      requests.push(mkdir ? `mkdir:${init!.body.path}` : path);
      if (mkdir && init!.body.path === "inbox/project/sub") throw Object.assign(new Error("exists"), { status: 409 });
      if (path.includes("files/metadata?path=inbox%2Fproject%2Fsub")) return { type: "directory" };
      if (path.includes("c.txt")) throw new Error("disk full");
      return null;
    },
  }) as { upload: (input: typeof input, folder: boolean) => Promise<void> };

  await ui.upload(input, true);
  expect(requests.slice(0, 4)).toEqual([
    "mkdir:inbox/project", "mkdir:inbox/project/other", "mkdir:inbox/project/sub",
    "/v1/workspaces/default/files/metadata?path=inbox%2Fproject%2Fsub",
  ]);
  expect(requests.filter((path) => path.includes("files/upload"))).toEqual([
    "/v1/workspaces/default/files/upload?path=inbox%2Fproject%2Fsub%2Fa.txt",
    "/v1/workspaces/default/files/upload?path=inbox%2Fproject%2Fsub%2Fb.txt",
    "/v1/workspaces/default/files/upload?path=inbox%2Fproject%2Fother%2Fc.txt",
  ]);
  expect(state.attachments).toEqual([]);
  expect(status.textContent).toContain("project/other/c.txt");
  expect(status.textContent).toContain("disk full");
  expect(notices.at(-1)).toContain("2 succeeded, 1 failed");
});

test("Runtime demo does not upload files under a conflicting directory or invalid relative path", async () => {
  const start = html.indexOf("  function attach(path)");
  const end = html.indexOf("  async function previewFile(", start);
  const requests: string[] = [];
  const status = { textContent: "" };
  const state = { directory: "", fileCursor: null, attachments: [] as string[], attachmentsMax: 10 };
  const ui = runInNewContext(`let uploading = false;\n${html.slice(start, end)}\n({ upload })`, {
    state, $: (id: string) => id === "uploadStatus" ? status : { disabled: false },
    notify: () => {}, renderAttachments: () => {}, listFiles: async () => {},
    base: "/v1/workspaces/default", encodeURIComponent, json: (method: string, body: unknown) => ({ method, body }),
    api: async (path: string, init?: { method: string; body: { path: string } }) => {
      const mkdir = path.endsWith("/files/directories");
      requests.push(mkdir ? `mkdir:${init!.body.path}` : path);
      if (mkdir) throw Object.assign(new Error("exists"), { status: 409 });
      if (path.includes("files/metadata")) return { type: "file" };
    },
  }) as { upload: (input: { files: { name: string; webkitRelativePath: string }[]; value: string }, folder: boolean) => Promise<void> };

  await ui.upload({ files: [
    { name: "bad.txt", webkitRelativePath: "root/../bad.txt" },
    { name: "bad2.txt", webkitRelativePath: "root/../bad2.txt" },
    { name: "bad3.txt", webkitRelativePath: "root/../bad3.txt" },
    { name: "bad4.txt", webkitRelativePath: "root/../bad4.txt" },
    { name: "ok.txt", webkitRelativePath: "root/ok.txt" },
  ], value: "selected" }, true);
  expect(requests).toEqual(["mkdir:root", "/v1/workspaces/default/files/metadata?path=root"]);
  expect(status.textContent).toContain("5 failed");
  expect(status.textContent).toContain("2 additional failures");
  expect(html).toContain('id="uploadInput" class="hidden" multiple');
  expect(html).toContain('id="folderInput" class="hidden" webkitdirectory');

  await ui.upload({ files: [
    { name: "bad.txt", webkitRelativePath: "root/../bad.txt" },
    { name: "bad2.txt", webkitRelativePath: "root/../bad2.txt" },
    { name: "bad3.txt", webkitRelativePath: "root/../bad3.txt" },
    { name: "ok.txt", webkitRelativePath: "root/ok.txt" },
  ], value: "selected" }, true);
  expect(status.textContent).toContain("4 failed");
  expect(status.textContent.endsWith("\n1 additional failure")).toBe(true);
});

test("Runtime demo reports a file-list refresh failure without losing the completed upload", async () => {
  const start = html.indexOf("  function attach(path)");
  const end = html.indexOf("  async function previewFile(", start);
  const notices: string[] = [];
  const status = { textContent: "" };
  const state = { directory: "", fileCursor: "old", attachments: [] as string[], attachmentsMax: 10 };
  const ui = runInNewContext(`let uploading = false;\n${html.slice(start, end)}\n({ upload })`, {
    state, $: (id: string) => id === "uploadStatus" ? status : { disabled: false },
    notify: (message: string) => notices.push(message), renderAttachments: () => {},
    listFiles: async () => { throw new Error("offline"); }, api: async () => null,
    base: "/v1/workspaces/default", encodeURIComponent, json: (method: string, body: unknown) => ({ method, body }),
  }) as { upload: (input: { files: { name: string }[]; value: string }, folder: boolean) => Promise<void> };

  await ui.upload({ files: [{ name: "a.txt" }], value: "selected" }, false);
  expect(state.attachments).toEqual(["a.txt"]);
  expect(state.fileCursor).toBeNull();
  expect(status.textContent).toContain("1 succeeded");
  expect(notices.at(-1)).toBe("Upload finished, but refreshing the file list failed: offline");
});

type PreviewNode = { textContent: string; hidden: boolean; children: { tag: string; src: string; title: string; controls: boolean; sandbox?: string; onerror?: () => void }[];
  replaceChildren: (...items: PreviewNode["children"]) => void };

function previewUi(respond: (path: string) => Promise<object> | object) {
  const start = html.indexOf("  const previewMediaTypes");
  const end = html.indexOf("  function moveFile(", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const node = (): PreviewNode => ({ textContent: "", hidden: false, children: [],
    replaceChildren(...items) { this.children = items; } });
  const nodes = { previewTitle: node(), previewMeta: node(), previewMedia: node(), previewText: node(), previewSource: node() };
  const urls = { created: [] as Blob[], revoked: [] as string[] };
  const raw = runInNewContext(`let previewSequence = 0, previewUrl = null, previewPage = null;\n${html.slice(html.indexOf("  function renderMarkdown("), html.indexOf("  // Citations are text ranges"))}\n${html.slice(start, end)}\n({ previewFile, closePreview, togglePageSource })`, {
    $: (id: string) => nodes[id as keyof typeof nodes], base: "/v1/workspaces/default", encodeURIComponent,
    state: { token: "test" }, TextDecoder, Blob, fetch: async (path: string) => respond(path),
    document: { createElement: (tag: string) => { const el: Record<string, unknown> = { tag, src: "", title: "", controls: false, className: "", textContent: "", children: [] as unknown[],
      append(...items: unknown[]) { (el.children as unknown[]).push(...items); } }; return el; } },
    URL: Object.assign(class extends URL {}, { createObjectURL: (blob: Blob) => { urls.created.push(blob); return "blob:preview-" + urls.created.length; },
      revokeObjectURL: (url: string) => { urls.revoked.push(url); } }),
  }) as { previewFile: (path: string) => Promise<void>; closePreview: () => void; togglePageSource: () => void };
  return { ui: raw, nodes, urls };
}

const rawResponse = (...chunks: Uint8Array[]) => ({ ok: true, body: new ReadableStream({ start(controller) {
  for (const chunk of chunks) controller.enqueue(chunk);
  controller.close();
} }) });
const utf8 = (value: string) => new TextEncoder().encode(value);

test("Runtime demo offers a preview for every file", () => {
  expect(html).toContain("addAction('👁', 'Preview', openReference)");
  expect(html).toContain("addAction('↓', 'Download', download)");
  expect(html).not.toContain("\\.(txt|md)$/i.test(item.name)");
});

test("Runtime demo closes the file preview, ignores late responses and releases the blob URL", async () => {
  let releaseOld: (response: object) => void = () => {};
  const { ui, nodes, urls } = previewUi((path) => path.includes("old") ? new Promise((resolve) => { releaseOld = resolve; }) :
    rawResponse(utf8("new")));

  const old = ui.previewFile("old.txt");
  await ui.previewFile("new.txt");
  releaseOld(rawResponse(utf8("old")));
  await old;
  expect(nodes.previewTitle.textContent).toBe("new.txt");
  expect(nodes.previewText.textContent).toBe("new");
  let releaseLate: (response: object) => void = () => {};
  const late = previewUi(() => new Promise((resolve) => { releaseLate = resolve; }));
  const pending = late.ui.previewFile("late.txt");
  late.ui.closePreview();
  releaseLate(rawResponse(utf8("late")));
  await pending;
  expect(late.nodes.previewText.textContent).toBe("");
  expect(html).toContain('id="closePreview"');
  expect(urls.created).toEqual([]);
});

test("Runtime demo shows file text as text, not HTML", async () => {
  const content = "# 你好\n<script>alert(1)</script>";
  const requests: string[] = [];
  const { ui, nodes } = previewUi((path) => { requests.push(path); return rawResponse(utf8(content)); });

  await ui.previewFile("docs/readme.txt");
  expect(requests).toEqual(["/v1/workspaces/default/files/content?path=docs%2Freadme.txt"]);
  expect(nodes.previewMeta.textContent).toContain("UTF-8");
  expect(nodes.previewText.textContent).toBe(content);
  expect(nodes.previewMedia.children).toEqual([]);
});

test("Runtime demo renders a Markdown file as a document without creating elements from its HTML", async () => {
  const content = "# Title\n\nSome **bold** and `code` text with [a link](https://example.com) and [bad](javascript:alert(1)).\n\n- one\n- two\n\n<script>alert(1)</script>";
  const { ui, nodes } = previewUi(() => rawResponse(utf8(content)));

  await ui.previewFile("notes.md");
  type Tree = { tag?: string; href?: string; textContent: string; children?: (Tree | string)[] };
  const tags: string[] = [], hrefs: string[] = [];
  const walk = (node: Tree | string) => { if (typeof node === "string") return; tags.push(node.tag ?? ""); if (node.href) hrefs.push(node.href); node.children?.forEach(walk); };
  walk(nodes.previewMedia.children[0] as Tree);
  expect(tags).toEqual(expect.arrayContaining(["div", "h1", "p", "strong", "code", "a", "ul", "li"]));
  expect(tags).not.toContain("script");
  expect(hrefs).toEqual(["https://example.com"]);
  expect(nodes.previewMeta.textContent).toContain("Markdown");
  ui.togglePageSource();
  expect(nodes.previewText.textContent).toBe(content);
});

test("Runtime demo renders a paragraph right after a list and keeps a trailing # in a heading", async () => {
  const { ui, nodes } = previewUi(() => rawResponse(utf8("# Learn C#\n\nSteps:\n- one\n- two\nDone.\n\n## Closed ##")));

  await ui.previewFile("notes.md");
  expect(nodes.previewMeta.textContent).not.toContain("failed");
  type Tree = { tag?: string; children?: (Tree | string)[] };
  const page = nodes.previewMedia.children[0] as Tree;
  const text = (node: Tree | string): string => typeof node === "string" ? node : (node.children ?? []).map(text).join("");
  expect((page.children as Tree[]).map((node) => [node.tag, text(node)])).toEqual([["h1", "Learn C#"], ["p", "Steps:"], ["ul", "onetwo"], ["p", "Done."], ["h2", "Closed"]]);
});

test("Runtime demo closes a code fence only on a bare fence line", async () => {
  const { ui, nodes } = previewUi(() => rawResponse(utf8("```text\n```literal\nlast line\n```\nafter")));

  await ui.previewFile("notes.md");
  type Tree = { tag?: string; textContent?: string; children?: (Tree | string)[] };
  const page = nodes.previewMedia.children[0] as Tree;
  const text = (node: Tree | string): string => typeof node === "string" ? node : node.textContent || (node.children ?? []).map(text).join("");
  expect((page.children as Tree[]).map((node) => [node.tag, text(node)])).toEqual([["pre", "```literal\nlast line"], ["p", "after"]]);
});

test("Runtime demo shows the entire text beyond 64 KiB and reports read errors", async () => {
  const content = "A".repeat(64 * 1024 + 1);
  const { ui, nodes } = previewUi((path) => path.includes("missing") ? { ok: false, status: 404, json: async () => ({ detail: "File not found" }) } :
    rawResponse(utf8(content)));

  await ui.previewFile("large.txt");
  expect(nodes.previewMeta.textContent).toContain("showing 65537 bytes");
  expect(nodes.previewMeta.textContent).not.toContain("truncated");
  expect(nodes.previewText.textContent).toBe(content);
  await ui.previewFile("missing.md");
  expect(nodes.previewTitle.textContent).toBe("missing.md");
  expect(nodes.previewMeta.textContent).toContain("File not found");
  expect(nodes.previewText.textContent).toBe("");
});

test("Runtime demo decodes UTF-8 characters split across chunks past 64 KiB", async () => {
  const bytes = utf8("a".repeat(64 * 1024 - 1) + "中!");
  const { ui, nodes } = previewUi(() => rawResponse(bytes.subarray(0, 64 * 1024), bytes.subarray(64 * 1024)));

  await ui.previewFile("utf8.txt");
  expect(nodes.previewMeta.textContent).toContain(`showing ${bytes.length} bytes`);
  expect(nodes.previewText.textContent).toBe("a".repeat(64 * 1024 - 1) + "中!");
});

test("Runtime demo falls back to GB18030 and UTF-16 for non-UTF-8 text files of any extension", async () => {
  const files: Record<string, Uint8Array> = {
    "notes.log": new Uint8Array([0xc4, 0xe3, 0xba, 0xc3]),
    "wide.ini": new Uint8Array([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]),
  };
  const { ui, nodes } = previewUi((path) => rawResponse(files[decodeURIComponent(path.split("path=")[1])]));

  await ui.previewFile("notes.log");
  expect(nodes.previewText.textContent).toBe("你好");
  expect(nodes.previewMeta.textContent).toContain("GB18030");
  await ui.previewFile("wide.ini");
  expect(nodes.previewText.textContent).toBe("hi");
  expect(nodes.previewMeta.textContent).toContain("UTF-16LE");
});

test("Runtime demo does not preview binary files and points to the download", async () => {
  const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x41]);
  const { ui, nodes } = previewUi(() => rawResponse(zip));

  await ui.previewFile("slides.pptx");
  expect(nodes.previewMeta.textContent).toBe("Binary file · 6 bytes · ZIP / Office document · preview not supported, please download");
  expect(nodes.previewText.hidden).toBe(true);
  expect(nodes.previewText.textContent).toBe("");
  expect(nodes.previewMedia.children).toEqual([]);
});

test("Runtime demo truncates large text at 2 MiB without splitting a character", async () => {
  const limit = 2 * 1024 * 1024;
  const { ui, nodes } = previewUi(() => rawResponse(utf8("a".repeat(limit - 1) + "中")));

  await ui.previewFile("big.log");
  expect(nodes.previewText.textContent).toBe("a".repeat(limit - 1));
  expect(nodes.previewMeta.textContent).toContain(`showing ${limit - 1} bytes`);
  expect(nodes.previewMeta.textContent).toContain("truncated, showing only the first 2 MiB");
});

test("Runtime demo indents minified JSON only", async () => {
  const files: Record<string, string> = { "min.json": '{"a":[1,2]}', "pretty.json": '{"a":\n1}' };
  const { ui, nodes } = previewUi((path) => rawResponse(utf8(files[decodeURIComponent(path.split("path=")[1])])));

  await ui.previewFile("min.json");
  expect(nodes.previewText.textContent).toBe('{\n  "a": [\n    1,\n    2\n  ]\n}');
  await ui.previewFile("pretty.json");
  expect(nodes.previewText.textContent).toBe('{"a":\n1}');
});

test("Runtime demo renders media from a blob URL, trusting file signatures over extensions", async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]);
  const files: Record<string, Uint8Array> = { "photo.dat": png, "evil.svg": utf8("<svg><script>alert(1)</script></svg>"), "clip.mp4": new Uint8Array([1, 2, 3]) };
  const { ui, nodes, urls } = previewUi((path) => rawResponse(files[decodeURIComponent(path.split("path=")[1])]));

  await ui.previewFile("photo.dat");
  expect(nodes.previewMedia.children.map((item) => [item.tag, item.src])).toEqual([["img", "blob:preview-1"]]);
  expect(urls.created[0].type).toBe("image/png");
  expect(nodes.previewText.hidden).toBe(true);
  await ui.previewFile("evil.svg");
  expect(nodes.previewMedia.children.map((item) => item.tag)).toEqual(["img"]);
  expect(urls.created[1].type).toBe("image/svg+xml");
  expect(urls.revoked).toEqual(["blob:preview-1"]);
  await ui.previewFile("clip.mp4");
  expect(nodes.previewMedia.children[0]).toMatchObject({ tag: "video", controls: true });
  ui.closePreview();
  expect(urls.revoked).toEqual(["blob:preview-1", "blob:preview-2", "blob:preview-3"]);
  expect(nodes.previewMedia.children).toEqual([]);
});

test("Runtime demo runs HTML in an isolated sandboxed frame and can switch to its source", async () => {
  const page = "<h1>hi</h1><script>parent.x</script>";
  const { ui, nodes, urls } = previewUi(() => rawResponse(utf8(page)));

  await ui.previewFile("report.html");
  const frame = nodes.previewMedia.children[0];
  expect(frame).toMatchObject({ tag: "iframe", src: "blob:preview-1", sandbox: "allow-scripts allow-modals" });
  expect(urls.created[0].type).toStartWith("text/html");
  expect(frame.sandbox).not.toContain("allow-same-origin");
  expect(nodes.previewSource.hidden).toBe(false);
  ui.togglePageSource();
  expect(nodes.previewMedia.children).toEqual([]);
  expect(nodes.previewText.textContent).toBe(page);
  expect(nodes.previewSource.hidden).toBe(false);
  ui.togglePageSource();
  expect(nodes.previewMedia.children[0]).toMatchObject({ tag: "iframe", sandbox: "allow-scripts allow-modals" });
  await ui.previewFile("a.txt");
  expect(nodes.previewSource.hidden).toBe(true);
});

test("Runtime demo shows content, or no preview for binary data, when the browser cannot render media or a PDF header is missing", async () => {
  const files: Record<string, Uint8Array> = { "broken.png": utf8("not an image"), "fake.pdf": utf8("plain text") };
  const { ui, nodes, urls } = previewUi((path) => rawResponse(files[decodeURIComponent(path.split("path=")[1])]));

  await ui.previewFile("broken.png");
  nodes.previewMedia.children[0].onerror?.();
  expect(nodes.previewText.hidden).toBe(false);
  expect(nodes.previewText.textContent).toBe("not an image");
  expect(nodes.previewMeta.textContent).toContain("The browser cannot render image/png");
  expect(urls.revoked).toEqual(["blob:preview-1"]);
  await ui.previewFile("fake.pdf");
  expect(nodes.previewMedia.children).toEqual([]);
  expect(nodes.previewText.textContent).toBe("plain text");
});

test("Runtime demo stops reading media beyond 50 MiB and offers the download instead", async () => {
  let chunks = 0, cancelled = false;
  const { ui, nodes, urls } = previewUi(() => ({ ok: true, body: new ReadableStream({
    pull(controller) { chunks++; controller.enqueue(new Uint8Array(1024 * 1024)); },
    cancel() { cancelled = true; },
  }) }));

  await ui.previewFile("movie.mp4");
  expect(cancelled).toBe(true);
  expect(chunks).toBeLessThan(60);
  expect(nodes.previewMeta.textContent).toContain("too large");
  expect(nodes.previewMedia.children).toEqual([]);
  expect(urls.created).toEqual([]);
});

function filesWidthUi(innerWidth: number, stored?: string) {
  const start = html.indexOf("  const filesWidthKey");
  const end = html.indexOf("  $('modelPick').onchange", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const style = new Map<string, string>();
  const storage = new Map(stored === undefined ? [] : [["runtime-demo.files-width", stored]]);
  const ui = runInNewContext(`${html.slice(start, end)}\n({ setFilesWidth, saveFilesWidth, resetFilesWidth, restoreFilesWidth })`, {
    window: { innerWidth }, Math, Number, String,
    document: { documentElement: { style: { setProperty: (name: string, value: string) => style.set(name, value), removeProperty: (name: string) => style.delete(name) } } },
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
  }) as { setFilesWidth: (width: number) => void; saveFilesWidth: () => void; resetFilesWidth: () => void; restoreFilesWidth: () => void };
  return { ui, style, storage };
}

test("Runtime demo lets the files panel be resized within limits, remembered and reset", () => {
  expect(html).toContain("var(--files-width,300px)");
  expect(html).toContain('id="filesResizer"');

  const wide = filesWidthUi(1400);
  wide.ui.setFilesWidth(100);
  expect(wide.style.get("--files-width")).toBe("240px");
  wide.ui.setFilesWidth(5000);
  expect(wide.style.get("--files-width")).toBe("782px");
  wide.ui.setFilesWidth(420); wide.ui.saveFilesWidth();
  expect(wide.storage.get("runtime-demo.files-width")).toBe("420");
  wide.ui.resetFilesWidth();
  expect(wide.style.has("--files-width")).toBe(false);
  expect(wide.storage.has("runtime-demo.files-width")).toBe(false);

  const reopened = filesWidthUi(1400, "500");
  reopened.ui.restoreFilesWidth();
  expect(reopened.style.get("--files-width")).toBe("500px");
  const narrow = filesWidthUi(800, "900");
  narrow.ui.restoreFilesWidth();
  expect(narrow.style.get("--files-width")).toBe("720px");
  const invalid = filesWidthUi(1400, "abc");
  invalid.ui.restoreFilesWidth();
  expect(invalid.style.has("--files-width")).toBe(false);
});

function moveUi(respond: (body: { from: string; to: string }) => Promise<void>) {
  const start = html.indexOf("  let moveSource");
  const end = html.indexOf("  async function removeFile(", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const node = () => ({ textContent: "", value: "", disabled: false, closed: false, shown: false, focus() {}, setSelectionRange() {},
    showModal() { this.shown = true; }, close() { this.closed = true; } });
  const nodes = { moveFrom: node(), moveTo: node(), moveError: node(), moveConfirm: node(), moveDialog: node() };
  const calls: string[] = [], notices: string[] = [];
  const state = { attachments: ["docs/a.txt", "docs/sub/b.txt", "other.txt"], fileCursor: "next" as string | null };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ moveFile, submitMove })`, {
    $: (id: string) => nodes[id as keyof typeof nodes], base: "/v1/workspaces/default", state,
    json: (method: string, body: unknown) => ({ method, body: JSON.stringify(body) }),
    api: async (path: string, init: { body: string }) => { calls.push(path); await respond(JSON.parse(init.body)); },
    renderAttachments: () => { calls.push("attachments"); }, listFiles: async () => { calls.push("list"); },
    notify: (message: string) => notices.push(message), String,
  }) as { moveFile: (path: string) => void; submitMove: (event: { preventDefault: () => void }) => Promise<void> };
  return { ui, nodes, calls, notices, state, submit: () => ui.submitMove({ preventDefault() {} }) };
}

test("Runtime demo moves a directory from an in-page dialog and keeps attachments pointing at it", async () => {
  const bodies: object[] = [];
  const { ui, nodes, calls, notices, state, submit } = moveUi(async (body) => { bodies.push(body); });

  ui.moveFile("docs");
  expect(nodes.moveDialog.shown).toBe(true);
  expect(nodes.moveTo.value).toBe("docs");
  expect(nodes.moveFrom.textContent).toBe("Original path: /workspace/docs");
  nodes.moveTo.value = " archive/docs ";
  await submit();
  expect(bodies).toEqual([{ from: "docs", to: "archive/docs" }]);
  expect(state.attachments).toEqual(["archive/docs/a.txt", "archive/docs/sub/b.txt", "other.txt"]);
  expect(state.fileCursor).toBeNull();
  expect(nodes.moveDialog.closed).toBe(true);
  expect(calls).toEqual(["/v1/workspaces/default/files/move", "attachments", "list"]);
  expect(notices).toEqual(["Moved"]);
});

test("Runtime demo explains why a move was refused and keeps the dialog open", async () => {
  const failure = (status: number, message: string) => async () => { throw Object.assign(new Error(message), { status }); };
  let reply: () => Promise<void> = failure(409, "Target exists");
  const { ui, nodes, calls, state, submit } = moveUi(() => reply());

  ui.moveFile("a.txt");
  nodes.moveTo.value = "a.txt";
  await submit();
  expect(nodes.moveError.textContent).toBe("The new path is the same as the original");
  nodes.moveTo.value = "  ";
  await submit();
  expect(nodes.moveError.textContent).toBe("Enter a new path");
  expect(calls).toEqual([]);
  nodes.moveTo.value = "b.txt";
  await submit();
  expect(nodes.moveError.textContent).toContain("The target already exists");
  reply = failure(404, "Workspace path not found");
  await submit();
  expect(nodes.moveError.textContent).toContain("the parent of the new path does not exist");
  expect(nodes.moveDialog.closed).toBe(false);
  expect(nodes.moveConfirm.disabled).toBe(false);
  expect(state.attachments).toEqual(["docs/a.txt", "docs/sub/b.txt", "other.txt"]);
  expect(state.fileCursor).toBe("next");
});

function mkdirUi(respond: (body: { path: string }) => Promise<void>) {
  const start = html.indexOf("  let mkdirParent");
  const end = html.indexOf("  async function downloadArchive(", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const node = () => ({ textContent: "", value: "", disabled: false, closed: false, shown: false, focus() {},
    showModal() { this.shown = true; }, close() { this.closed = true; } });
  const nodes = { mkdirParent: node(), mkdirName: node(), mkdirError: node(), mkdirConfirm: node(), mkdirDialog: node() };
  const calls: string[] = [], notices: string[] = [];
  const state = { directory: "docs", fileCursor: "next" as string | null };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ createDirectory, submitMkdir })`, {
    $: (id: string) => nodes[id as keyof typeof nodes], base: "/v1/workspaces/default", state,
    json: (method: string, body: unknown) => ({ method, body: JSON.stringify(body) }),
    api: async (path: string, init: { body: string }) => { calls.push(path); await respond(JSON.parse(init.body)); },
    listFiles: async () => { calls.push("list"); }, notify: (message: string) => notices.push(message),
  }) as { createDirectory: () => void; submitMkdir: (event: { preventDefault: () => void }) => Promise<void> };
  return { ui, nodes, calls, notices, state, submit: () => ui.submitMkdir({ preventDefault() {} }) };
}

test("Runtime demo creates a directory from an in-page dialog in the folder it was opened in", async () => {
  const bodies: object[] = [];
  const { ui, nodes, calls, notices, state, submit } = mkdirUi(async (body) => { bodies.push(body); });

  ui.createDirectory();
  expect(nodes.mkdirDialog.shown).toBe(true);
  expect(nodes.mkdirParent.textContent).toBe("Create in: /workspace/docs");
  expect(nodes.mkdirName.value).toBe("");
  nodes.mkdirName.value = " reports ";
  state.directory = "docs/other";
  await submit();
  expect(bodies).toEqual([{ path: "docs/reports" }]);
  expect(nodes.mkdirDialog.closed).toBe(true);
  expect(calls).toEqual(["/v1/workspaces/default/files/directories"]);
  expect(notices).toEqual(["Folder created"]);
});

test("Runtime demo refreshes the list after creating a directory and explains refusals in the dialog", async () => {
  let reply: () => Promise<void> = async () => { throw Object.assign(new Error("exists"), { status: 409 }); };
  const { ui, nodes, calls, state, submit } = mkdirUi(() => reply());

  ui.createDirectory();
  await submit();
  expect(nodes.mkdirError.textContent).toBe("Enter a folder name");
  expect(calls).toEqual([]);
  nodes.mkdirName.value = "a";
  await submit();
  expect(nodes.mkdirError.textContent).toContain("already exists");
  reply = async () => { throw Object.assign(new Error("missing"), { status: 404 }); };
  nodes.mkdirName.value = "x/y";
  await submit();
  expect(nodes.mkdirError.textContent).toContain("The parent folder does not exist");
  expect(nodes.mkdirDialog.closed).toBe(false);
  expect(nodes.mkdirConfirm.disabled).toBe(false);
  expect(state.fileCursor).toBe("next");
  reply = async () => {};
  await submit();
  expect(state.fileCursor).toBeNull();
  expect(calls.at(-1)).toBe("list");
});

type ListNode = { tag: string; type: string; className: string; title: string; textContent: string; dataset: Record<string, string>; label?: string;
  children: ListNode[]; onclick?: () => void; append: (...items: ListNode[]) => void; setAttribute: (name: string, value: string) => void };

function filesUi(pages: { items: object[]; next_cursor?: string | null }[]) {
  const start = html.indexOf("  async function listFiles(");
  const end = html.indexOf("  async function download(", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const node = (tag: string): ListNode => ({ tag, type: "", className: "", title: "", textContent: "", dataset: {}, children: [],
    append(...items) { this.children.push(...items); }, setAttribute(name, value) { if (name === "aria-label") this.label = value; } });
  const list = Object.assign(node("div"), { scrollTop: 0, replaceChildren() { list.children = []; }, contains: () => false, querySelectorAll: () => [] });
  const touched = new Set<string>(), calls: string[] = [], requests: string[] = [], timers: (() => void)[] = [];
  const panel = { hidden: false, classList: { contains: (name: string) => name === "hidden" && panel.hidden } };
  const state = { directory: "", fileCursor: null as string | null, filesSignature: undefined as string | undefined };
  let pending = Promise.resolve(pages[0]), release: () => void = () => {};
  const ui = runInNewContext(`${html.slice(start, end)}\n({ listFiles, checkFiles, scheduleFilesCheck })`, {
    state, base: "/v1/workspaces/default", URLSearchParams, JSON, document: { hidden: false, activeElement: null, createElement: node },
    $: (id: string) => { touched.add(id); return id === "fileList" ? list : id === "files" ? panel : { textContent: "" }; },
    api: async (path: string) => { requests.push(path); const page = await pending; return page; },
    openReference: (path: string) => calls.push("preview " + path), download: (path: string) => calls.push("download " + path),
    attach: () => {}, moveFile: () => {}, removeFile: () => {}, notify: () => {}, extensionError: (error: Error) => error.message,
    setTimeout: (run: () => void) => { timers.push(run); return timers.length; }, clearTimeout: () => {},
  }) as { listFiles: () => Promise<void>; checkFiles: () => Promise<void> | null; scheduleFilesCheck: () => void };
  const hold = (page: { items: object[] }) => { pending = new Promise((resolve) => { release = () => resolve(page); }); return () => release(); };
  return { ui, list, touched, calls, requests, timers, panel, state, setPage: (page: { items: object[] }) => { pending = Promise.resolve(page); }, hold };
}

const fileItem = (name: string, type = "file", size = 1) => ({ name, type, size, modified_at: "2026-11-30T00:00:00Z" });

test("Runtime demo keeps an open preview intact when a file-list reload finishes after it opened", async () => {
  // The preview section belongs to the dialog in the markup, and a list reload never reaches it.
  const dialog = html.slice(html.indexOf('<dialog class="model-dialog preview-dialog" id="refDialog"'));
  expect(dialog.slice(0, dialog.indexOf("</dialog>"))).toContain('id="filePreview"');
  const { ui, touched, hold } = filesUi([{ items: [fileItem("a.txt")] }]);
  const finish = hold({ items: [fileItem("a.txt"), fileItem("b.txt")] });
  const reload = ui.listFiles();
  finish();
  await reload;
  expect([...touched].filter((id) => /preview|refDialog|refBody/i.test(id))).toEqual([]);
});

test("Runtime demo gives every file row separate native buttons for opening and each action", async () => {
  const { ui, list, calls } = filesUi([{ items: [fileItem("docs", "directory"), fileItem("a.txt")] }]);
  await ui.listFiles();
  const row = list.children[1]!;
  expect(row.tag).toBe("div");
  const [open, ...actions] = row.children;
  expect(open!.tag).toBe("button");
  expect(open!.children.every((child) => child.tag === "span")).toBe(true);
  expect(actions.map((button) => [button.tag, button.type, button.label])).toEqual([
    ["button", "button", "Attach to next message: a.txt"], ["button", "button", "Preview: a.txt"], ["button", "button", "Download: a.txt"],
    ["button", "button", "Move/rename: a.txt"], ["button", "button", "Delete: a.txt"]]);
  open!.onclick?.();
  actions[2]!.onclick?.();
  expect(calls).toEqual(["preview a.txt", "download a.txt"]);
});

test("Runtime demo refreshes the file list on its own only when the workspace changed", async () => {
  const { ui, list, requests, timers, panel, setPage } = filesUi([{ items: [fileItem("a.txt")] }]);
  await ui.listFiles();
  expect(list.children).toHaveLength(1);
  list.scrollTop = 40;
  await ui.checkFiles();
  expect(requests).toHaveLength(2);
  expect(list.children).toHaveLength(1);
  setPage({ items: [fileItem("a.txt", "file", 2), fileItem("b.txt")] });
  ui.scheduleFilesCheck();
  timers.at(-1)!();
  await ui.checkFiles();
  expect(list.children).toHaveLength(2);
  expect(list.scrollTop).toBe(40);
  panel.hidden = true;
  const before = requests.length;
  await ui.checkFiles();
  expect(requests).toHaveLength(before);
  expect(html).toContain("scheduleFilesCheck(); }");
  expect(html).toContain("setInterval(() => { void checkFiles(); }, 5000)");
});

function memoryUi(notes: { id: string; text: string; thread_id: string; delivered: boolean }[], enabled = true) {
  const start = html.indexOf("  let memoryBusy");
  const end = html.indexOf("  let mkdirParent", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  type Node = { tag: string; textContent: string; className: string; type: string; checked: boolean; disabled: boolean;
    shown: boolean; closed: boolean; children: Node[]; onclick?: () => void; error: boolean };
  const node = (tag = "div"): Node => ({ tag, textContent: "", className: "", type: "", checked: false, disabled: false,
    shown: false, closed: false, children: [], error: false });
  const element = (tag: string) => Object.assign(node(tag), { append(this: Node, ...items: Node[]) { this.children.push(...items); } });
  const nodes: Record<string, Node> = Object.fromEntries(["memoryEnabled", "refreshMemory", "clearMemory", "memoryStatus",
    "memorySwitchHint", "memoryCount", "memoryDialog"].map((id) => [id, node()]));
  const buttons = (item: Node): Node[] => item.tag === "button" ? [item] : item.children.flatMap(buttons);
  const list = Object.assign(node("ul"), { replaceChildren(this: Node, ...items: Node[]) { this.children = items; },
    querySelectorAll(this: Node) { return this.children.flatMap(buttons); } });
  const calls: string[] = [], opened: string[] = [];
  let store = { enabled, notes: [...notes] }, fail = 0;
  const api = async (path: string, init: { method?: string; body?: string } = {}) => {
    calls.push((init.method ?? "GET") + " " + path);
    if (fail) throw Object.assign(new Error("HTTP " + fail), { status: fail });
    if (path.endsWith("/memory/settings")) {
      if (init.method === "PATCH") store.enabled = JSON.parse(init.body!).enabled; // PATCH always carries a JSON body.
      return { enabled: store.enabled };
    }
    if (init.method === "DELETE") {
      store.notes = path.endsWith("/memory") ? [] : store.notes.filter((note) => !path.endsWith("/" + note.id));
      return null;
    }
    return { items: store.notes.map((note) => ({ ...note, turn_id: "turn", created_at: "2026-11-07T00:00:00Z",
      updated_at: "2026-11-07T00:00:00Z", expires_at: "2026-11-21T00:00:00Z" })), next_cursor: null };
  };
  const confirms: string[] = [];
  const ui = runInNewContext(`${html.slice(start, end)}\n({ openMemory, deleteMemoryNote, clearMemory, switchMemory })`, {
    $: (id: string) => id === "memoryList" ? list : Object.assign(nodes[id], { showModal() { this.shown = true; }, close() { this.closed = true; },
      classList: { toggle: (_: string, on: boolean) => { nodes[id].error = on; } } }),
    document: { createElement: element }, base: "/v1/workspaces/default", api, askConfirm: async ({ title }: { title: string }) => { confirms.push(title); return true; },
    json: (method: string, body: unknown) => ({ method, body: JSON.stringify(body) }),
    state: { threads: [{ id: "thread-a", title: "Trip plan" }] }, titleFor: (thread: { id: string; title?: string }) => thread.title || "Chat " + thread.id.slice(0, 8),
    selectThread: async (id: string) => { opened.push(id); },
  }) as { openMemory: () => void; deleteMemoryNote: (id: string) => Promise<void>; clearMemory: () => Promise<void>; switchMemory: () => Promise<void> };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { ui, nodes, list, calls, opened, confirms, settle, failWith: (status: number) => { fail = status; } };
}

test("Runtime demo lists memory notes as text, opens the chat that wrote one and deletes one", async () => {
  const { ui, nodes, list, calls, opened, settle, failWith } = memoryUi([
    { id: "12", text: "<b>Prefers metric units</b>", thread_id: "thread-a", delivered: true },
    { id: "7", text: "Old note", thread_id: "thread-gone-0000", delivered: false },
  ]);

  ui.openMemory();
  await settle();
  expect(nodes.memoryDialog.shown).toBe(true);
  expect(nodes.memoryEnabled.checked).toBe(true);
  expect(nodes.memoryCount.textContent).toBe("2 notes, 1 without room in the next snapshot");
  const [first, second] = list.children;
  expect(first.children[0].textContent).toBe("<b>Prefers metric units</b>");
  expect(first.children[1].textContent).toStartWith("#12 · In the next snapshot · Written in Trip plan · ");
  expect(second.children[1].textContent).toStartWith("#7 · No room in the next snapshot · Written in Chat thread-g · ");
  expect(second.children[2].children.map((button) => button.textContent)).toEqual(["Delete"]);

  first.children[2].children[0].onclick!(); // "Open chat" exists because thread-a is a known chat.
  expect(nodes.memoryDialog.closed).toBe(true);
  expect(opened).toEqual(["thread-a"]);

  await ui.deleteMemoryNote("12");
  expect(calls.slice(2)).toEqual(["DELETE /v1/workspaces/default/memory/12", "GET /v1/workspaces/default/memory/settings", "GET /v1/workspaces/default/memory"]);
  expect(list.children.length).toBe(1);
  expect(nodes.memoryStatus.textContent).toBe("Note #12 deleted");

  failWith(404);
  await ui.deleteMemoryNote("7");
  expect(nodes.memoryStatus.textContent).toBe("Note #7 was already deleted or has expired");
  expect(nodes.memoryStatus.error).toBe(true);
});

test("Runtime demo switches short-term memory off and deletes all notes", async () => {
  const { ui, nodes, list, calls, confirms, settle } = memoryUi([{ id: "3", text: "n", thread_id: "thread-a", delivered: true }]);
  ui.openMemory();
  await settle();

  nodes.memoryEnabled.checked = false;
  await ui.switchMemory();
  expect(calls).toContain("PATCH /v1/workspaces/default/memory/settings");
  expect(nodes.memoryEnabled.checked).toBe(false);
  expect(nodes.memorySwitchHint.textContent).toStartWith("Off: no turn gets a snapshot");
  expect(nodes.memoryStatus.textContent).toBe("Short-term memory switched off");
  expect(list.children.length).toBe(1);

  await ui.clearMemory();
  expect(confirms.at(-1)).toStartWith("Delete all 1 notes");
  expect(calls).toContain("DELETE /v1/workspaces/default/memory");
  expect(list.children.length).toBe(0);
  expect(nodes.clearMemory.disabled).toBe(true);
  expect(nodes.memoryCount.textContent).toStartWith("No notes yet.");
});

test("Runtime demo lists the open folder's files after @, filters as you type, and attaches the pick", async () => {
  const start = html.indexOf("  // Typing @ at a word start");
  const end = html.indexOf("  async function upload(", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);

  const requests: string[] = [];
  const classes = new Set<string>(["hidden"]);
  const rows: { textContent: string; className: string }[] = [];
  const box = { classList: { add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name), contains: (name: string) => classes.has(name) },
    replaceChildren() { rows.length = 0; }, append(row: { textContent: string; className: string }) { rows.push(row); } };
  const input = { value: "see @re", selectionStart: 7, selectionEnd: 7, focus() {} };
  const state = { directory: "docs", attachments: [] as string[] };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ updateMention, mentionKey })`, {
    state, $: (id: string) => id === "mention" ? box : input, base: "/v1/workspaces/default", URLSearchParams,
    document: { createElement: () => ({ textContent: "", className: "", setAttribute() {} }) }, notify: () => {},
    attach: (path: string) => { state.attachments.push(path); return true; },
    api: async (path: string) => { requests.push(path); return { next_cursor: null, items: [
      { name: "readme.md", type: "file" }, { name: "report.md", type: "file" }, { name: "notes.md", type: "file" }, { name: "reports", type: "directory" }] }; },
  }) as { updateMention: () => Promise<void>; mentionKey: (event: { key: string; isComposing?: boolean }) => boolean };

  await ui.updateMention();
  expect(requests).toEqual(["/v1/workspaces/default/files?path=docs&limit=100"]);
  expect(rows.map((row) => row.textContent)).toEqual(["📎 readme.md", "📎 report.md"]);
  expect(classes.has("hidden")).toBe(false);

  input.value = "see @rep"; input.selectionStart = input.selectionEnd = 8;
  await ui.updateMention();
  expect(requests).toHaveLength(1);
  expect(rows.map((row) => row.textContent)).toEqual(["📎 report.md"]);

  expect(ui.mentionKey({ key: "Enter" })).toBe(true);
  expect(state.attachments).toEqual(["docs/report.md"]);
  expect(input.value).toBe("see ");
  expect(classes.has("hidden")).toBe(true);

  input.value = "mail a@b"; input.selectionStart = input.selectionEnd = 8;
  await ui.updateMention();
  expect(requests).toHaveLength(1);
  expect(ui.mentionKey({ key: "Enter" })).toBe(false);
});

test("Runtime demo uploads pasted screenshots as named files and leaves text paste alone", () => {
  const start = html.indexOf("  // Pasting a screenshot");
  const end = html.indexOf("  async function upload(", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);

  const uploads: { files: { name: string; type: string }[]; folder: boolean }[] = [];
  const ui = runInNewContext(`${html.slice(start, end)}\n({ pasteImages })`, {
    File, Date, upload: async (input: { files: { name: string; type: string }[] }, folder: boolean) => { uploads.push({ files: input.files, folder }); },
  }) as { pasteImages: (event: unknown) => void };
  const paste = (files: File[]) => { const event = { clipboardData: { files }, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }; ui.pasteImages(event); return event; };

  expect(paste([]).defaultPrevented).toBe(false);
  expect(paste([new File(["x"], "a.txt", { type: "text/plain" })]).defaultPrevented).toBe(false);
  expect(uploads).toHaveLength(0);

  expect(paste([new File(["x"], "image.png", { type: "image/png" })]).defaultPrevented).toBe(true);
  expect(uploads[0].folder).toBe(false);
  expect(uploads[0].files[0].name).toMatch(/^screenshot-\d{8}-\d{6}\.png$/);
  paste([new File(["x"], "image.png", { type: "image/png" }), new File(["y"], "image.jpg", { type: "image/jpeg" })]);
  expect(uploads[1].files.map((file) => file.name.replace(/\d{8}-\d{6}/, "T"))).toEqual(["screenshot-T-1.png", "screenshot-T-2.jpeg"]);
});

test("Runtime demo shows a turn's summed tokens under its last reply", async () => {
  const start = html.indexOf("  function renderMessages()");
  const end = html.indexOf("  function updateControls()", start);
  type El = { tag: string; className: string; textContent: string; children: El[]; append: (...items: El[]) => void };
  const createElement = (tag: string): El => ({ tag, className: "", textContent: "", children: [],
    append(...items) { this.children.push(...items); } });
  const area = { children: [] as El[], scrollTop: 0, scrollHeight: 0,
    replaceChildren(...lists: { nodes: El[] }[]) { this.children = lists.flatMap((list) => list.nodes); } };
  const state = { turns: new Map(), messages: [
    { role: "assistant", text: "step", turn_id: "t1" }, { role: "assistant", text: "answer", turn_id: "t1" },
  ] };
  const paths: string[] = [];
  const tokens = { input: 100, output: 30, reasoning: 5, cache_read: 900, cache_write: 0, complete: true };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ renderMessages })`, {
    state, base: "/v1/workspaces/default", $: () => area, document: { createElement, createDocumentFragment },
    api: async (path: string) => { paths.push(path); return { tokens }; },
  }) as { renderMessages: () => void };

  ui.renderMessages();
  const rows = area.children;
  const usageOf = (row: El) => row.children[1]!.children.find((node) => node.className === "usage");
  expect(usageOf(rows[0]!)).toBeUndefined();
  const line = usageOf(rows[1]!)!;
  await Promise.resolve(); await Promise.resolve();
  expect(paths).toEqual(["/v1/workspaces/default/turns/t1"]);
  expect(line.textContent).toBe("Input 100 · Cached input 900 · Output 30 · Reasoning 5");
});

test("Runtime demo reads a turn's usage once, even when it has none or the read fails", async () => {
  const start = html.indexOf("  function renderMessages()");
  const end = html.indexOf("  function updateControls()", start);
  const createElement = () => ({ className: "", textContent: "", append() {} });
  const area = { replaceChildren() {}, scrollTop: 0, scrollHeight: 0 };
  const state = { turns: new Map(), messages: [
    { role: "assistant", text: "no usage", turn_id: "t1" }, { role: "assistant", text: "gone", turn_id: "t2" },
  ] };
  const paths: string[] = [];
  const ui = runInNewContext(`${html.slice(start, end)}\n({ renderMessages })`, {
    state, base: "/v1/workspaces/default", $: () => area, document: { createElement, createDocumentFragment },
    api: async (path: string) => { paths.push(path); if (path.endsWith("/t2")) throw new Error("Not found"); return { tokens: null }; },
  }) as { renderMessages: () => void };

  ui.renderMessages();
  await Promise.resolve(); await Promise.resolve();
  ui.renderMessages();
  await Promise.resolve(); await Promise.resolve();
  expect(paths).toEqual(["/v1/workspaces/default/turns/t1", "/v1/workspaces/default/turns/t2"]);
});

test("Runtime demo takes a watched turn's usage from its terminal event, not from a read", async () => {
  const render = html.slice(html.indexOf("  function renderMessages()"), html.indexOf("  function updateControls()"));
  const finish = html.slice(html.indexOf("  async function finishTurn("), html.indexOf("  // The agent generates the title"));
  type El = { className: string; textContent: string; children: El[]; append: (...items: El[]) => void };
  const createEl = (): El => ({ className: "", textContent: "", children: [], append(...items) { this.children.push(...items); } });
  const area = { children: [] as El[], scrollTop: 0, scrollHeight: 0,
    replaceChildren(...lists: { nodes: El[] }[]) { this.children = lists.flatMap((list) => list.nodes); } };
  const live = { role: "assistant", text: "answer", usage_turn: "t2" };
  const active = { id: "t2", threadId: "th", user: null, reply: { role: "assistant", text: "" }, done: false, parts: new Map(), tools: new Map(), subagents: new Map(), approvals: [] };
  // t1 is a history turn still running when the page read it; its read returns after the terminal event.
  const state = { threadId: "th", turns: new Map([["th", active]]), outcomes: new Map(), messages: [
    { role: "assistant", text: "earlier", turn_id: "t1" }, live,
  ] };
  const paths: string[] = [];
  let answerT1: (turn: object) => void = () => undefined;
  const ui = runInNewContext(`${render}\n${finish}\n({ renderMessages, finishTurn })`, {
    state, scheduleFilesCheck: () => {}, base: "/v1/workspaces/default", $: () => area, document: { createElement: createEl, createDocumentFragment },
    api: (path: string) => { paths.push(path); return new Promise((resolve) => { answerT1 = resolve; }); },
    terminal: () => true, subagentMeta: () => "", endedText: () => "Cancelled",
    updateControls() {}, selectThread: async () => undefined, refreshTitle() {}, refreshModelChoices: async () => undefined,
  }) as { renderMessages: () => void; finishTurn: (active: object, turn: object) => Promise<void> };
  const usageOf = (index: number) => area.children[index]!.children[1]!.children.find((node) => node.className === "usage")!;
  const tokens = { input: 7, output: 3, reasoning: 0, cache_read: 0, cache_write: 0, complete: false };

  ui.renderMessages();
  expect(paths).toEqual(["/v1/workspaces/default/turns/t1"]);
  await ui.finishTurn(active, { status: "cancelled", tokens });
  await ui.finishTurn({ ...active, id: "t1", done: false }, { status: "cancelled", tokens });
  answerT1({ tokens: null });
  await Promise.resolve(); await Promise.resolve();
  ui.renderMessages();
  expect(usageOf(0).textContent).toBe("Input 7 · Cached input 0 · Output 3 · incomplete");
  expect(usageOf(1).textContent).toBe("Input 7 · Cached input 0 · Output 3 · incomplete");
  expect(paths).toEqual(["/v1/workspaces/default/turns/t1"]);
});

function renameDialogHarness() {
  const slice = (from: string, to: string) => {
    const start = html.indexOf(from), end = html.indexOf(to, start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    return html.slice(start, end);
  };
  type Node = { tag: string; className: string; textContent: string; title: string; type: string; children: Node[]; attributes: Record<string, string>;
    focused?: boolean; focus(): void; getAttribute(name: string): string | undefined;
    onclick?: (event: { stopPropagation(): void }) => void; append(...items: Node[]): void; setAttribute(name: string, value: string): void };
  const element = (tag: string): Node => ({ tag, className: "", textContent: "", title: "", type: "", children: [],
    attributes: {}, focus() { this.focused = true; }, getAttribute(name) { return this.attributes[name]; },
    append(...items) { this.children.push(...items); }, setAttribute(name, value) { this.attributes[name] = value; } });
  const list = { rows: [] as Node[], replaceChildren() { this.rows = []; }, append(row: Node) { this.rows.push(row); } };
  type Control = {
    value: string; textContent: string; disabled: boolean; open: boolean; focused: boolean; selected: boolean;
    onclick?: () => void; onsubmit?: (event: { preventDefault(): void }) => void;
    oncancel?: (event: { preventDefault(): void }) => void; onclose?: () => void;
    onkeydown?: (event: { key: string; isComposing?: boolean; preventDefault(): void }) => void;
    showModal(): void; close(): void; focus(): void; select(): void;
  };
  const control = (): Control => ({
    value: "", textContent: "", disabled: false, open: false, focused: false, selected: false,
    showModal() { this.open = true; }, close() { this.open = false; this.onclose?.(); },
    focus() { this.focused = true; }, select() { this.selected = true; },
  });
  const controls: Record<string, Control> = Object.fromEntries(
    ["renameDialog", "renameForm", "renameTitle", "renameError", "renameConfirm", "renameCancel", "newThread"].map((id) => [id, control()]));
  const state = { threadId: null as string | null, messages: [], turns: new Map(), threads: [
    { id: "ordinary-thread", title: "Old title", schedule_id: null, updated_at: "2026-11-17T00:00:00Z", active_turn_id: "turn-1" },
    { id: "schedule-thread", title: "Reminder", schedule_id: "schedule-1", updated_at: "2026-11-17T00:00:00Z", active_turn_id: null },
  ] };
  const calls: string[] = [], toasts: string[] = [], updates: string[] = [];
  const response = { status: 200, message: "Thread not found", gate: null as Promise<void> | null, refreshFails: false };
  let reloads = 0;
  const ui = runInNewContext(`${slice("  function titleFor(", "  function renderMessages()")}
${slice("  let renameTarget", "  // The trajectory viewer")}
${slice("  $('renameForm').onsubmit", "  $('moveForm').onsubmit")}
({ renderThreads, renameThread, submitRename })`, {
    state, document: { createElement: element, querySelectorAll: (selector: string) => {
      expect(selector).toBe('.thread .rename');
      return list.rows.flatMap((row) => row.children.filter((child) => child.title === "Rename chat"));
    } }, $: (id: string) => {
      if (id === "threads") return list;
      if (!controls[id]) throw new Error("Unexpected control: " + id);
      return controls[id];
    }, base: "/v1/workspaces/default",
    json: (method: string, body: unknown) => ({ method, body: JSON.stringify(body) }),
    prompt: () => { throw new Error("prompt() is not supported."); },
    notify: (text: string) => { toasts.push(text); },
    updateControls: () => { updates.push("updateControls"); ui.renderThreads(); }, loadThreads: async () => {
      reloads++;
      if (response.refreshFails) throw new Error("Refresh unavailable");
    },
    selectThread: async () => {}, deleteThread: async () => {},
    api: async (path: string, init: { method: string; body: string }) => {
      calls.push(`${init.method} ${path} ${init.body}`);
      if (response.gate) await response.gate;
      if (response.status !== 200) throw Object.assign(new Error(response.message), { status: response.status });
      return { ...state.threads[0], title: JSON.parse(init.body).title };
    },
  }) as { renderThreads(): void; renameThread(id: string): void; submitRename(event: { preventDefault(): void }): Promise<void> };
  return { ui, list, controls, state, calls, toasts, updates, response, reloads: () => reloads,
    submit: () => ui.submitRename({ preventDefault() {} }) };
}

test("Runtime demo shows a chat's status mark in its own box, apart from the title, so English and Chinese titles get the same mark", () => {
  const h = renameDialogHarness();
  h.state.threads[1]!.title = "会议提醒";
  h.state.turns.set("ordinary-thread", {});
  h.ui.renderThreads();
  const names = h.list.rows.map((row) => row.children[0]!.children.map((part) => [part.className, part.textContent]));
  expect(names).toEqual([[["mark", "◆"], ["", "Old title"]], [["mark", "◇"], ["", "会议提醒"]]]);
  expect(html).toContain(".thread .mark{display:inline-block;");
});

test("Runtime demo opens a page-owned rename dialog and updates only the ordinary chat title", async () => {
  const h = renameDialogHarness();
  expect(html).toMatch(/<dialog[^>]*id="renameDialog"[^>]*aria-labelledby="renameHeading"/);
  expect(html).toContain('<label for="renameTitle">Chat title</label>');
  expect(html).not.toContain("prompt('Rename chat'");
  expect(typeof h.controls.renameForm!.onsubmit).toBe("function");
  h.ui.renderThreads();
  const actions = h.list.rows.map((row) => row.children.map((child) => child.title).filter(Boolean));
  expect(actions).toEqual([["Rename chat", "Delete chat"], ["Delete chat"]]);
  for (const row of h.list.rows) {
    expect(row.tag).toBe("div");
    for (const child of row.children) {
      expect(child).toMatchObject({ tag: "button", type: "button" });
      if (child.title) expect(child.attributes["aria-label"]).toBe(child.title);
    }
  }
  let stopped = false;
  h.list.rows[0]!.children.find((child) => child.title === "Rename chat")!.onclick!({ stopPropagation() { stopped = true; } });
  expect(stopped).toBe(true);
  expect(h.controls.renameDialog!.open).toBe(true);
  expect(h.controls.renameTitle).toMatchObject({ value: "Old title", focused: true, selected: true });
  expect(h.calls).toEqual([]);

  const before = { ...h.state.threads[0]! };
  h.controls.renameTitle!.value = " Renamed 中文 ";
  await h.submit();
  expect(h.calls).toEqual(['PATCH /v1/workspaces/default/threads/ordinary-thread {"title":" Renamed 中文 "}']);
  expect(h.state.threads[0]).toEqual({ ...before, title: " Renamed 中文 " });
  expect(h.updates).toEqual(["updateControls"]);
  expect(h.toasts).toEqual(["Chat renamed"]);
  expect(h.controls.renameDialog!.open).toBe(false);
});

test("Runtime demo rename cancellation, unchanged and blank input never write", async () => {
  const h = renameDialogHarness();
  h.ui.renameThread("schedule-thread"); h.ui.renameThread("missing");
  expect(h.controls.renameDialog!.open).toBe(false);
  h.ui.renameThread("ordinary-thread");
  h.controls.renameTitle!.value = " \t ";
  await h.submit();
  expect(h.controls.renameError!.textContent).toBe("A chat title cannot be blank");
  expect(h.controls.renameDialog!.open).toBe(true);
  h.controls.renameCancel!.onclick!();
  expect(h.controls.renameDialog!.open).toBe(false);
  await h.submit();
  h.ui.renameThread("ordinary-thread");
  await h.submit();
  expect(h.controls.renameDialog!.open).toBe(false);
  h.ui.renameThread("ordinary-thread");
  let prevented = false;
  h.controls.renameDialog!.oncancel!({ preventDefault() { prevented = true; } });
  expect(prevented).toBe(false);
  h.controls.renameDialog!.onkeydown!({ key: "Escape", preventDefault() { prevented = true; } });
  expect(prevented).toBe(true);
  expect(h.controls.renameDialog!.open).toBe(false);
  await h.submit();
  expect(h.calls).toEqual([]);
});

test("Runtime demo restores rename focus after save or a list refresh and falls back when the chat disappears", async () => {
  for (const action of ["save", "cancel", "escape", "native-cancel", "missing"] as const) {
    const h = renameDialogHarness();
    h.ui.renderThreads();
    const original = h.list.rows[0]!.children.find((child) => child.title === "Rename chat")!;
    h.ui.renameThread("ordinary-thread");
    if (action === "save") {
      h.controls.renameTitle!.value = "Saved";
      await h.submit();
    } else {
      if (action === "missing") h.state.threads = h.state.threads.filter((thread) => thread.id !== "ordinary-thread");
      h.ui.renderThreads();
      if (action === "escape") h.controls.renameDialog!.onkeydown!({ key: "Escape", preventDefault() {} });
      else if (action === "native-cancel") {
        h.controls.renameDialog!.oncancel!({ preventDefault() { throw new Error("Idle cancellation prevented"); } });
        h.controls.renameDialog!.close();
      } else h.controls.renameCancel!.onclick!();
    }
    expect(original.focused).not.toBe(true);
    if (action === "missing") expect(h.controls.newThread!.focused).toBe(true);
    else {
      const current = h.list.rows[0]!.children.find((child) => child.title === "Rename chat")!;
      expect(current).not.toBe(original);
      expect(current.focused).toBe(true);
    }
    expect(h.calls).toHaveLength(action === "save" ? 1 : 0);
  }
});

test("Runtime demo leaves composing Escape to the input method without closing or writing", () => {
  const h = renameDialogHarness();
  h.ui.renameThread("ordinary-thread");
  h.controls.renameTitle!.value = "未完成输入";
  let prevented = false;
  h.controls.renameDialog!.onkeydown!({ key: "Escape", isComposing: true, preventDefault() { prevented = true; } });
  expect(prevented).toBe(false);
  expect(h.controls.renameDialog!.open).toBe(true);
  expect(h.controls.renameTitle!.value).toBe("未完成输入");
  expect(h.calls).toEqual([]);
  h.controls.renameDialog!.onkeydown!({ key: "Escape", isComposing: false, preventDefault() { prevented = true; } });
  expect(prevented).toBe(true);
  expect(h.controls.renameDialog!.open).toBe(false);
});

test("Runtime demo rename locks its target and prevents duplicate writes or dismissal while saving", async () => {
  const h = renameDialogHarness();
  let release!: () => void;
  h.response.gate = new Promise((resolve) => { release = resolve; });
  h.ui.renameThread("ordinary-thread");
  h.controls.renameTitle!.value = "Pending title";
  const pending = h.submit();
  for (const id of ["renameTitle", "renameConfirm", "renameCancel"]) expect(h.controls[id]!.disabled).toBe(true);
  h.state.threadId = "another-thread";
  h.ui.renameThread("schedule-thread");
  h.controls.renameForm!.onsubmit!({ preventDefault() {} });
  h.controls.renameCancel!.onclick!();
  let prevented = false;
  h.controls.renameDialog!.oncancel!({ preventDefault() { prevented = true; } });
  expect(prevented).toBe(true);
  prevented = false;
  h.controls.renameDialog!.onkeydown!({ key: "Escape", preventDefault() { prevented = true; } });
  expect(prevented).toBe(true);
  expect(h.controls.renameDialog!.open).toBe(true);
  expect(h.calls).toHaveLength(1);
  release(); await pending;
  expect(h.calls[0]).toContain("/threads/ordinary-thread");
  expect(h.state.threads[0]!.title).toBe("Pending title");
  expect(h.controls.renameDialog!.open).toBe(false);
  for (const id of ["renameTitle", "renameConfirm", "renameCancel"]) expect(h.controls[id]!.disabled).toBe(false);
});

test("Runtime demo rename preserves failed input for retry and refreshes a missing chat explicitly", async () => {
  const h = renameDialogHarness();
  h.response.status = 500; h.response.message = "Server unavailable";
  h.ui.renameThread("ordinary-thread"); h.controls.renameTitle!.value = "Retry title";
  await h.submit();
  expect(h.controls.renameError!.textContent).toBe("Rename failed: Server unavailable");
  expect(h.controls.renameTitle).toMatchObject({ value: "Retry title", disabled: false });
  expect(h.controls.renameDialog!.open).toBe(true);
  expect(h.state.threads[0]!.title).toBe("Old title");
  h.response.status = 200;
  await h.submit();
  expect(h.calls).toHaveLength(2);
  expect(h.state.threads[0]!.title).toBe("Retry title");
  expect(h.controls.renameDialog!.open).toBe(false);

  for (const refreshFails of [false, true]) {
    const missing = renameDialogHarness();
    missing.response.status = 404; missing.response.refreshFails = refreshFails;
    missing.ui.renameThread("ordinary-thread"); missing.controls.renameTitle!.value = "Deleted title";
    await missing.submit();
    expect(missing.controls.renameDialog!.open).toBe(false);
    expect(missing.reloads()).toBe(1);
    expect(missing.toasts.at(-1)).toBe("Rename failed: Thread not found"
      + (refreshFails ? "; failed to refresh chats: Refresh unavailable" : ""));
  }
});

type QNode = { tagName: string; type?: string; className: string; value: string; textContent: string; disabled: boolean; children: QNode[];
  dataset: Record<string, string>; oninput?: () => void; onclick?: () => void; listeners: Record<string, () => void>;
  addEventListener: (type: string, listener: () => void) => void; append: (...items: (QNode | string)[]) => void };
const qnode = (tagName: string): QNode => ({ tagName, className: "", value: "", textContent: "", disabled: false, children: [], dataset: {},
  listeners: {}, addEventListener(type, listener) { this.listeners[type] = listener; },
  append(...items) { for (const item of items) if (typeof item !== "string") this.children.push(item); } });
const descendants = (from: QNode): QNode[] => from.children.flatMap((child) => [child, ...descendants(child)]);
/** The demo's question row, rendered in place of the question tool call. */
function questionRow(active: object, message: object, posts: unknown[] = []) {
  const start = html.indexOf("  function questionCard(active, batch)");
  const end = html.indexOf("  async function loadApprovals(active)", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const row = qnode("div");
  const context = {
    state: { turns: new Map([["t1", active]]), threadId: "t1" }, document: { createElement: qnode }, notify: () => {},
    json: (method: string, body: unknown) => ({ method, body }), setTimeout: (run: () => void) => run(),
    api: async (_path: string, init?: { body: unknown }) => { if (init) posts.push(init.body); return { items: (active as { questions: unknown[] }).questions }; },
    toolCard: () => qnode("details"), toolMeta: () => "", insertLive: () => {},
    renderMessages: () => { row.children = [ui.questionView(message)]; },
  };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ questionView })`, context) as { questionView: (message: object) => QNode };
  context.renderMessages();
  return row;
}

test("Runtime demo asks one question at a time in the message list, advances a single choice at once, keeps the step across re-renders, and can go back, skip or reject", async () => {
  const posts: unknown[] = [];
  const batch = { id: "q1", tool_call_id: "call-1", expires_at: "2026-01-01T00:10:00Z", questions: [
    { header: "Format", question: "Which format?", options: [{ label: "PDF", description: "Portable" }, { label: "DOCX", description: "Editable" }], multiple: false, custom: false },
    { header: "Pages", question: "Which pages?", options: [{ label: "All", description: "" }, { label: "First", description: "" }], multiple: true, custom: true },
    { header: "Name", question: "File name?", options: [], multiple: false, custom: true },
  ] };
  const active = { id: "turn-1", threadId: "t1", done: false, questions: [batch], questionBusy: new Set(), questionDrafts: new Map() };
  const row = questionRow(active, { role: "tool", tool: "question", tool_call_id: "call-1", status: "running" }, posts);
  const shown = () => descendants(row).find((item) => item.className === "q-text")!.textContent;
  const option = (label: string) => descendants(row).find((item) => item.className.split(" ")[0] === "q-option" &&
    descendants(item).some((child) => child.className === "q-label" && child.textContent === label))!;
  const button = (label: string) => descendants(row).find((item) => item.tagName === "button" && item.textContent === label);
  const custom = () => descendants(row).find((item) => item.className === "q-custom")!;

  expect(shown()).toBe("Which format?");
  expect(descendants(row).filter((item) => item.className === "q-text")).toHaveLength(1);
  expect(button("Next")).toBeUndefined(); // a single choice without free text advances when chosen
  option("DOCX").onclick!();
  expect(shown()).toBe("Which pages?");
  button("Back")!.onclick!();
  expect(shown()).toBe("Which format?");
  expect(option("DOCX").className).toContain("selected");
  option("DOCX").onclick!();
  expect(button("Next")!.disabled).toBe(true);
  option("All").onclick!();
  option("First").onclick!();
  option("All").onclick!();
  custom().value = " A4 "; custom().oninput!();
  expect(custom().dataset.question).toBe("q1:1"); // the list restores focus to this box after a re-render
  button("Next")!.onclick!();
  expect(shown()).toBe("File name?");
  button("Skip")!.onclick!(); // the last question: skipping it submits the batch
  await Bun.sleep(0);
  button("Reject")!.onclick!();
  await Bun.sleep(0);
  expect(posts).toEqual([{ reply: "answer", answers: [["DOCX"], ["First", "A4"], []] }, { reply: "reject" }]);
});

test("Runtime demo answers a single-choice question with free text with the last-used of option and typed text, keeping the text", async () => {
  const posts: unknown[] = [];
  const batch = { id: "q1", tool_call_id: "call-1", expires_at: "2026-01-01T00:10:00Z", questions: [
    { header: "Name", question: "Meeting name?", options: [{ label: "Weekly", description: "" }, { label: "Custom", description: "" }], multiple: false, custom: true },
    { header: "Room", question: "Which room?", options: [{ label: "A", description: "" }], multiple: false, custom: true },
  ] };
  const active = { id: "turn-1", threadId: "t1", done: false, questions: [batch], questionBusy: new Set(), questionDrafts: new Map() };
  const row = questionRow(active, { role: "tool", tool: "question", tool_call_id: "call-1", status: "running" }, posts);
  const option = (label: string) => descendants(row).find((item) => item.className.split(" ")[0] === "q-option" &&
    descendants(item).some((child) => child.className === "q-label" && child.textContent === label))!;
  const custom = () => descendants(row).find((item) => item.className.split(" ")[0] === "q-custom")!;
  const button = (label: string) => descendants(row).find((item) => item.tagName === "button" && item.textContent === label)!;

  option("Custom").onclick!();
  custom().value = "123"; custom().oninput!();
  expect(option("Custom").className).not.toContain("selected");
  button("Next").onclick!();
  custom().value = "B2"; custom().oninput!();
  option("A").onclick!(); // the typed text stays, inactive, while the option is chosen
  expect(custom()).toMatchObject({ value: "B2", className: "q-custom inactive" });
  button("Submit").onclick!();
  await Bun.sleep(0);
  expect(posts).toEqual([{ reply: "answer", answers: [["123"], ["A"]] }]);
});

test("Runtime demo does not rebuild the message list while an input method composes in a question box, and renders once it ends", () => {
  const slice = (from: string, to: string) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));
  const batch = { id: "q1", tool_call_id: "call-1", expires_at: "2026-01-01T00:10:00Z", questions: [
    { header: "Name", question: "Meeting name?", options: [{ label: "Weekly", description: "" }], multiple: false, custom: true },
  ] };
  const active = { id: "turn-1", threadId: "t1", done: false, questions: [batch], questionBusy: new Set(), questionDrafts: new Map() };
  const state = { threadId: "t1", turns: new Map([["t1", active]]),
    messages: [{ role: "tool", tool: "question", tool_call_id: "call-1", status: "running" }] };
  const area = { ...qnode("div"), scrollTop: 0, scrollHeight: 0, clientHeight: 0, swaps: 0,
    replaceChildren(...items: QNode[]) { this.children = items; this.swaps++; } };
  const render = runInNewContext(`${slice("  function renderMessages()", "  function updateControls()")}
${slice("  function questionCard(active, batch)", "  async function loadApprovals(active)")}\nrenderMessages`, {
    state, $: () => area, document: { createElement: qnode, createDocumentFragment: () => qnode("fragment"), activeElement: null },
    setTimeout: () => {}, toolCard: () => qnode("details"),
  }) as () => void;
  const custom = () => descendants(area).find((item) => item.className.split(" ")[0] === "q-custom")!;
  render();
  const box = custom();
  box.listeners.compositionstart!();
  box.value = "huiyi"; box.oninput!();
  render(); // a poll or a streamed delta arrives while the user picks a character
  expect(custom()).toBe(box);
  box.value = "会议"; box.listeners.compositionend!();
  expect(area.swaps).toBe(2); // the deferred render ran once
  expect(custom()).not.toBe(box);
  expect(custom().value).toBe("会议");
});

test("Runtime demo sends typed text equal to a chosen option of a multiple-choice question once", async () => {
  const posts: unknown[] = [];
  const batch = { id: "q1", tool_call_id: "call-1", expires_at: "2026-01-01T00:10:00Z", questions: [
    { header: "Topics", question: "Which topics?", options: [{ label: "Review", description: "" }, { label: "Sync", description: "" }], multiple: true, custom: true },
  ] };
  const active = { id: "turn-1", threadId: "t1", done: false, questions: [batch], questionBusy: new Set(), questionDrafts: new Map() };
  const row = questionRow(active, { role: "tool", tool: "question", tool_call_id: "call-1", status: "running" }, posts);
  const option = (label: string) => descendants(row).find((item) => item.className.split(" ")[0] === "q-option" &&
    descendants(item).some((child) => child.className === "q-label" && child.textContent === label))!;
  const custom = () => descendants(row).find((item) => item.className === "q-custom")!;

  option("Review").onclick!();
  custom().value = "Review"; custom().oninput!();
  descendants(row).find((item) => item.tagName === "button" && item.textContent === "Submit")!.onclick!();
  await Bun.sleep(0);
  expect(posts).toEqual([{ reply: "answer", answers: [["Review"]] }]);
});

test("Runtime demo shows a closed question as a one-line record of its answers", () => {
  const active = { id: "turn-1", threadId: "t1", done: true, questions: [], questionBusy: new Set(), questionDrafts: new Map() };
  const output = 'User has answered your questions: "Which format?"="DOCX", "Which pages?"="Unanswered". You can now continue with the user\'s answers in mind.';
  expect(questionRow(active, { role: "tool", tool: "question", tool_call_id: "call-1", status: "ok", output }).children[0]!.textContent)
    .toBe("Answered · Which format? → DOCX · Which pages? → skipped");
  expect(questionRow(active, { role: "tool", tool: "question", tool_call_id: "call-1", status: "error", output: "dismissed" }).children[0]!.textContent)
    .toBe("Not answered (rejected, expired or cancelled)");
});

test("Runtime demo says it is waiting for the user, not running a tool, while a question is pending", () => {
  const start = html.indexOf("  function subagentMeta(active)");
  const end = html.indexOf("  function toolEvent(active, type, event)", start);
  const ui = runInNewContext(`${html.slice(start, end)}\n({ toolMeta })`, {}) as { toolMeta: (active: unknown) => string };
  const tools = new Map([["c1", { name: "question", status: "running" }]]);
  expect(ui.toolMeta({ subagents: new Map(), tools, questions: [{ id: "q1" }] })).toBe("Waiting for your answer…");
  expect(ui.toolMeta({ subagents: new Map(), tools, questions: [] })).toBe("Tools running: question");
});

test("Runtime demo status polling re-renders only when the status line changes, so a pressed question button is not rebuilt", async () => {
  const start = html.indexOf("  async function watchTurn(active)");
  const end = html.indexOf("  async function submit(event)", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const statuses = ["running", "running", "running", "completed"];
  let renders = 0;
  const active = { id: "turn-1", threadId: "thread-1", done: false, reply: { meta: "" } };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ watchTurn })`, {
    state: { threadId: "thread-1", token: "t" }, AbortController, TextDecoder,
    fetch: async () => ({ ok: false, body: null }),
    api: async () => ({ status: statuses.shift() }), terminal: (status: string) => status === "completed",
    statusEnded: async (watched: { done: boolean }) => { watched.done = true; },
    loadApprovals: async () => {}, loadQuestions: async () => {}, toolMeta: () => "Waiting for your answer…",
    renderMessages: () => { renders++; }, setTimeout: (callback: () => void) => callback(),
  }) as { watchTurn: (watched: typeof active) => Promise<void> };
  await ui.watchTurn(active);
  expect(active.done).toBe(true);
  expect(active.reply.meta).toBe("Waiting for your answer…");
  expect(renders).toBe(1);
});

const externalArtifact = { artifact_id: "external-a", kind: "external", source: "vlog", external_file_id: "123e4567-e89b-42d3-a456-426614174000",
  name: "demo <b>.mp4", media_type: "video/mp4" };
const externalLabel = `${externalArtifact.name} · ${externalArtifact.media_type} · ${externalArtifact.source} · External file ID: ${externalArtifact.external_file_id}`;
const workspaceArtifact = { artifact_id: "a", kind: "workspace", path: "out/a.md", name: "a.md", media_type: "text/markdown", size: 2048,
  updated_at: "2026-01-01T00:00:00Z" };

test("Runtime demo keeps one artifact list for a running turn when replay meets history", async () => {
  const stored = { ...externalArtifact, tool_call_id: "c1" };
  const historyOnly = { ...workspaceArtifact, artifact_id: "history-only", tool_call_id: "c1" };
  const liveOnly = { ...externalArtifact, artifact_id: "live-only", tool_call_id: "c1" };
  // History carries the running turn's list in turn_artifacts; every read returns new objects.
  const { ui, state, active, paths } = runningTurnHarness(runningHistory,
    () => [{ turn_id: "turn-1", artifacts: [] }, { turn_id: "turn-2", artifacts: [{ ...stored }, { ...historyOnly }] }]);
  const lists = () => (state.messages as { role: string; turn_id?: string; artifacts?: object[] }[]).filter((item) => item.artifacts)
    .map((item) => [item.role, item.turn_id, item.artifacts]);
  const tool = { agent_ref: "root", tool_call_id: "c1" };
  await ui.selectThread("t1");
  // The list moves below the live timeline, and no second list of the running turn stays; other turns keep theirs.
  expect(lists()).toEqual([["artifacts", "turn-1", []], ["artifacts", undefined, [stored, historyOnly]]]);
  ui.artifactEvent(active, { ...tool, ...externalArtifact });
  ui.artifactEvent(active, { ...tool, ...liveOnly });
  ui.artifactEvent(active, { ...tool, ...liveOnly, tool_call_id: "c2" });
  ui.artifactEvent(active, { ...tool, ...externalArtifact, artifact_id: "unknown-kind", kind: "future" });
  ui.artifactEvent(active, { agent_ref: "child", tool_call_id: "child-call", ...workspaceArtifact });
  ui.artifactEvent(active, { agent_ref: "child", tool_call_id: "child-call", ...workspaceArtifact, size: 4096 });
  const expected = [stored, historyOnly, liveOnly, { ...workspaceArtifact, size: 4096, tool_call_id: "child-call" }];
  expect(lists()).toEqual([["artifacts", "turn-1", []], ["artifacts", undefined, expected]]);
  await ui.selectThread("t1", true);
  expect(lists()).toEqual([["artifacts", "turn-1", []], ["artifacts", undefined, expected]]);
  expect((state.messages.at(-1) as { role: string }).role).toBe("artifacts");
  expect(paths).toEqual(Array(2).fill("/v1/workspaces/default/threads/t1/history?include=artifacts,citations,sources"));
});

test.each([false, true])("Runtime demo marks the running turn's list as incomplete once, from history or from an event (persisted: %s)", async (persisted) => {
  const { ui, state, active } = runningTurnHarness(runningHistory,
    () => [{ turn_id: "turn-2", artifacts: [], ...(persisted ? { artifacts_truncated: true } : {}) }]);
  const flags = () => (state.messages as { role: string; artifacts_truncated?: boolean }[])
    .filter((item) => item.role === "artifacts" || "artifacts_truncated" in item).map((item) => [item.role, item.artifacts_truncated]);
  await ui.selectThread("t1");
  expect(flags()).toEqual([["artifacts", persisted ? true : undefined]]);
  ui.artifactTruncatedEvent(active, { agent_ref: "child", tool_call_id: "child-call" });
  ui.artifactTruncatedEvent(active, { agent_ref: "root", tool_call_id: "c1" });
  expect(flags()).toEqual([["artifacts", true]]);
});

test("Runtime demo shows each artifact under its call's card and keeps the rest and the notice in the turn's row", () => {
  const start = html.indexOf("  function renderMessages()");
  const end = html.indexOf("  function updateControls()", start);
  type El = { className: string; textContent: string; open?: boolean; children: El[]; append: (...items: El[]) => void };
  const createElement = (): El => ({ className: "", textContent: "", children: [], append(...items) { this.children.push(...items); } });
  const messages = [
    { role: "tool", tool: "write", tool_call_id: "c1", status: "ok" },
    { role: "tool", tool: "read", tool_call_id: "c2", status: "ok" },
    { role: "tool", tool: "task", tool_call_id: "c3", status: "ok", turn_id: "turn",
      delegation: { role: "subagent", index: 1, status: "done", items: [{ role: "tool", tool: "bash", tool_call_id: "c4", status: "ok" }], text: "" } },
    { role: "artifacts", turn_id: "turn", artifacts: [{ ...workspaceArtifact, tool_call_id: "c1" },
      { ...workspaceArtifact, artifact_id: "child", name: "child.md", tool_call_id: "c4" },
      { ...workspaceArtifact, artifact_id: "orphan", name: "orphan.md", tool_call_id: "c9" }], artifacts_truncated: true },
  ];
  let list: El;
  const { renderMessages } = runInNewContext(`${html.slice(start, end)}\n({ renderMessages })`, {
    state: { messages }, $: () => ({ replaceChildren(next: El) { list = next; } }),
    document: { createElement, createDocumentFragment: createElement },
  });
  renderMessages();
  const chips = (node: El) => node.children.map((chip) => chip.textContent);
  const [, group] = list!.children[0]!.children[1]!.children;
  expect(group).toMatchObject({ className: "tool-group", open: false });
  const [write, read, task] = group!.children.slice(1);
  expect(write!.children.map((node) => node.className)).toEqual(["", "artifacts"]);
  expect(chips(write!.children[1]!)).toEqual(["📄 a.md · 2.0 KiB"]);
  expect(read!.children).toHaveLength(1);
  // A delegated call's file shows under that call's card in the sub-agent activity.
  const nested = task!.children[1]!.children[1]!;
  expect(nested.children.map((node) => node.className)).toEqual(["", "artifacts"]);
  expect(chips(nested.children[1]!)).toEqual(["📄 child.md · 2.0 KiB"]);
  // A record whose call is not shown stays in the turn's row, with the turn's notice.
  const [, artifacts, notice] = list!.children[1]!.children[1]!.children;
  expect(chips(artifacts!)).toEqual(["📄 orphan.md · 2.0 KiB"]);
  expect(notice).toMatchObject({ className: "artifact-notice", textContent: "Some files of this turn are not listed as artifacts. Check the Files panel." });
  expect(list!.children).toHaveLength(2);
});

test("Runtime demo adds no artifact row when every record shows under its call", () => {
  const start = html.indexOf("  function renderMessages()");
  const end = html.indexOf("  function updateControls()", start);
  type El = { className: string; textContent: string; children: El[]; append: (...items: El[]) => void };
  const createElement = (): El => ({ className: "", textContent: "", children: [], append(...items) { this.children.push(...items); } });
  let list: El;
  runInNewContext(`${html.slice(start, end)}\nrenderMessages()`, {
    state: { messages: [{ role: "tool", tool: "write", tool_call_id: "c1", status: "ok" },
      { role: "artifacts", turn_id: "turn", artifacts: [{ ...workspaceArtifact, tool_call_id: "c1" }] }] },
    $: () => ({ replaceChildren(next: El) { list = next; } }), document: { createElement, createDocumentFragment: createElement },
  });
  expect(list!.children).toHaveLength(1);
  expect(list!.children[0]!.children[1]!.children.map((node) => node.className)).toEqual(["who", "", "artifacts"]);
});

test("Runtime demo renders checked citations as links and the turn's artifact list below the turn, leaving other text plain", () => {
  const start = html.indexOf("  function renderMessages()");
  const end = html.indexOf("  function updateControls()", start);
  type El = { tag: string; className: string; textContent: string; href?: string; target?: string; rel?: string; title?: string;
    children: El[]; onclick?: () => void; append: (...items: El[]) => void };
  const nodes: El[] = [];
  const createElement = (tag: string): El => {
    const node: El = { tag, className: "", textContent: "", children: [], append(...items) { this.children.push(...items); } };
    nodes.push(node);
    return node;
  };
  const createTextNode = (text: string): El => ({ ...createElement("#text"), textContent: text });
  const text = "Saved /workspace/out/a.md, see https://example.com/x <b>bold</b> and **strong**";
  const state = { messages: [
    { role: "tool", tool: "write", tool_call_id: "call", status: "ok", output: "Wrote file" },
    { role: "assistant", text: "See [the report](/workspace/out/a.md) now", citations: [
      { citation_id: "c2", start: 17, end: 36, text: "/workspace/out/a.md", target: { kind: "artifact", artifact_id: "a", path: "out/a.md" } },
    ] },
    { role: "assistant", text, citations: [
      { citation_id: "c1", start: 6, end: 25, text: "/workspace/out/a.md", target: { kind: "artifact", artifact_id: "a", path: "out/a.md" } },
    ], sources: [{ url: "https://example.com/x", title: "Example <b>title</b>" }] },
    // The list shows external records after workspace ones and skips a kind this page does not know.
    { role: "artifacts", turn_id: "turn", artifacts: [{ ...externalArtifact, tool_call_id: "call" }, { artifact_id: "future", kind: "future", name: "later.bin", media_type: "x/y", tool_call_id: "call" },
        { ...workspaceArtifact, tool_call_id: "call" }] },
  ] };
  const downloads: string[] = [];
  const ui = runInNewContext(`${html.slice(start, end)}\n({ renderMessages })`, {
    state, $: () => ({ replaceChildren() {}, scrollTop: 0, scrollHeight: 0 }), document: { createElement, createDocumentFragment, createTextNode },
    openReference: async (path: string) => { downloads.push(path); },
  }) as { renderMessages: () => void };

  ui.renderMessages();
  // The reply is Markdown rendered around the citation: the cited range stays a link and **strong** becomes an element.
  // A cited path used as a link destination keeps its citation button, labelled with the link text.
  expect(nodes.find((node) => node.tag === "button" && node.textContent === "the report")).toBeDefined();
  const reply = nodes.filter((node) => node.className === "text md")[1]!.children[0]!;
  expect(reply.tag).toBe("p");
  expect(reply.children.map((node) => typeof node === "string" ? node : [node.tag, node.textContent])).toEqual(["Saved ", ["button", "/workspace/out/a.md"],
    ", see https://example.com/x <b>bold</b> and ", ["strong", ""]]);
  expect(nodes.find((node) => node.tag === "a")).toMatchObject({ href: "https://example.com/x", target: "_blank", rel: "noopener noreferrer",
    textContent: "Example <b>title</b>" });
  // The list is the turn's searched and read pages, so its heading must not read as the source of each displayed image.
  expect(nodes.find((node) => node.className === "sources")!.children[0]!.textContent).toBe("Web pages searched or read this turn (1)");
  reply.children[1]!.onclick?.();
  const lists = nodes.filter((node) => node.className === "artifacts");
  expect(lists.map((node) => node.children.map((item) => item.className))).toEqual([["artifact", "external-artifact"]]);
  const chip = nodes.find((node) => node.className === "artifact")!;
  expect(chip.textContent).toBe("📄 a.md · 2.0 KiB");
  chip.onclick?.();
  const external = nodes.filter((node) => node.className === "external-artifact");
  expect(external[0]).toMatchObject({ tag: "span", textContent: externalLabel, children: [] });
  expect(nodes.some((node) => node.textContent.includes("later.bin"))).toBe(false);
  expect(external[0]?.href).toBeUndefined();
  expect(external[0]?.onclick).toBeUndefined();
  expect(nodes.some((node) => ["audio", "video", "iframe"].includes(node.tag))).toBe(false);
  expect(downloads).toEqual(["out/a.md", "out/a.md"]);
});

test("Runtime demo embeds Vlog MP4s only from the configured loopback media service", () => {
  const origin = "http://127.0.0.1:28691";
  const path = "/videos/7766ab88-69fa-44de-b31c-3501f8d2f88d.mp4";
  const clip = { kind: "external", source: "vlog_exports", media_type: "video/mp4", name: "Park.mp4", external_file_id: origin + path };
  type Element = { tag: string; src?: string; children: Element[]; style: Record<string, string>;
    setAttribute: (key: string, value: string) => void; append: (...items: Element[]) => void };
  const createElement = (tag: string): Element => ({ tag, children: [], style: {}, setAttribute() {},
    append(...items) { this.children.push(...items); } });
  const state = { vlogMediaOrigin: origin };
  const renderer = html.slice(html.indexOf("  function appendArtifacts("), html.indexOf("  // Every web page"));
  const appendArtifacts = runInNewContext(`${renderer}
    appendArtifacts`, { state, document: { createElement } }) as (holder: Element, message: { artifacts: typeof clip[] }) => boolean;
  const holder = createElement("div");
  expect(appendArtifacts(holder, { artifacts: [clip, { ...clip, source: "another_server" },
    { ...clip, external_file_id: `https://example.com${path}` }, { ...clip, external_file_id: origin + "/files/park.mp4" }] })).toBe(true);
  expect(holder.children[0]?.children.map((chip) => chip.children.map((item) => [item.tag, item.src]))).toEqual([
    [["video", origin + path]], [], [], [],
  ]);
});

test("Runtime demo marks a live record cited on citation.added, keeps the mark on update, and a history merge keeps it from either version", async () => {
  const historyCited = { ...workspaceArtifact, artifact_id: "history-cited", tool_call_id: "c1", cited: true };
  const both = { ...workspaceArtifact, artifact_id: "both", tool_call_id: "c1" };
  const { ui, state, active } = runningTurnHarness(runningHistory,
    () => [{ turn_id: "turn-2", artifacts: [{ ...historyCited }, { ...both, cited: true }] }]);
  const tool = { agent_ref: "root", tool_call_id: "c1" };
  ui.artifactEvent(active, { ...tool, ...both });
  ui.artifactEvent(active, { ...tool, ...workspaceArtifact, artifact_id: "live" });
  ui.artifactEvent(active, { ...tool, ...workspaceArtifact, artifact_id: "plain" });
  ui.artifactEvent(active, { ...tool, ...externalArtifact });
  const target = (artifact_id: string) => ({ kind: "artifact", artifact_id, path: workspaceArtifact.path });
  ui.citationEvent(active, { citation_id: "x1", message_id: "m9", part_id: "p9", start: 0, end: 1, text: "a", target: target("live") });
  ui.citationEvent(active, { citation_id: "x2", message_id: "m9", part_id: "p9", start: 2, end: 3, text: "a", target: target(externalArtifact.artifact_id) });
  ui.artifactEvent(active, { ...tool, ...workspaceArtifact, artifact_id: "live", size: 1 });
  type Listed = { role: string; artifacts?: { artifact_id: string; cited?: true }[] };
  const marks = (items: Listed[]) => items.filter((item) => item.role === "artifacts")
    .map((item) => item.artifacts!.map((artifact) => [artifact.artifact_id, artifact.cited ?? null]));
  expect(marks([(active as { artifactList?: Listed }).artifactList!])) // The artifact events above created the list.
    .toEqual([[["both", null], ["live", true], ["plain", null], [externalArtifact.artifact_id, null]]]);
  // The page opens the thread while the turn streams: history's list merges into the live one.
  await ui.selectThread("t1");
  expect(marks(state.messages as Listed[])).toEqual([[["history-cited", true], ["both", true], ["live", true], ["plain", null], [externalArtifact.artifact_id, null]]]);
});

test("Runtime demo groups a list with cited records: cited files, then external records, then the other files folded", () => {
  const start = html.indexOf("  function renderMessages()");
  const end = html.indexOf("  function updateControls()", start);
  type El = { tag: string; className: string; textContent: string; children: El[]; append: (...items: El[]) => void };
  const createElement = (tag = "div"): El => ({ tag, className: "", textContent: "", children: [], append(...items) { this.children.push(...items); } });
  const file = (artifact_id: string, name: string, cited?: true) => ({ ...workspaceArtifact, artifact_id, name, size: 1, tool_call_id: "c", ...(cited ? { cited } : {}) });
  const render = (artifacts: object[]) => {
    let list: El;
    runInNewContext(`${html.slice(start, end)}\nrenderMessages()`, {
      state: { messages: [{ role: "artifacts", turn_id: "turn", artifacts }] }, $: () => ({ replaceChildren(next: El) { list = next; } }),
      document: { createElement, createDocumentFragment: createElement },
    });
    const shown = list!.children[0]!.children[1]!.children[1]!;
    const label = (node: El): unknown => node.tag === "details" ? [node.children[0]!.textContent, ...node.children.slice(1).map(label)] : node.textContent;
    return [shown.className, shown.children.map(label)];
  };
  expect(render([file("a", "script.py"), { ...externalArtifact, tool_call_id: "c" }, file("b", "report.md", true), file("c", "tmp.txt")])).toEqual(["artifacts", [
    "📄 report.md · 1 B", externalLabel, ["Other changed files (2)", "📄 script.py · 1 B", "📄 tmp.txt · 1 B"]]]);
  expect(render([{ ...externalArtifact, tool_call_id: "c" }, file("a", "script.py"), file("c", "tmp.txt")])).toEqual(["artifacts", [
    "📄 script.py · 1 B", "📄 tmp.txt · 1 B", externalLabel]]);
});

test("Runtime demo shows live artifacts under their delegated call's card, the rest in the turn's row, after completion too", async () => {
  type El = { className: string; textContent: string; children: El[]; onclick?: () => void;
    append: (...items: El[]) => void; replaceChildren: (...items: El[]) => void };
  const createElement = (): El => ({ className: "", textContent: "", children: [],
    append(...items) { this.children.push(...items.filter((item) => typeof item !== "string")); }, replaceChildren(...items) { this.children = items; } });
  const area = createElement();
  const descendants = (node: El): El[] => [node, ...node.children.flatMap(descendants)];
  const reply = { role: "assistant", text: "" }, user = { role: "user", text: "Make a report" };
  const active = { id: "turn", threadId: "thread", done: false, reply, user, tools: new Map(), parts: new Map(), items: [], subagents: new Map() };
  const state = { threadId: "thread", messages: [user, reply], turns: new Map([["thread", active]]) };
  const downloads: string[] = [], reloaded: string[] = [];
  const rendering = html.slice(html.indexOf("  function renderMessages()"), html.indexOf("  function updateControls()"));
  const events = html.slice(html.indexOf("  function subagentMeta("), html.indexOf("  // The agent generates the title"));
  const watch = html.slice(html.indexOf("  async function openTurnEvents("), html.indexOf("  async function submit(event)"));
  const frame = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  const external = frame("artifact.available", { type: "artifact.available", agent_ref: "child", tool_call_id: "write", ...externalArtifact });
  const unknown = frame("artifact.available", { type: "artifact.available", agent_ref: "child", tool_call_id: "write", artifact_id: "future", kind: "future",
    name: "later.bin", media_type: "x/y" });
  const truncated = frame("artifact.truncated", { type: "artifact.truncated", agent_ref: "child", tool_call_id: "write" });
  const finished = Promise.withResolvers<void>();
  const ui = runInNewContext(`${rendering}\n${events}\n${watch}\n({ subagentStarted, toolEvent, artifactEvent, watchTurn })`, {
    state, scheduleFilesCheck: () => {}, $: () => area, document: { createElement, createDocumentFragment: createElement }, AbortController, TextDecoder,
    fetch: async () => new Response(`${external}${external}${unknown}${truncated}${truncated}event: turn.finished\ndata: {"turn":{"status":"completed"}}\n\n`),
    openReference: async (path: string) => { downloads.push(path); }, terminal: () => true,
    api: async (_url: string, options?: object) => {
      if (options) await finished.promise;
      return { text: "Done", status: "completed" };
    }, updateControls() {}, refreshTitle() { finished.resolve(); },
    selectThread: async (id: string) => { reloaded.push(id); },
  }) as {
    subagentStarted: (active: object, event: object) => void;
    toolEvent: (active: object, type: string, event: object) => void;
    artifactEvent: (active: object, event: object) => void;
    watchTurn: (active: object) => Promise<void>;
  };
  ui.subagentStarted(active, { agent_ref: "child", parent_agent_ref: "root" });
  ui.toolEvent(active, "tool.finished", { agent_ref: "child", tool_call_id: "write", tool: "write", status: "ok", output: "Saved" });
  const artifact = { agent_ref: "child", tool_call_id: "write", artifact_id: "a", kind: "workspace", path: "out/report.md", name: "report.md",
    media_type: "text/markdown", size: 1024, updated_at: "2026-01-01T00:00:00Z" };
  ui.artifactEvent(active, artifact);
  ui.artifactEvent(active, { ...artifact, size: 2048 });
  // A root call that this page shows no card for still adds to the turn's list.
  ui.artifactEvent(active, { ...artifact, agent_ref: "root", tool_call_id: "unseen", artifact_id: "b", path: "notes.txt", name: "notes.txt", size: 3 });
  const rows = () => area.children[0]!.children;
  const listed = (className: string) => descendants(area).filter((node) => node.className === className);
  const chips = () => listed("artifact");
  expect(chips().map((node) => node.textContent)).toEqual(["📄 report.md · 2.0 KiB", "📄 notes.txt · 3 B"]);
  // The sub-agent's file is under its write card; the file of a call with no card is in the turn's last row.
  const shown = () => listed("artifacts").map((node) => node.children.map((item) => item.textContent));
  const nested = () => listed("nested").flatMap(descendants).filter((node) => node.className === "artifacts");
  expect(shown()).toEqual([["📄 report.md · 2.0 KiB"], ["📄 notes.txt · 3 B"]]);
  expect(nested()).toEqual([listed("artifacts")[0]!]);
  expect(descendants(rows().at(-1)!)).toContain(listed("artifacts")[1]!);
  chips()[0]!.onclick?.();
  await ui.watchTurn(active);
  expect(active.done).toBe(true);
  expect(reloaded).toEqual([]);
  expect(shown()).toEqual([["📄 report.md · 2.0 KiB", externalLabel], ["📄 notes.txt · 3 B"]]);
  expect(nested()).toEqual([listed("artifacts")[0]!]);
  expect(listed("artifact-notice")).toHaveLength(1);
  expect(descendants(rows().at(-1)!)).toContain(listed("artifact-notice")[0]!);
  chips()[0]!.onclick?.();
  expect(downloads).toEqual(["out/report.md", "out/report.md"]);
});

test("Runtime demo removes only expired groups when reconnecting after 410", async () => {
  const start = html.indexOf("  async function openTurnEvents(");
  const end = html.indexOf("  async function watchTurn(", start);
  const calls: string[] = [];
  const ui = runInNewContext(`${html.slice(start, end)}\n({ openTurnEvents })`, {
    fetch: async (url: string) => {
      calls.push(url);
      return calls.length === 1 ? Response.json({ expired_groups: ["citations"] }, { status: 410 }) : new Response("events");
    },
  }) as { openTurnEvents: (url: string, options: object) => Promise<Response> };
  expect((await ui.openTurnEvents("/events", {})).status).toBe(200);
  expect(calls).toEqual([
    "/events?include=reasoning,activity,artifacts,citations,sources",
    "/events?include=reasoning,activity,artifacts,sources",
  ]);
});

test("Runtime demo replaces live source snapshots for every part of the reply", () => {
  const start = html.indexOf("  function sourcesEvent(");
  const end = html.indexOf("  function artifactEvent(", start);
  const ui = runInNewContext(`${html.slice(start, end)}\n({ sourcesEvent })`, { scheduleRender() {} }) as {
    sourcesEvent: (active: object, event: object) => void;
  };
  const parts = [{ message_id: "reply", sources: [] }, { message_id: "reply", sources: [] }, { message_id: "other", sources: [] }];
  const active = { done: false, parts: new Map(parts.map((part, i) => [String(i), part])) };
  const first = { url: "https://example.com/a", title: null }, second = { url: "https://example.com/b", title: "B" };
  ui.sourcesEvent(active, { message_id: "reply", sources: [first] });
  ui.sourcesEvent(active, { message_id: "reply", sources: [first, second] });
  expect(parts.map((part) => part.sources)).toEqual([[first, second], [first, second], []]);
});

test("Runtime demo says a referenced file no longer exists instead of failing the download", async () => {
  const start = html.indexOf("  async function download(path)");
  const end = html.indexOf("  function renderAttachments()", start);
  const toasts: string[] = [];
  const ui = runInNewContext(`${html.slice(start, end)}\n({ download })`, {
    base: "/v1/workspaces/default", state: { token: "test" }, encodeURIComponent,
    fetch: async () => ({ ok: false, status: 404, json: async () => ({ detail: "Workspace path not found" }) }),
    notify: (text: string) => { toasts.push(text); },
  }) as { download: (path: string) => Promise<void> };

  await ui.download("out/a.md");
  expect(toasts).toEqual(["File no longer exists: /workspace/out/a.md"]);
});

test("Runtime demo previews a path named in a reply in the preview dialog", async () => {
  const start = html.indexOf("  function openReference(");
  const end = html.indexOf("  let moveSource", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  // A resize sets inline styles; opening drops them so the dialog starts at its fixed size.
  const dialog = { open: false, resets: 0, showModal: () => { dialog.open = true; }, removeAttribute: (name: string) => { if (name === "style") dialog.resets++; } };
  const previews: unknown[][] = [];
  const ui = runInNewContext(`${html.slice(start, end)}\n({ openReference })`, {
    $: () => dialog,
    previewFile: async (path: string) => { previews.push([path, dialog.open]); },
  }) as { openReference: (path: string) => Promise<void> };

  await ui.openReference("games/snake.html");
  await ui.openReference("README.md");
  expect(previews).toEqual([["games/snake.html", true], ["README.md", true]]);
  // The second file opens in the already open dialog and keeps its current size.
  expect(dialog.resets).toBe(1);
});

test("Runtime demo opens the preview dialog at a fixed size, resizable from every edge, and only a backdrop click closes it", () => {
  // The size does not follow the file shown, and the content scrolls inside the dialog.
  expect(html).toContain("#refDialog{width:min(1100px,calc(100vw - 32px));height:min(760px,90dvh);");
  expect(html).toContain("overflow:hidden}#refDialog[open]{display:flex}");
  const markup = html.slice(html.indexOf('<dialog class="model-dialog preview-dialog" id="refDialog"'));
  expect([...markup.slice(0, markup.indexOf("</dialog>")).matchAll(/class="preview-edge" data-edge="(\w+)"/g)].map((match) => match[1]))
    .toEqual(["n", "s", "e", "w", "ne", "nw", "se", "sw"]);

  const start = html.indexOf("  let previewBackdropPress");
  const end = html.indexOf("\n", html.indexOf("  $('refDialog').onclick", start));
  expect(start).toBeGreaterThanOrEqual(0);
  type Pointer = { target: object; clientX: number; clientY: number };
  const dialog = { open: true, close() { this.open = false; }, getBoundingClientRect: () => ({ left: 100, top: 100, right: 500, bottom: 400 }),
    onpointerdown: (_event: Pointer) => {}, onclick: (_event: Pointer) => {} };
  runInNewContext(html.slice(start, end), { $: () => dialog });
  const inside = { target: dialog, clientX: 498, clientY: 398 }, backdrop = { target: dialog, clientX: 600, clientY: 500 };
  const press = (down: Pointer, up: Pointer) => { dialog.onpointerdown(down); dialog.onclick(up); return dialog.open; };

  // A drag of an edge, or of a text selection, starts inside and can end on the backdrop.
  expect(press(inside, backdrop)).toBe(true);
  expect(press(inside, inside)).toBe(true);
  // A button activated from the keyboard reports the click at 0,0.
  expect(press(backdrop, { target: {}, clientX: 0, clientY: 0 })).toBe(true);
  expect(press(backdrop, backdrop)).toBe(false);
});

test("Runtime demo asks in its own dialog: OK confirms, Cancel and Escape decline, and a second request waits", async () => {
  const start = html.indexOf("  let askQueue");
  const end = html.indexOf("  let previewBackdropPress", start);
  expect(start).toBeGreaterThanOrEqual(0);
  type Node = { textContent: string; hidden: boolean; onclick: (() => void) | null };
  const node = (): Node => ({ textContent: "", hidden: false, onclick: null });
  const nodes: Record<string, Node> = { askTitle: node(), askText: node(), askMessage: node(), askOk: node(), askCancel: node() };
  const dialog = { open: false, shown: 0, onclose: null as (() => void) | null, onkeydown: null as ((event: object) => void) | null,
    showModal() { this.open = true; this.shown++; }, close() { if (!this.open) return; this.open = false; this.onclose?.(); } };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ askConfirm, showMessage })`, {
    $: (id: string) => id === "askDialog" ? dialog : nodes[id],
  }) as { askConfirm: (options: object) => Promise<boolean>; showMessage: (title: string, text: string) => Promise<boolean> };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  const first = ui.askConfirm({ title: "Delete this file or folder?", text: "A folder is deleted too.", message: "/workspace/a.md", ok: "Delete" });
  const second = ui.askConfirm({ title: "Delete this chat?", ok: "Delete" });
  await settle();
  // Only the first request is shown; it shows the path in the message well.
  expect(dialog.shown).toBe(1);
  expect([nodes.askTitle!.textContent, nodes.askMessage!.textContent, nodes.askMessage!.hidden, nodes.askOk!.textContent, nodes.askCancel!.hidden])
    .toEqual(["Delete this file or folder?", "/workspace/a.md", false, "Delete", false]);
  nodes.askOk!.onclick?.();
  expect(await first).toBe(true);
  await settle();
  expect([dialog.shown, nodes.askTitle!.textContent, nodes.askMessage!.hidden]).toEqual([2, "Delete this chat?", true]);
  nodes.askCancel!.onclick?.();
  expect(await second).toBe(false);

  // Escape closes the dialog, which declines.
  const third = ui.askConfirm({ title: "Reload the Agent when idle?" });
  await settle();
  let prevented = false;
  dialog.onkeydown?.({ key: "Escape", isComposing: false, preventDefault: () => { prevented = true; } });
  expect([await third, prevented, dialog.open]).toEqual([false, true, false]);

  // A message has only its OK button.
  const message = ui.showMessage("Reasoning effort not supported", "Nothing was saved.");
  await settle();
  expect([nodes.askCancel!.hidden, nodes.askOk!.textContent, nodes.askText!.textContent]).toEqual([true, "OK", "Nothing was saved."]);
  nodes.askOk!.onclick?.();
  expect(await message).toBe(true);
});

test("Runtime demo resizes the preview from the dragged side only, within its minimum size and the viewport", () => {
  const start = html.indexOf("  function resizedPreview(");
  const end = html.indexOf("  let previewDrag", start);
  expect(start).toBeGreaterThanOrEqual(0);
  const { resizedPreview } = runInNewContext(`${html.slice(start, end)}\n({ resizedPreview })`, {}) as {
    resizedPreview: (start: object, edge: string, dx: number, dy: number, bounds: object) => object };
  const box = { left: 100, top: 100, right: 900, bottom: 700 };
  const bounds = { width: 1000, height: 800, minWidth: 360, minHeight: 240 };
  // An edge moves its own side; the opposite side stays where it was.
  expect(resizedPreview(box, "w", -50, 30, bounds)).toEqual({ left: 50, top: 100, width: 850, height: 600 });
  expect(resizedPreview(box, "s", 40, 50, bounds)).toEqual({ left: 100, top: 100, width: 800, height: 650 });
  // A corner moves both of its sides.
  expect(resizedPreview(box, "ne", 20, -30, bounds)).toEqual({ left: 100, top: 70, width: 820, height: 630 });
  // The viewport margin and the minimum size stop the drag.
  expect(resizedPreview(box, "nw", -500, -500, bounds)).toEqual({ left: 16, top: 16, width: 884, height: 684 });
  expect(resizedPreview(box, "se", 500, 500, bounds)).toEqual({ left: 100, top: 100, width: 884, height: 684 });
  expect(resizedPreview(box, "e", -900, 0, bounds)).toEqual({ left: 100, top: 100, width: 360, height: 600 });
  expect(resizedPreview(box, "n", 0, 900, bounds)).toEqual({ left: 100, top: 460, width: 800, height: 240 });
});

test("Runtime demo shows success toasts in the neutral style and drops the ones the page already shows", () => {
  const start = html.indexOf("  function notify(");
  const end = html.indexOf("\n", start);
  const classes = new Set<string>(["hidden"]), delays: number[] = [];
  const toast = { textContent: "", classList: { toggle: (name: string, on: boolean) => { on ? classes.add(name) : classes.delete(name); },
    remove: (name: string) => classes.delete(name), add: (name: string) => classes.add(name) } };
  const { notify } = runInNewContext(`let toastTimer;\n${html.slice(start, end)}\n({ notify })`, {
    $: () => toast, clearTimeout: () => {}, setTimeout: (_run: () => void, ms: number) => { delays.push(ms); return 0; },
  }) as { notify: (message: string, kind?: string) => void };

  notify("Moved", "info");
  expect([...classes]).toEqual(["info"]);
  notify("Move failed");
  expect([...classes]).toEqual([]);
  expect(delays).toEqual([2500, 5500]);
  // The question and approval cards update themselves, so they raise no success toast.
  expect(html).not.toContain("notify('Answer sent')");
  expect(html).not.toContain("notify('Approval handled')");
});

test("Runtime demo remembers the model form in this browser, keys included, and refills only empty fields", () => {
  const start = html.indexOf("  const modelFormKey");
  const end = html.indexOf("  const customOption", start);
  const store = new Map<string, string>();
  const fields: Record<string, { value: string }> = { providerKey: { value: "" }, customProviderId: { value: "" }, customBaseUrl: { value: "" } };
  let selected = "openai";
  const ui = runInNewContext(`const customOption = '__custom__';\n${html.slice(start, end)}\n({ rememberModelForm, savedModelForm, fillSavedProviderFields })`, {
    localStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); }, removeItem: (key: string) => { store.delete(key); } },
    $: (id: string) => fields[id], selectedProvider: () => selected, refreshLocal: async () => {}, refreshProviders: async () => {}, notify: () => {},
  }) as { rememberModelForm: (patch: object) => void; savedModelForm: () => Record<string, unknown>; fillSavedProviderFields: () => void };

  ui.rememberModelForm({ keys: { openai: "sk-one" } });
  ui.rememberModelForm({ provider: "openai", custom: { id: "mine", url: "https://x/v1" } });
  expect(ui.savedModelForm()).toEqual({ keys: { openai: "sk-one" }, provider: "openai", custom: { id: "mine", url: "https://x/v1" } });
  ui.fillSavedProviderFields();
  expect(fields.providerKey!.value).toBe("sk-one");
  fields.providerKey!.value = "typed";
  ui.fillSavedProviderFields();
  expect(fields.providerKey!.value).toBe("typed");
  selected = "__custom__";
  fields.providerKey!.value = "";
  ui.fillSavedProviderFields();
  expect([fields.customProviderId!.value, fields.customBaseUrl!.value]).toEqual(["mine", "https://x/v1"]);
  // The key boxes start masked and each has an eye button that toggles it.
  expect(html).toContain('id="providerKey" type="password"');
  expect(html).toContain('data-reveal="providerKey"');
  expect(html).toContain('data-reveal="localKey"');
});

test("Runtime demo shows one question row per question call whichever of the pending-question list and tool.started arrives first", async () => {
  const start = html.indexOf("  function subagentMeta(");
  const end = html.indexOf("  async function finishTurn(", start);
  const questions = html.slice(html.indexOf("  async function loadQuestions("), html.indexOf("  async function answerQuestion("));
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const batch = { id: "q1", tool_call_id: "call-1", expires_at: "2026-01-01T00:10:00Z", questions: [] };
  const rows = (state: { messages: { tool_call_id?: string }[] }) => state.messages.filter((message) => message.tool_call_id === "call-1");
  for (const order of ["questions first", "tool first"]) {
    const reply = { role: "assistant", text: "", meta: "" };
    const state = { threadId: "t1", followOnce: false, messages: [{ role: "user", text: "hi" }, reply] as { tool_call_id?: string }[] };
    const ui = runInNewContext(`${html.slice(start, end)}\n${questions}\n({ toolEvent, loadQuestions })`, {
      state, renderMessages: () => {}, requestAnimationFrame: () => {},
      api: async () => ({ items: [batch] }),
    }) as { toolEvent: (active: object, type: string, event: object) => void; loadQuestions: (active: object) => Promise<void> };
    const active = { id: "turn-1", threadId: "t1", done: false, tools: new Map(), parts: new Map(), items: [] as object[], subagents: new Map(), reply, questions: [] };
    const call = { tool: "question", tool_call_id: "call-1", agent_ref: "root" };
    if (order === "tool first") { ui.toolEvent(active, "tool.started", call); await ui.loadQuestions(active); }
    else { await ui.loadQuestions(active); ui.toolEvent(active, "tool.started", call); }
    expect(rows(state), order).toHaveLength(1);
  }
});

/**
 * Runs the real turn watcher, turn end and cancel of the demo against a controllable event stream, status polls, cancel
 * response and timers. History reloads are recorded as `history` in `requests`.
 */
function turnEndHarness(options: { submitted?: boolean; expire?: boolean; result?: object; resultFails?: boolean; cancel?: object } = {}) {
  const events = html.slice(html.indexOf("  function subagentMeta("), html.indexOf("  // The agent generates the title"));
  const watch = html.slice(html.indexOf("  async function openTurnEvents("), html.indexOf("  async function submit(event)"));
  const cancel = html.slice(html.indexOf("  async function cancelTurn()"), html.indexOf("  async function listFiles()"));
  const requests: string[] = [], polls: ((turn: object) => void)[] = [], timers: { ms: number; run: () => void }[] = [];
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let expired = options.expire === true;
  const user = options.submitted === false ? null : { role: "user", text: "Make a report" };
  const reply = { role: "assistant", text: "Thinking…", meta: "" } as { role: string; text: string; meta: string; error?: boolean };
  const active = { id: "turn", threadId: "thread", done: false, reply, user, tools: new Map(), parts: new Map(), items: [] as object[],
    subagents: new Map(), approvals: [], questions: [] } as Record<string, unknown> & { done: boolean; artifactList?: { artifacts: object[]; artifacts_truncated?: true } };
  const state = { threadId: "thread", token: "t", messages: [...(user ? [user] : []), reply] as object[], turns: new Map([["thread", active]]), outcomes: new Map() };
  const aborted = (signal: AbortSignal | undefined, fail: (error: Error) => void) => signal?.addEventListener("abort", () => fail(new Error("aborted")));
  const ui = runInNewContext(`${events}\n${watch}\n${cancel}\n({ watchTurn, cancelTurn })`, {
    state, AbortController, TextDecoder, scheduleFilesCheck: () => {}, renderMessages: () => {}, updateControls: () => {}, notify: () => {},
    requestAnimationFrame: (run: () => void) => run(), refreshTitle: async () => {}, refreshModelChoices: async () => {}, loadApprovals: async () => {},
    loadQuestions: async () => {}, endedText: (status: string) => `This run ended: ${status}`, terminal: (status: string) => !["accepted", "running"].includes(status),
    setTimeout: (run: () => void, ms: number) => { timers.push({ ms, run }); },
    selectThread: async (id: string, refresh: boolean) => { requests.push(`history ${id} ${refresh}`); },
    fetch: async (_url: string, init: { signal?: AbortSignal }) => {
      requests.push("events");
      if (expired) { expired = false; return new Response(JSON.stringify({ expired_groups: ["reasoning"] }), { status: 410 }); }
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; aborted(init.signal, (error) => controller.error(error)); } }));
    },
    api: async (url: string, init?: { signal?: AbortSignal }) => {
      const path = url.replace("/v1/workspaces/default/turns/turn", "");
      requests.push(path || "status");
      if (path === "/result?include=artifacts") { if (options.resultFails) throw new Error("Result unavailable"); return options.result ?? { text: "Done" }; }
      if (path === "/cancel") return options.cancel;
      return new Promise((resolve, reject) => { polls.push(resolve); aborted(init?.signal, reject); });
    },
  }) as { watchTurn: (watched: object) => Promise<void>; cancelTurn: () => Promise<void> };
  const encoder = new TextEncoder();
  const send = (type: string, data: object) => stream!.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)); // fetch ran in start().
  const settle = async () => { for (let round = 0; round < 30; round++) await new Promise((resolve) => setImmediate(resolve)); };
  const fire = (ms: number) => { for (const timer of timers.splice(0).filter((item) => item.ms === ms)) timer.run(); };
  // Wrapped, so that awaiting the start does not wait for the watcher to end.
  const start = async () => { const watching = ui.watchTurn(active); await settle(); return { watching }; };
  /** Lets a watcher stuck in a status poll see that the turn ended. */
  const drain = async (watching: Promise<void>) => { polls.splice(0).forEach((resolve) => resolve({ status: "running" })); await settle(); await watching; };
  const text = (value: string) => send("message.completed", { agent_ref: "root", message_id: "m", part_id: "p", text: value });
  const artifact = (artifact_id: string) => ({ artifact_id, kind: "workspace", path: `${artifact_id}.md`, name: `${artifact_id}.md`, media_type: "text/markdown",
    size: 1, updated_at: "2026-01-01T00:00:00Z", tool_call_id: "call" });
  const shown = () => state.messages.map((item) => (item as { text?: string }).text);
  return { ui, state, active, reply, requests, polls, timers, send, settle, fire, start, drain, text, artifact, shown, close: () => stream!.close() };
}
const reloads = (requests: string[]) => requests.filter((request) => request.startsWith("history"));

test("Runtime demo keeps a complete live turn, replacing its list from the result, and reads no history", async () => {
  const t = turnEndHarness({ result: { text: "Done", artifacts: [{ ...turnEndHarness().artifact("a"), cited: true }, turnEndHarness().artifact("missed")], artifacts_truncated: true } });
  const { watching } = await t.start();
  t.send("artifact.available", { agent_ref: "root", type: "artifact.available", ...t.artifact("a") });
  t.text("Done");
  t.send("turn.finished", { turn: { status: "completed" } });
  await t.settle();
  expect(t.requests.filter((request) => request !== "status")).toEqual(["events", "/result?include=artifacts"]);
  // The streamed timeline stays; the status bubble goes, and the list is the result's, with the record whose event did not arrive.
  expect(t.shown()).toEqual(["Make a report", "Done", undefined]);
  expect(t.active.artifactList).toEqual({ role: "artifacts", artifacts: [{ ...t.artifact("a"), cited: true }, t.artifact("missed")], artifacts_truncated: true });
  await t.drain(watching);
});

test.each([
  ["cancelled", { status: "cancelled" }],
  ["failed", { status: "failed", error: { code: "execution_failed", message: "Failed" } }],
])("Runtime demo keeps the live list of a %s turn with a complete live view and reads neither result nor history", async (_name, turn) => {
  const t = turnEndHarness();
  const { watching } = await t.start();
  t.send("artifact.available", { agent_ref: "root", ...t.artifact("a") });
  t.send("turn.finished", { turn });
  await t.settle();
  expect(t.requests.filter((request) => request !== "status")).toEqual(["events"]);
  expect(t.active.artifactList?.artifacts).toEqual([t.artifact("a")]);
  await t.drain(watching);
});

test.each([false, true])("Runtime demo reloads history after a schedule_time_invalid turn with a complete live view (sub-agent: %s)", async (delegated) => {
  const t = turnEndHarness();
  const { watching } = await t.start();
  if (delegated) t.send("subagent.started", { agent_ref: "child", parent_agent_ref: "root" });
  t.text("Scheduled.");
  t.send("turn.finished", { turn: { status: "failed", error: { code: "schedule_time_invalid", message: "Which time?" } } });
  await t.settle();
  expect(t.requests.filter((request) => request !== "status")).toEqual(["events", "history thread true"]);
  await t.drain(watching);
});

test("Runtime demo waits up to 5 seconds for turn.finished after a terminal status from polling or the cancel response", async () => {
  // The event arrives in time: the turn ends by it, with a complete live view.
  let t = turnEndHarness();
  let { watching } = await t.start();
  t.polls.shift()!({ status: "completed" });
  await t.settle();
  expect([t.active.done, t.timers.map((timer) => timer.ms)]).toEqual([false, [5000]]);
  t.send("turn.finished", { turn: { status: "completed" } });
  await t.settle();
  expect([t.active.done, reloads(t.requests)]).toEqual([true, []]);
  await watching;
  // It does not: after 5 seconds the connection is closed and the polled status ends the turn, with an incomplete view.
  t = turnEndHarness();
  ({ watching } = await t.start());
  t.polls.shift()!({ status: "completed" });
  await t.settle();
  t.fire(5000);
  await t.settle();
  expect([t.active.done, t.requests.filter((request) => request !== "status")]).toEqual([true, ["events", "/result?include=artifacts", "history thread true"]]);
  await watching;
  // The cancel response is handled the same way.
  t = turnEndHarness({ cancel: { status: "cancelled" } });
  ({ watching } = await t.start());
  const cancelling = t.ui.cancelTurn();
  await t.settle();
  expect([t.active.done, t.timers.map((timer) => timer.ms)]).toEqual([false, [5000]]);
  t.fire(5000);
  await cancelling;
  await t.settle();
  expect([t.active.done, reloads(t.requests)]).toEqual([true, ["history thread true"]]);
  await t.drain(watching);
  // After the connection closed without turn.finished, the status ends the turn at once.
  t = turnEndHarness();
  ({ watching } = await t.start());
  t.close();
  await t.settle();
  t.polls.shift()!({ status: "cancelled" });
  await t.settle();
  expect([t.active.done, t.timers.filter((timer) => timer.ms === 5000), reloads(t.requests)]).toEqual([true, [], ["history thread true"]]);
  await watching;
});

test("Runtime demo reloads history after an incomplete live view, unless the page submitted a delegating turn", async () => {
  // A 410 on open, after which the connection lacks a group: the result, then history.
  let t = turnEndHarness({ expire: true });
  let { watching } = await t.start();
  t.send("turn.finished", { turn: { status: "completed" } });
  await t.settle();
  expect(t.requests.filter((request) => request !== "status")).toEqual(["events", "events", "/result?include=artifacts", "history thread true"]);
  await t.drain(watching);
  // A turn this page attached to after opening the thread.
  t = turnEndHarness({ submitted: false });
  ({ watching } = await t.start());
  t.send("turn.finished", { turn: { status: "failed", error: { code: "execution_failed", message: "Failed" } } });
  await t.settle();
  expect(reloads(t.requests)).toEqual(["history thread true"]);
  await t.drain(watching);
  // A submitted turn that delegated keeps its live timeline after a 410 and takes the result's list.
  t = turnEndHarness({ expire: true, result: { text: "Done", artifacts: [turnEndHarness().artifact("b")] } });
  ({ watching } = await t.start());
  t.send("subagent.started", { agent_ref: "child", parent_agent_ref: "root" });
  t.send("turn.finished", { turn: { status: "completed" } });
  await t.settle();
  expect([reloads(t.requests), t.active.artifactList?.artifacts]).toEqual([[], [turnEndHarness().artifact("b")]]);
  await t.drain(watching);
});

test.each([[true, ["Make a report", "Partial", ""]], [false, ["Make a report", "Failed to read the reply"]]])(
  "Runtime demo keeps the streamed text and live list when the result read fails (text streamed: %s)", async (streamed, texts) => {
    const t = turnEndHarness({ resultFails: true });
    const { watching } = await t.start();
    t.send("artifact.available", { agent_ref: "root", ...t.artifact("a") });
    if (streamed) t.text("Partial");
    t.send("turn.finished", { turn: { status: "completed" } });
    await t.settle();
    expect(t.shown().filter((value) => value !== undefined)).toEqual(texts);
    expect([t.reply.meta, t.reply.error, t.active.artifactList?.artifacts, reloads(t.requests)]).toEqual(["Result unavailable", true, [t.artifact("a")], []]);
    await t.drain(watching);
  });

test("Runtime demo shows a waiting line on the agent's running message while its model call is queued", () => {
  const start = html.indexOf("  function subagentMeta(");
  const end = html.indexOf("  async function finishTurn(", start);
  const reply: { role: string; text: string; meta: string; queue?: object } = { role: "assistant", text: "", meta: "" };
  const state = { threadId: "t1", messages: [{ role: "user", text: "hi" }, reply] as object[], turns: new Map<string, object>() };
  const timers: (() => void)[] = [];
  let renders = 0;
  const ui = runInNewContext(`${html.slice(start, end)}\n({ queueEvent, queueLine, subagentStarted })`, {
    state, renderMessages: () => { renders++; }, requestAnimationFrame: () => {},
    setInterval: (callback: () => void) => { timers.push(callback); return timers.length; }, clearInterval: () => { timers.length = 0; },
  }) as { queueEvent: (active: object, event: object) => void; queueLine: (wait: object, now: number) => string;
    subagentStarted: (active: object, event: object) => void };
  const active = { threadId: "t1", done: false, tools: new Map(), parts: new Map(), items: [] as object[], subagents: new Map<string, { queue?: object }>(), reply };
  state.turns.set("t1", active);

  ui.queueEvent(active, { type: "model.queue", agent_ref: "root", phase: "started", position: 3, waited_ms: 1500 });
  const wait = reply.queue as { at: number };
  expect(ui.queueLine(reply.queue!, wait.at)).toBe("Waiting for the local model · position 3 · 1 s");
  // The seconds advance from waited_ms, and the page re-renders every second while a wait is open.
  expect(ui.queueLine(reply.queue!, wait.at + 2000)).toBe("Waiting for the local model · position 3 · 3 s");
  const before = renders;
  timers[0]!();
  expect(renders).toBe(before + 1);
  ui.queueEvent(active, { type: "model.queue", agent_ref: "root", phase: "updated", position: 1, waited_ms: 4000 });
  expect(ui.queueLine(reply.queue!, (reply.queue as { at: number }).at)).toBe("Waiting for the local model · position 1 · 4 s");
  ui.queueEvent(active, { type: "model.queue", agent_ref: "root", phase: "ended", position: null, waited_ms: 4000 });
  expect(reply).not.toHaveProperty("queue");
  timers[0]!(); // nothing waits any more: the ticker stops
  expect(timers).toHaveLength(0);

  // A sub-agent's wait shows on its card, not on the reply.
  ui.subagentStarted(active, { agent_ref: "child", parent_agent_ref: "root" });
  ui.queueEvent(active, { type: "model.queue", agent_ref: "child", phase: "started", position: 2, waited_ms: 0 });
  expect(active.subagents.get("child")?.queue).toMatchObject({ position: 2, waitedMs: 0 });
  expect(reply).not.toHaveProperty("queue");
});
