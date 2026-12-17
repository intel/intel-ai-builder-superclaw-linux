// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";

const html = await Bun.file(new URL("./runtime-trajectory.html", import.meta.url)).text();

test("Standalone trajectory page script is syntactically valid", () => {
  const script = html.slice(html.indexOf("<script>") + "<script>".length, html.lastIndexOf("</script>"));
  expect(() => new Function(script)).not.toThrow();
  expect(html).toContain('name="referrer" content="no-referrer"');
});

test("Trajectory turn picker shortens labels but preserves full IDs", () => {
  const start = html.indexOf("  function renderTraceTurns(");
  const end = html.indexOf("  function traceScope(", start);
  const options: { value: string; textContent: string; title: string }[] = [];
  const list = { value: "", replaceChildren() { options.length = 0; }, append(option: { value: string; textContent: string; title: string }) { options.push(option); } };
  const id = "da52d532-2628-4b3b-8320-007b2c857f6c";
  const ui = runInNewContext(`${html.slice(start, end)}\n({ renderTraceTurns })`, {
    state: { threadId: "thread-1", threadTurns: [id], trace: { turnId: id } }, $: () => list,
    document: { createElement: () => ({ value: "", textContent: "", title: "" }) },
  }) as { renderTraceTurns: () => void };
  ui.renderTraceTurns();
  expect(options[1]).toEqual({ value: id, textContent: "da52d532…7f6c", title: id });
  expect(list.value).toBe(id);
});

test("Trajectory Chat link returns to chat in the same tab with the thread shown", () => {
  const start = html.indexOf("  function chatUrl(");
  const end = html.indexOf("  $('traceTurns').onchange", start);
  expect(start).toBeGreaterThanOrEqual(0);
  const chatUrl = runInNewContext(`${html.slice(start, end)}\nchatUrl`, { URLSearchParams }) as (thread: string | null) => string;
  expect(chatUrl(null)).toBe("/");
  expect(chatUrl("thread & 2")).toBe("/?thread_id=thread+%26+2");
  expect(html).toContain(`$('chatLink').onclick = (event) => { event.currentTarget.href = chatUrl(state.threadId); };`);
});

type TraceNode = {
  tag: string; textContent: string; className: string; children: TraceNode[]; onclick?: () => void;
  replacedWith?: TraceNode; scrollTop: number; clientHeight: number; style: Record<string, string>; disabled?: boolean;
  title?: string; hidden?: boolean; href?: string; download?: string; click?: () => void; setAttribute: (name: string, value: string) => void;
  append: (...nodes: TraceNode[]) => void; replaceChildren: (...nodes: TraceNode[]) => void;
  replaceWith: (node: TraceNode) => void;
};

function setRoot(state: { trace: { turns: { turn: Record<string, unknown>; scope: TraceScope }[] } }, scope: TraceScope) {
  state.trace.turns = [{ turn: { id: "turn-1", thread_id: "thread-1", status: "completed", created_at: "2026-10-27T09:00:00.000Z" }, scope }];
}

function traceHarness(respond: (path: string) => Promise<unknown>, threadTurns: string[] = []) {
  const nodes: TraceNode[] = [];
  const downloads: { name: string; body: string }[] = [], blobs = new Map<string, string>();
  const createElement = (tag: string): TraceNode => {
    const node: TraceNode = { tag, textContent: "", className: "", children: [], scrollTop: 0, clientHeight: 560, style: {},
      click() { downloads.push({ name: this.download ?? "", body: blobs.get(this.href ?? "") ?? "" }); },
      append(...items) { this.children.push(...items); }, replaceChildren(...items) { this.children = items; },
      replaceWith(item) { this.replacedWith = item; }, setAttribute(name, value) { if (name === "aria-label") this.title = value; } };
    nodes.push(node); return node;
  };
  const ledger = createElement("div"), inspector = createElement("aside"), overview = createElement("div"), summary = createElement("div");
  const matches = createElement("span"), prev = createElement("button"), next = createElement("button");
  const ioStatus = createElement("span"), exportButton = createElement("button");
  const state = { threadId: "thread-1", trace: { open: true, turnId: "turn-1" as string | null, turns: [] as { turn: Record<string, unknown>; scope: TraceScope }[], offline: null as unknown, export: null as unknown,
    selected: null as unknown, version: 1, status: "", query: "", rows: [] as unknown[], matches: [] as number[] } };
  const start = html.indexOf("  function traceScope(");
  const end = html.indexOf("  $('traceTurns').onchange", start);
  expect(start).toBeGreaterThanOrEqual(0);
  const ui = runInNewContext(`${html.slice(start, end)}\n({ traceScope, renderTrace, loadTracePage, loadTraceTurn, navigateTraceMatch, navigateTraceRow, traceDuration, exportTrace, openTraceExport })`, {
    state, $: (id: string) => ({ traceLedger: ledger, traceInspector: inspector, traceOverview: overview, traceSummary: summary,
      traceMatches: matches, tracePrev: prev, traceNext: next,
      traceIoStatus: ioStatus, traceExport: exportButton } as Record<string, TraceNode>)[id] ?? { value: "" },
    document: { createElement }, api: respond, URLSearchParams, setTimeout,
    Blob: class { constructor(readonly parts: string[]) {} },
    URL: { createObjectURL: (blob: { parts: string[] }) => { const url = "blob:" + blobs.size; blobs.set(url, blob.parts.join("")); return url; }, revokeObjectURL: () => {} },
    renderTraceTurns: () => {}, threadTurnIds: async () => threadTurns,
  }) as { traceScope: (id?: string | null, turnId?: string | null) => TraceScope; renderTrace: () => void; navigateTraceMatch: (direction: number) => void; navigateTraceRow: (direction: number) => void;
    traceDuration: (item: object) => string; exportTrace: () => Promise<void>; openTraceExport: (text: string, name: string) => void; loadTracePage: (scope: TraceScope) => Promise<void>; loadTraceTurn: (id: string) => Promise<void> };
  return { ui, state, ledger, inspector, overview, summary, matches, nodes, downloads, ioStatus, exportButton };
}

function deepText(node: TraceNode): string {
  return [node.textContent, ...node.children.map(deepText)].join(" ");
}

type TraceScope = { delegationId: string | null; items: Record<string, unknown>[]; nextCursor: string | null;
  children: Map<string, TraceScope>; collapsed: Set<string>; loaded: boolean; error: string };

const traceUser = { role: "user", message_id: "m1", text: "hello", created_at: "2023-11-14T22:13:20.000Z", started_at: null, finished_at: null };
const traceDelegation = { role: "delegation", message_id: "m2", tool_call_id: "c1", delegation_id: "d1", child_ref: "child1",
  status: "ok", error_kind: null, child_status: "failed", child_error: { code: "upstream_rate_limited", message: "Too many requests" },
  child_tokens: { input: 10, output: 5, reasoning: 0, cache_read: 0, cache_write: 0, complete: true },
  call_error: null, reasoning_effort: "high", first_output_ms: 1500, summary: "delegated", input: { description: "secret-token", nested: "<script>unsafe()</script>" },
  created_at: "2023-11-14T22:13:21.000Z", started_at: "2023-11-14T22:13:21.000Z", finished_at: "2023-11-14T22:13:22.000Z" };

test("Runtime trajectory pages root and child independently and reveals raw input only on request", async () => {
  const calls: string[] = [];
  const { ui, state, inspector, nodes } = traceHarness(async (path) => {
    calls.push(path);
    if (path.includes("delegation_id=d1")) return { items: [{ ...traceUser, text: "child message", message_id: "m3" }], next_cursor: null };
    if (path.includes("cursor=next")) return { items: [traceDelegation], next_cursor: null };
    return { items: [traceUser], next_cursor: "next" };
  });
  const root = ui.traceScope(null, "turn-1"); setRoot(state, root);
  await ui.loadTracePage(root);
  expect(root.items).toHaveLength(1);
  expect(inspector.children[0]?.textContent).toBe("User input");
  expect(nodes.some((node) => node.textContent === "Load more…")).toBe(true);
  await ui.loadTracePage(root);
  expect(root.items).toHaveLength(2);
  ui.renderTrace();
  expect(nodes.some((node) => node.textContent.includes("secret-token"))).toBe(false);
  expect(nodes.some((node) => node.textContent.includes("unknown"))).toBe(false);
  const expand = nodes.find((node) => node.textContent === "▸ Expand")!;
  expand.onclick!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(root.children.get("d1")?.items).toHaveLength(1);
  expect(calls).toEqual([
    "/v1/workspaces/default/turns/turn-1/trace?limit=20&include=turn%2Capprovals%2Cartifacts%2Cqueue",
    "/v1/workspaces/default/turns/turn-1/trace?limit=20&cursor=next",
    "/v1/workspaces/default/turns/turn-1/trace?limit=20&delegation_id=d1",
  ]);
  const row = nodes.filter((node) => node.className === "trace-row" && node.children.some((child) => child.children.some((part) => part.textContent === "Delegation · task"))).at(-1)!;
  row.onclick!();
  const inspectorText = deepText(inspector);
  expect(inspectorText).toContain("Child status");
  expect(inspectorText).toContain("upstream_rate_limited · Too many requests");
  expect(inspectorText).toContain("Child tokens 15");
  expect(inspectorText).toContain("Reasoning effort · high · first output 1.5 s after the step started");
  expect(inspectorText).toContain("Done · 1.0s");
  expect(inspectorText).not.toContain("secret-token");
  const reveal = inspector.children.find((node) => node.textContent === "Show input")!;
  reveal.onclick!();
  expect(reveal.replacedWith?.textContent).toContain("secret-token");
  expect(reveal.replacedWith?.textContent).toContain("<script>unsafe()</script>");
  expect(reveal.replacedWith?.tag).toBe("pre");
});

test("Runtime trajectory reloads a scope from the first page once after an expired cursor", async () => {
  const calls: string[] = [];
  const { ui, state } = traceHarness(async (path) => {
    calls.push(path);
    if (path.includes("cursor=stale")) throw Object.assign(new Error("expired"), { status: 410 });
    return { items: [traceUser], next_cursor: null };
  });
  const root = ui.traceScope(null, "turn-1"); setRoot(state, root);
  root.items.push(traceDelegation); root.nextCursor = "stale";
  await ui.loadTracePage(root);
  expect(calls).toHaveLength(2);
  expect(root.items).toHaveLength(1);
  expect(root.items[0]?.role).toBe("user");
  expect(root.nextCursor).toBeNull();
});

test("Runtime trajectory ignores a late page after switching turns", async () => {
  let release!: (value: unknown) => void;
  const { ui, state } = traceHarness(async () => new Promise((resolve) => { release = resolve; }));
  const old = ui.traceScope(null, "turn-1"); setRoot(state, old);
  const loading = ui.loadTracePage(old);
  state.trace.version++; state.trace.turnId = "turn-2"; setRoot(state, ui.traceScope(null, "turn-1"));
  release({ items: [traceUser], next_cursor: null });
  await loading;
  expect(old.items).toHaveLength(0);
  expect(state.trace.turns[0]!.scope.items).toHaveLength(0);
});

test("Runtime trajectory scopes reused children by delegation ID, including nested delegations", async () => {
  const calls: string[] = [];
  const { ui, state, nodes } = traceHarness(async (path) => {
    calls.push(path);
    if (path.includes("delegation_id=d1")) return { items: [{ ...traceDelegation, delegation_id: "nested", child_ref: "grandchild" }], next_cursor: null };
    if (path.includes("delegation_id=nested")) return { items: [{ ...traceUser, text: "grandchild" }], next_cursor: null };
    if (path.includes("delegation_id=d2")) return { items: [{ ...traceUser, text: "second invocation" }], next_cursor: null };
    return { items: [traceDelegation, { ...traceDelegation, delegation_id: "d2" }], next_cursor: null };
  });
  const root = ui.traceScope(null, "turn-1"); setRoot(state, root); await ui.loadTracePage(root);
  nodes.filter((node) => node.textContent === "▸ Expand").at(-2)!.onclick!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(root.children.get("d1")?.items[0]?.delegation_id).toBe("nested");
  nodes.filter((node) => node.textContent === "▸ Expand").at(-1)!.onclick!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(root.children.get("d2")?.items[0]?.text).toBe("second invocation");
  const nested = root.children.get("d1")!;
  nodes.filter((node) => node.textContent === "▸ Expand").at(-2)!.onclick!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(nested.children.get("nested")?.items[0]?.text).toBe("grandchild");
  expect(calls.filter((path) => path.includes("delegation_id="))).toEqual([
    "/v1/workspaces/default/turns/turn-1/trace?limit=20&delegation_id=d1",
    "/v1/workspaces/default/turns/turn-1/trace?limit=20&delegation_id=d2",
    "/v1/workspaces/default/turns/turn-1/trace?limit=20&delegation_id=nested",
  ]);
});

test("Runtime trajectory lists a thread's turns newest first from every history page", async () => {
  const start = html.indexOf("  // Runtime has no per-thread turn listing;");
  const end = html.indexOf("  function renderTraceTurns(", start);
  const paths: string[] = [];
  const item = (turn: string | null) => ({ role: "user", turn_id: turn });
  const pages: Record<string, unknown> = {
    "": { items: [item("turn-2"), item("turn-3"), item("turn-3")], next_cursor: "older" },
    older: { items: [item(null), item("turn-1"), item("turn-2")], next_cursor: null },
  };
  const ui = runInNewContext(`${html.slice(start, end)}\n({ threadTurnIds })`, {
    api: async (path: string) => { paths.push(path); return pages[/cursor=([^&]+)/.exec(path)?.[1] ?? ""]; },
  }) as { threadTurnIds: (thread: string) => Promise<string[]> };
  expect(await ui.threadTurnIds("thread 1")).toEqual(["turn-3", "turn-2", "turn-1"]);
  expect(paths).toEqual(["/v1/workspaces/default/threads/thread%201/history", "/v1/workspaces/default/threads/thread%201/history?cursor=older"]);
});

test("Runtime trajectory filters loaded records, navigates matches and keeps collapsed child pages", async () => {
  let fetches = 0;
  const { ui, state, ledger, inspector, matches, nodes } = traceHarness(async () => {
    fetches++; return { items: [{ ...traceUser, text: "needle in child" }], next_cursor: null };
  });
  const root = ui.traceScope(null, "turn-1"); setRoot(state, root); root.loaded = true;
  root.items.push(traceDelegation, { ...traceUser, message_id: "m-root", text: "needle in root" });
  ui.renderTrace();
  nodes.find((node) => node.textContent === "▸ Expand")!.onclick!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(root.children.get("d1")?.items).toHaveLength(1);
  state.trace.query = "needle"; ui.renderTrace();
  expect(matches.textContent).toContain("2 matches");
  expect(state.trace.rows.filter((row) => (row as { kind: string }).kind === "item")).toHaveLength(3); // ancestor + two hits
  ui.navigateTraceMatch(1);
  expect(inspector.children[0]?.textContent).toBe("Delegated prompt");
  expect(ledger.scrollTop).toBeGreaterThanOrEqual(0);
  ui.navigateTraceMatch(1);
  expect(inspector.children[0]?.textContent).toBe("User input");
  const fold = nodes.filter((node) => node.textContent === "▾ Collapse").at(-1)!;
  fold.onclick!();
  expect(root.children.get("d1")?.items).toHaveLength(1);
  expect(root.collapsed.has("d1")).toBe(true);
  expect(matches.textContent).toContain("1 match");
  expect(state.trace.rows.some((row) => (row as { item?: { text?: string } }).item?.text === "needle in child")).toBe(false);
  state.trace.query = ""; ui.renderTrace();
  nodes.filter((node) => node.textContent === "▸ Expand").at(-1)!.onclick!();
  expect(root.children.get("d1")?.items).toHaveLength(1);
  expect(fetches).toBe(1); // filtering, navigation and reopening do not fetch more history
});

test("Runtime trajectory renders a bounded row window and aggregated overview for long histories", () => {
  const { ui, state, ledger, overview } = traceHarness(async () => ({ items: [], next_cursor: null }));
  const root = ui.traceScope(null, "turn-1"); setRoot(state, root); root.loaded = true;
  for (let i = 0; i < 2500; i++) root.items.push({ ...traceUser, message_id: "m" + i, text: "record " + i });
  ledger.clientHeight = 560; ledger.scrollTop = 1000 * 56;
  ui.renderTrace();
  expect(state.trace.rows.length).toBe(2502);
  expect(ledger.children.length).toBeLessThan(30);
  expect(ledger.children[0]?.style.height).toBe("55552px");
  expect(overview.children[0]?.children[1]?.textContent).toContain("aggregated");
  expect(overview.children[1]?.children.length).toBeLessThanOrEqual(64);
  expect(overview.children[2]?.children.map((entry) => entry.children[1]?.textContent)).toEqual(["Message", "Tool", "Delegation"]);
  state.trace.query = "record 2499"; ui.renderTrace();
  expect(state.trace.rows.length).toBe(3); // turn context + scope + hit
  expect(ledger.scrollTop).toBe(0);
  expect(ledger.children.some((node) => node.className.includes("trace-line"))).toBe(true);
});

test("Runtime trajectory overview uses only known tool intervals and never invents missing durations", () => {
  const { ui, state, overview, inspector, nodes } = traceHarness(async () => ({ items: [], next_cursor: null }));
  const root = ui.traceScope(null, "turn-1"); setRoot(state, root); root.loaded = true;
  const running = { role: "tool", tool: "bash", message_id: "m-running", tool_call_id: "c-running", input: null,
    status: "running", output: "", created_at: "2023-11-14T22:13:20.500Z", started_at: "2023-11-14T22:13:20.500Z", finished_at: null };
  root.items.push(traceUser, running, traceDelegation);
  ui.renderTrace();
  const marks = nodes.filter((node) => node.className.includes("trace-mark"));
  expect(marks.at(-3)?.style.width).toBe("3px"); // user creation time is a point
  expect(marks.at(-2)?.style.width).toBe("3px"); // running tool has no proven end
  expect(marks.at(-1)?.style.width).not.toBe("3px");
  expect(marks.at(-1)?.style.left).toBe("50%");
  expect(marks.at(-1)?.style.width).toBe("50%");
  expect(ui.traceDuration(running)).toBe("");
  expect(ui.traceDuration(traceDelegation)).toBe(" · 1.0s");
  marks.at(-1)!.onclick!();
  expect(inspector.children[0]?.textContent).toBe("Delegation · task");
  expect(overview.children[0]?.children[1]?.textContent).toContain("Trusted times");
});

test("Runtime trajectory keyboard navigation skips headers and formats only verified durations", () => {
  const { ui, state, inspector } = traceHarness(async () => ({ items: [], next_cursor: null }));
  const root = ui.traceScope(null, "turn-1"); setRoot(state, root); root.loaded = true;
  root.items.push(traceUser, traceDelegation);
  ui.renderTrace();
  ui.navigateTraceRow(1);
  expect(inspector.children[0]?.textContent).toBe("User input");
  ui.navigateTraceRow(1);
  expect(inspector.children[0]?.textContent).toBe("Delegation · task");
  ui.navigateTraceRow(-1);
  expect(inspector.children[0]?.textContent).toBe("User input");
  expect(ui.traceDuration({ started_at: "2023-11-14T22:13:20.020Z", finished_at: "2023-11-14T22:13:20.010Z" })).toBe("");
  expect(ui.traceDuration({ started_at: null, finished_at: null })).toBe("");
  expect(ui.traceDuration({ started_at: "2023-11-14T22:13:20.000Z", finished_at: "2023-11-14T22:14:25.000Z" })).toBe(" · 1m 5.0s");
});

test("Runtime trajectory summarizes loaded tool calls and links the action sequence to records", async () => {
  const tool = (id: string, name: string, status: string) => ({ role: "tool", tool: name, message_id: "m-" + id, tool_call_id: id, input: null,
    status, output: "", created_at: "2023-11-14T22:13:20.000Z", started_at: "2023-11-14T22:13:20.000Z", finished_at: "2023-11-14T22:13:20.100Z" });
  const { ui, state, summary, inspector } = traceHarness(async () => ({ items: [tool("k1", "websearch", "ok")], next_cursor: null }));
  const root = ui.traceScope(null, "turn-1"); setRoot(state, root); root.loaded = true;
  root.items.push(traceUser, tool("c1", "read", "ok"), tool("c2", "read", "ok"), traceDelegation, tool("c3", "bash", "error"), tool("c4", "bash", "running"));
  ui.renderTrace();
  expect(deepText(summary.children[0]!)).toBe(" 5 calls 3 Done 1 Failed 1 Running");
  const chips = () => summary.children[1]!.children.filter((node) => node.className.startsWith("trace-step "));
  expect(chips().map((chip) => chip.textContent)).toEqual(["read ×2", "task", "bash", "bash"]);
  expect(chips()[2]!.className).toContain("error");
  root.collapsed.clear();
  const child = ui.traceScope("d1", "turn-1"); root.children.set("d1", child);
  await ui.loadTracePage(child);
  expect(chips().map((chip) => chip.textContent)).toEqual(["read ×2", "task", "↳ websearch", "bash", "bash"]);
  expect(deepText(summary.children[0]!)).toContain("6 calls");
  chips()[2]!.onclick!();
  expect(inspector.children[0]?.textContent).toBe("Tool · websearch");
  state.trace.query = "needle"; ui.renderTrace();
  expect(deepText(summary.children[0]!)).toContain("6 calls"); // search filters records, not the summary
});

test("Runtime trajectory export fetches every page and nested delegation into one JSON tree", async () => {
  const calls: string[] = [];
  const { ui, state, downloads, ioStatus, exportButton } = traceHarness(async (path) => {
    calls.push(path);
    if (path.includes("delegation_id=nested")) return { items: [{ ...traceUser, text: "grandchild" }], next_cursor: null };
    if (path.includes("delegation_id=d1")) return { items: [{ ...traceDelegation, delegation_id: "nested" }], next_cursor: null };
    if (path.includes("cursor=p2")) return { items: [traceDelegation], next_cursor: null };
    return { items: [traceUser], next_cursor: "p2" };
  });
  setRoot(state, ui.traceScope(null, "turn-1"));
  await ui.exportTrace();
  expect(calls).toEqual([
    "/v1/workspaces/default/turns/turn-1/trace?limit=100",
    "/v1/workspaces/default/turns/turn-1/trace?limit=100&cursor=p2",
    "/v1/workspaces/default/turns/turn-1/trace?limit=100&delegation_id=d1",
    "/v1/workspaces/default/turns/turn-1/trace?limit=100&delegation_id=nested",
  ]);
  expect(downloads).toHaveLength(1);
  expect(downloads[0]!.name).toMatch(/^trajectory-thread-1-\d{8}-\d{6}\.json$/);
  const doc = JSON.parse(downloads[0]!.body);
  expect(doc).toMatchObject({ format: "superclaw-trajectory", version: 2, thread_id: "thread-1", item_count: 4, turns: [{ turn: { id: "turn-1", status: "completed" } }] });
  const { items } = doc.turns[0];
  expect(items[1].input.description).toBe("secret-token"); // full data, including raw tool input
  expect(items[1].children[0].children[0].text).toBe("grandchild");
  expect(ioStatus.textContent).toBe("Exported 1 turn, 4 records");
  expect(exportButton.textContent).toBe("Export");
  ui.openTraceExport(downloads[0]!.body, downloads[0]!.name);
  expect(ioStatus.textContent).toBe("Opened " + downloads[0]!.name);
  expect(state.trace.turns[0]!.scope.items).toHaveLength(2);
});

test("Runtime trajectory export restarts a scope once on an expired cursor and never downloads a partial file", async () => {
  let rootCalls = 0;
  const { ui, state, downloads, ioStatus } = traceHarness(async (path) => {
    if (path.includes("cursor=p2")) throw Object.assign(new Error("expired"), { status: 410 });
    rootCalls++; return { items: [traceUser], next_cursor: "p2" };
  });
  setRoot(state, ui.traceScope(null, "turn-1"));
  await ui.exportTrace();
  expect(rootCalls).toBe(2);
  expect(downloads).toHaveLength(0);
  expect(ioStatus.textContent).toBe("Export failed: expired");
  expect(ioStatus.className).toContain("error");
});

test("Runtime trajectory opens an exported file offline and expands children without fetching", () => {
  let fetches = 0;
  const { ui, state, nodes, inspector, ioStatus } = traceHarness(async () => { fetches++; return { items: [], next_cursor: null }; });
  const file = JSON.stringify({ format: "superclaw-trajectory", version: 1, exported_at: "2026-10-27T09:00:00.000Z", item_count: 3,
    turn: { id: "turn-x", thread_id: "thread-9", status: "failed", created_at: "2026-10-27T09:00:00.000Z" },
    items: [traceUser, { ...traceDelegation, children: [{ ...traceUser, message_id: "c1", text: "from file" }] }] });
  ui.openTraceExport(file, "shared.json");
  expect(state.trace.turnId).toBe("turn-x");
  expect(state.trace.status).toContain("Offline · shared.json");
  expect(state.trace.rows[2]).toMatchObject({ kind: "notice", text: expect.stringMatching(/^Turn turn-x · Failed · .+ · “.+”$/) });
  expect(inspector.children[0]?.textContent).toBe("User input");
  const root = state.trace.turns[0]!.scope;
  expect(root.items[1]).not.toHaveProperty("children");
  expect(root.collapsed.has("d1")).toBe(true);
  nodes.filter((node) => node.textContent === "▸ Expand").at(-1)!.onclick!();
  expect(state.trace.rows.some((row) => (row as { item?: { text?: string } }).item?.text === "from file")).toBe(true);
  void ui.loadTracePage(root);
  expect(fetches).toBe(0);
  expect(ioStatus.textContent).toBe("Opened shared.json");
});

test("Runtime trajectory rejects files that are not trajectory exports and keeps the current view", () => {
  const { ui, state, ioStatus } = traceHarness(async () => ({ items: [], next_cursor: null }));
  const root = ui.traceScope(null, "turn-1"); setRoot(state, root);
  for (const [text, reason] of [["{", "not valid JSON"], ["{}", "not a trajectory export"],
    [JSON.stringify({ format: "superclaw-trajectory", version: 3 }), "unsupported export version 3"],
    [JSON.stringify({ format: "superclaw-trajectory", version: 1, turn: { id: "t" }, items: [{ role: "hacker" }] }), "export is malformed"],
    [JSON.stringify({ format: "superclaw-trajectory", version: 2, turns: [{ turn: { id: "t" }, items: [{ ...traceUser, created_at: 1700000000000 }] }] }), "export is malformed"],
    [JSON.stringify({ format: "superclaw-trajectory", version: 2, turns: [{ turn: { id: "t" }, items: [{ ...traceDelegation, started_at: "bad time" }] }] }), "export is malformed"]]) {
    ui.openTraceExport(text!, "bad.json");
    expect(ioStatus.textContent).toBe("Cannot open bad.json: " + reason);
    expect(state.trace.turns[0]!.scope).toBe(root);
  }
});

test("Runtime trajectory shows each model call's model and tokens once per message and totals loaded calls", () => {
  const { ui, state, nodes, inspector, summary } = traceHarness(async () => ({ items: [], next_cursor: null }));
  const root = ui.traceScope(null, "turn-1"); setRoot(state, root); root.loaded = true;
  const model = { provider_id: "router", model_id: "qwen3-coder" };
  const tokens = { input: 1200, output: 300, reasoning: 0, cache_read: 500, cache_write: 0 };
  const text = { role: "assistant", message_id: "m-call", text: "let me look", model, tokens, created_at: "2023-11-14T22:13:20.000Z", started_at: null, finished_at: null };
  const tool = { role: "tool", tool: "read", message_id: "m-call", tool_call_id: "c1", input: null, status: "ok", output: "", model, tokens,
    created_at: "2023-11-14T22:13:20.000Z", started_at: "2023-11-14T22:13:20.000Z", finished_at: "2023-11-14T22:13:20.100Z" };
  const unreported = { ...text, message_id: "m-old", model: null, tokens: null };
  root.items.push(traceUser, text, tool, unreported);
  ui.renderTrace();
  expect(nodes.filter((node) => node.className === "trace-usage" && node.textContent).map((node) => node.textContent)).toEqual(["2.0k"]);
  expect(deepText(summary)).toContain("2.0k tokens over 1 model call · loaded, expanded records");
  ui.navigateTraceRow(1); ui.navigateTraceRow(1); ui.navigateTraceRow(1);
  const details = deepText(inspector);
  expect(details).toContain("qwen3-coder");
  expect(details).toContain("2,000 tokens");
  expect(details).toContain("its 2 loaded records share these figures");
  ui.navigateTraceRow(1);
  expect(deepText(inspector)).toContain("Token usage not reported");
  ui.navigateTraceRow(-1); ui.navigateTraceRow(-1); ui.navigateTraceRow(-1);
  expect(deepText(inspector)).not.toContain("Model call");
});

test("Runtime trajectory shows every turn of the thread in chronological order and exports them all", async () => {
  const created: Record<string, string> = { "turn-a": "2026-10-29T12:00:00.000Z", "turn-b": "2026-10-29T12:05:00.000Z" };
  const { ui, state, downloads } = traceHarness(async (path) => {
    const id = /turns\/([^/?]+)/.exec(path)![1]!;
    if (path.includes("/trace")) return { items: [{ ...traceUser, message_id: id, text: "ask " + id }], next_cursor: null };
    if (id === "turn-gone") throw Object.assign(new Error("Turn not found"), { status: 404 });
    return { id, thread_id: "thread-1", status: "completed", created_at: created[id] };
  }, ["turn-b", "turn-gone", "turn-a"]);
  await ui.loadTraceTurn("turn-b");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(state.trace.turns.map((entry) => entry.turn.id)).toEqual(["turn-a", "turn-b"]);
  expect(state.trace.status).toBe("Thread thread-1 · 2 turns · 1 unavailable");
  expect(state.trace.turns.map((entry) => entry.scope.items[0]?.text)).toEqual(["ask turn-a", "ask turn-b"]);
  await ui.exportTrace();
  const doc = JSON.parse(downloads[0]!.body);
  expect(doc.turns.map((entry: { turn: { id: string } }) => entry.turn.id)).toEqual(["turn-a", "turn-b"]);
  expect(doc.turns[1].items[0].text).toBe("ask turn-b");
});

test("Runtime trajectory opens a whole-thread export with every turn", () => {
  const { ui, state } = traceHarness(async () => ({ items: [], next_cursor: null }));
  const turn = (id: string) => ({ id, thread_id: "thread-9", status: "completed", created_at: "2026-10-27T09:00:00.000Z" });
  ui.openTraceExport(JSON.stringify({ format: "superclaw-trajectory", version: 2, exported_at: "2026-10-27T09:00:00.000Z", thread_id: "thread-9", item_count: 2,
    turns: [{ turn: turn("turn-1"), items: [traceUser] }, { turn: turn("turn-2"), items: [{ ...traceUser, message_id: "m9", text: "second" }] }] }), "all.json");
  expect(state.trace.turns.map((entry) => entry.turn.id)).toEqual(["turn-1", "turn-2"]);
  expect(state.trace.status).toContain("2 turns");
});

test("Runtime trajectory shows finish reason, approvals and artifacts of a call and exports them", async () => {
  const tool = { role: "tool", message_id: "m2", tool_call_id: "c1", tool: "bash", status: "ok", output: "done", input: null, model: null, tokens: null,
    finish_reason: "length", created_at: "2023-11-14T22:13:21.000Z", started_at: null, finished_at: null };
  const approval = { id: "a1", agent_ref: null, tool_call_id: "c1", permission: "bash", patterns: ["rm *"], status: "answered", decision: "deny",
    expires_at: "2023-11-14T22:15:21.000Z" };
  const artifact = { artifact_id: "f1", kind: "workspace", path: "out/a.txt", name: "a.txt", media_type: "text/plain", size: 1234, updated_at: "2023-11-14T22:13:22.000Z", tool_call_id: "c1", cited: true };
  const turn = { id: "turn-1", thread_id: "thread-1", status: "failed", created_at: "2023-11-14T22:13:20.000Z", error: { code: "execution_failed", message: "x" } };
  const { ui, state, ledger, inspector, downloads } = traceHarness(async (path) => {
    if (path.includes("/trace?")) {
      const first = path.includes("include=");
      return { items: [traceUser, tool], next_cursor: null,
        ...(first ? { turn, approvals: [approval, { ...approval, id: "a2", tool_call_id: null, status: "closed", decision: null }], artifacts: [artifact], artifacts_truncated: true } : {}) };
    }
    return {};
  });
  const root = ui.traceScope(null, "turn-1"); setRoot(state, root);
  await ui.loadTracePage(root);
  // The page's turn replaces the one loaded earlier, and the header shows its error code and the turn-wide lists.
  expect(state.trace.turns[0]!.turn).toBe(turn);
  const notices = ledger.children.map(deepText).join("\n");
  expect(notices).toContain("Error execution_failed");
  expect(notices).toContain("Approvals · bash: deny · bash: closed");
  expect(notices).toContain("Artifacts · 1 (list incomplete) · a.txt");
  state.trace.selected = { item: tool, scope: root }; ui.renderTrace();
  const details = deepText(inspector);
  expect(details).toContain("Finish reason · length — the reply was cut off at the generation limit");
  expect(details).toContain("Answered · deny");
  expect(details).toContain("out/a.txt · text/plain · 1,234 B · cited");
  expect(deepText(ledger)).toContain("Truncated");
  expect(deepText(ledger)).toContain("Approval · deny");
  await ui.exportTrace();
  const exported = JSON.parse(downloads[0]!.body) as { turns: { approvals: unknown[]; artifacts: unknown[]; artifacts_truncated?: true }[] };
  expect(exported.turns[0]).toMatchObject({ approvals: [approval, { id: "a2" }], artifacts: [artifact], artifacts_truncated: true });
  // Opening the export offline shows the same call details.
  ui.openTraceExport(downloads[0]!.body, "x.json");
  state.trace.selected = { item: state.trace.turns[0]!.scope.items[1], scope: state.trace.turns[0]!.scope }; ui.renderTrace();
  expect(deepText(inspector)).toContain("Answered · deny");
});

test("Runtime trajectory shows each queue wait as a notice row in the root scope or its sub-agent's delegation scope", async () => {
  const wait = { agent_ref: "a", started_at: "2023-11-14T22:13:21.500Z", first_position: 3 };
  const { ui, state, ledger } = traceHarness(async (path) => {
    if (path.includes("delegation_id=d2")) return { items: [{ ...traceUser, text: "second invocation" }], next_cursor: null };
    if (path.includes("delegation_id=d1")) return { items: [{ ...traceUser, text: "first invocation" }], next_cursor: null };
    return { items: [traceUser, traceDelegation, { ...traceDelegation, delegation_id: "d2", tool_call_id: "c2",
      started_at: "2023-11-14T22:13:30.000Z" }], next_cursor: null, queue_waits: [
      { ...wait, child_ref: null, ended_at: "2023-11-14T22:13:25.000Z", waited_ms: 4200 },
      // After the first delegation started and before the second: it belongs to the first.
      { ...wait, child_ref: "child1", ended_at: null, waited_ms: 800, first_position: 1 },
    ] };
  });
  const root = ui.traceScope(null, "turn-1"); setRoot(state, root);
  await ui.loadTracePage(root);
  for (const id of ["d1", "d2"]) {
    const child = ui.traceScope(id, "turn-1");
    root.children.set(id, child);
    await ui.loadTracePage(child);
  }
  ui.renderTrace();
  const lines = ledger.children.map(deepText);
  const at = (text: string) => lines.findIndex((line) => line.includes(text));
  expect(lines.filter((line) => line.includes("Queued for the local model"))).toHaveLength(2);
  expect(at("Queued for the local model · 4 s · from position 3")).toBeLessThan(at("first invocation"));
  const child = at("Queued for the local model · waiting · from position 1");
  expect(child).toBeGreaterThan(at("hello"));
  expect(child).toBeLessThan(at("first invocation"));
  expect(at("second invocation")).toBeGreaterThan(at("first invocation"));
});
