// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { EXTENSION_SKILL_LIMITS } from "../../shared/contracts/src/runtime-extensions";

class Element {
  value = ""; textContent = ""; className = ""; type = ""; disabled = false; hidden = false;
  checked = false; readOnly = false; open = true; files: Blob[] = []; children: Element[] = [];
  focused = false; tabIndex = 0; scrollTop = 0;
  attributes = new Map<string, string>(); parent?: Element; onclick?: () => unknown;
  classList = { toggle: (_name: string, _on: boolean) => {} };
  append(...nodes: Element[]) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  replaceChildren(...nodes: Element[]) { this.children = []; this.append(...nodes); }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  focus() { this.focused = true; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((node) => node !== this); }
  querySelectorAll(selector: string): Element[] {
    const all = this.children.flatMap((node) => [node, ...node.querySelectorAll("*")]);
    return all.filter((node) => selector === "*" || selector === "[data-extension-write]" ?
      selector === "*" || node.attributes.has("data-extension-write") :
      selector.split(",").includes(node.type === "button" ? "button" : node.attributes.has("input") ? "input" : "select"));
  }
}
type Write = { path: string; init: RequestInit };
async function panel(exchange?: (path: string, init?: RequestInit) => Promise<unknown>, confirmDelete = () => true) {
  const html = await Bun.file(new URL("./runtime-ui.html", import.meta.url)).text();
  const start = html.indexOf("  let extensionBusy ="), end = html.indexOf("  let mkdirParent =", start);
  expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
  const nodes: Record<string, Element> = {};
  const $ = (id: string) => nodes[id] ??= new Element();
  const seen: Write[] = [];
  const timers = new Map<number, () => void>();
  let timerId = 0;
  const api = async (path: string, init: RequestInit = {}) => {
    seen.push({ path, init });
    if (exchange) return exchange(path, init);
    if (init.method) return { reload_required: true };
    return { items: [], diagnostics: [] };
  };
  const ui = runInNewContext(html.slice(start, end) + `\n({
    extensionAction, loadExtensions, editExtensionMcp, addExtensionHeader, extensionMcpPayload,
    submitExtensionMcp, submitExtensionSkill, renderExtensionReload, checkExtensionReload, reloadExtensions,
    renderExtensions, showExtensionTab, showExtensionView, editExtensionSkill, extensionTabKey,
    cancelExtensionEditor, resetExtensionViews, stopExtensionReloadPolling: () => stopExtensionReloadPolling(),
    get needsReload() { return extensionNeedsReload; }
  })`, { $, document: { createElement: (tag: string) => {
    const node = new Element(); node.type = tag; if (tag === "input") node.attributes.set("input", ""); return node;
  } }, api, base: "/v1/workspaces/default", URL, askConfirm: async () => confirmDelete(),
  json: (method: string, value: unknown) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(value) }),
  AbortController, AbortSignal,
  setTimeout: (callback: () => void) => { timers.set(++timerId, callback); return timerId; },
  clearTimeout: (id: number) => timers.delete(id) });
  const tick = async () => {
    expect(timers.size).toBe(1);
    const [id, callback] = [...timers][0]!;
    timers.delete(id); callback(); await Bun.sleep(0);
  };
  return { ui, $, seen, html, timers, tick };
}
const submit = { preventDefault() {} };
const mcp = { name: "remote", url: "https://example.test/mcp", enabled: true, headers: { Authorization: null } };

test.each([false, true])("only an eligible MCP diagnostic can be deleted after confirmation (%s)", async (confirmed) => {
  const { ui, $, seen } = await panel(undefined, () => confirmed);
  ui.showExtensionTab("mcp");
  ui.renderExtensions("mcp", { items: [], diagnostics: [
    { name: "oauth-remote", reason: "unsupported_configuration" },
    { name: "bad name", reason: "unsupported_name" },
    { name: "unknown", reason: "unsupported_entry" },
  ] });
  const buttons = $("mcpDiagnostics").querySelectorAll("button");
  expect(buttons.map((button) => button.textContent)).toEqual(["Delete"]);
  await buttons[0]!.onclick?.();
  expect(seen.filter((item) => item.init.method).map(({ path, init }) => [path, init.method])).toEqual(
    confirmed ? [["/v1/workspaces/default/extensions/mcp/oauth-remote", "DELETE"]] : [],
  );
  expect(ui.needsReload).toBe(confirmed);
});

test("an MCP list failure disables only MCP writes until a successful refresh", async () => {
  let blocked = true;
  const detail = "Workspace root opencode.json is present. Review and migrate configuration on the host.";
  const { ui, $, seen } = await panel(async (path) => {
    if (path.endsWith("?type=remote") && blocked) throw new Error(detail);
    return { items: [], diagnostics: [] };
  });
  for (const id of ["newExtensionMcp", "mcpForm", "newExtensionSkill"]) {
    const node = $(id);
    node.type = "button";
    node.setAttribute("data-extension-write", "");
    $("extensionsDialog").append(node);
    if (id !== "newExtensionSkill") $("extensionMcpPanel").append(node);
  }
  await ui.extensionAction(() => ui.loadExtensions());
  expect($("extensionMcps").children[0]!.textContent).toContain(detail);
  expect($("newExtensionMcp").disabled).toBe(true);
  expect($("mcpForm").disabled).toBe(true);
  expect($("newExtensionSkill").disabled).toBe(false);
  ui.showExtensionTab("mcp");
  await ui.extensionAction(() => { throw new Error("blocked write should not run"); }, true);
  expect($("extensionStatus").textContent).not.toContain("blocked write should not run");
  expect(seen.every(({ init }) => !init.method)).toBe(true);
  blocked = false;
  await ui.extensionAction(() => ui.loadExtensions());
  expect($("newExtensionMcp").disabled).toBe(false);
  expect($("mcpForm").disabled).toBe(false);
});

test("extension navigation starts with one list and exposes editors only after an explicit action", async () => {
  const { ui, $, seen } = await panel();
  ui.showExtensionTab("skills");
  expect($("extensionSkillsPanel").hidden).toBe(false);
  expect($("extensionMcpPanel").hidden).toBe(true);
  expect($("extensionSkillEditor").hidden).toBe(true);
  ui.editExtensionSkill("existing");
  expect($("extensionSkillsListView").hidden).toBe(true);
  expect($("extensionSkillEditor").hidden).toBe(false);
  expect($("extensionScope").hidden).toBe(true);
  expect($("extensionSkillName").value).toBe("existing");
  expect($("extensionSkillName").readOnly).toBe(true);
  ui.editExtensionMcp(mcp);
  expect($("extensionSkillsPanel").hidden).toBe(true);
  expect($("extensionMcpPanel").hidden).toBe(false);
  expect($("extensionMcpEditor").hidden).toBe(false);
  ui.cancelExtensionEditor("mcp");
  expect($("extensionMcpListView").hidden).toBe(false);
  expect($("extensionMcpEditor").hidden).toBe(true);
  expect($("extensionScope").hidden).toBe(false);
  expect(seen).toHaveLength(0);
});

test("extension navigation supports keyboard tabs without issuing requests", async () => {
  const { ui, $, seen } = await panel();
  let prevented = false;
  ui.showExtensionTab("skills");
  ui.extensionTabKey("skills", { key: "ArrowRight", preventDefault() { prevented = true; } });
  expect(prevented).toBe(true);
  expect($("extensionMcpTab").attributes.get("aria-selected")).toBe("true");
  expect($("extensionSkillsTab").attributes.get("aria-selected")).toBe("false");
  expect($("extensionMcpTab").focused).toBe(true);
  expect(seen).toHaveLength(0);
});

test("diagnostics have a visible summary without forcing their contents open", async () => {
  const { ui, $ } = await panel();
  $("skillDiagnosticsGroup").open = false;
  ui.renderExtensions("skills", { items: [], diagnostics: [{ name: "Legacy_Notes", reason: "unsupported_name" }] });
  expect($("skillDiagnosticsSummary").textContent).toBe("1 item needs attention");
  expect($("skillDiagnosticsGroup").hidden).toBe(false);
  expect($("skillDiagnosticsGroup").open).toBe(false);
  ui.renderExtensions("skills", { items: [], diagnostics: [] });
  expect($("skillDiagnosticsGroup").hidden).toBe(true);
});

test("closing the panel clears credentials and restores list views", async () => {
  const { ui, $ } = await panel();
  ui.editExtensionMcp(mcp); ui.addExtensionHeader();
  $("extensionHeaderRows").children[0]!.querySelectorAll("input")[1]!.value = "synthetic-private-value";
  ui.resetExtensionViews();
  expect($("extensionHeaderRows").children).toHaveLength(0);
  expect($("extensionMcpEditor").hidden).toBe(true);
  expect($("extensionSkillEditor").hidden).toBe(true);
});

test("the Skill detail return action follows the content in its own action row", async () => {
  const { html } = await panel();
  const detail = html.match(/<section id="skillDetail"[\s\S]*?<\/section>/)?.[0];
  if (!detail) throw new Error("Missing Skill detail view");
  expect(detail.indexOf('id="backExtensionSkills"')).toBeGreaterThan(detail.indexOf('id="skillDetailMarkdown"'));
  expect(detail).toContain('id="skillDetailActions"');
});

const sourceCheckout = existsSync(new URL("../../tools/opensource/source-checkout", import.meta.url));
test.skipIf(!sourceCheckout)("the native CI selector actually runs the remote MCP activation regression", async () => {
  const workflow = await Bun.file(new URL("../../.github/workflows/ci.yml", import.meta.url)).text();
  const native = await Bun.file(new URL("../../runtime-service/src/entry/runtime-reload.real.test.ts", import.meta.url)).text();
  const scenarios = workflow.match(/for scenario in ([^;]+); do/)?.[1]?.split(/\s+/);
  expect(scenarios).toContain("remote_mcp");
  expect(native).toContain('test("remote_mcp: explicit reload activates remote MCP');
});

test("extension name patterns compile and validate names under modern browser Unicode sets", async () => {
  const { html } = await panel();
  for (const field of [
    { id: "extensionSkillName", valid: ["ui-probe", "skill-1"], invalid: ["Upper", "has_space", "two words"] },
    { id: "extensionMcpName", valid: ["uiprobe", "Remote.mcp-1_a"], invalid: ["two words", "a/b"] },
  ]) {
    const pattern = html.match(new RegExp('id="' + field.id + '" pattern="([^"]+)"'))?.[1];
    if (!pattern) throw new Error("Missing extension name pattern");
    const expression = new RegExp("^(?:" + pattern + ")$", "v");
    for (const name of field.valid) expect(expression.test(name)).toBe(true);
    for (const name of field.invalid) expect(expression.test(name)).toBe(false);
  }
});

test("extension lists retain safe diagnostics, native state and per-Skill validation errors without HTML injection", async () => {
  const { ui, $ } = await panel();
  ui.renderExtensions("skills", { items: [{ name: "example", description: "<script>private</script>",
    state: "not_loaded", validation_error: "missing description" }], diagnostics: [{ name: "Legacy_Notes", reason: "unsupported_name" }] });
  expect($("skillDiagnostics").textContent).toContain("Legacy_Notes: unsupported_name");
  const row = $("extensionSkills").children[0]!;
  expect(row.children[1]!.textContent).toContain("not_loaded");
  expect(row.children[1]!.textContent).toContain("validation_error: missing description");
  expect(row.children[1]!.textContent).toContain("<script>private</script>");
});

test("a failed Skills read is explicit but does not hide a successful remote MCP list", async () => {
  const { ui, $, seen } = await panel(async (path) => {
    if (path.endsWith("/skills")) throw Object.assign(new Error("Native unavailable"), { status: 502, code: "upstream_failed" });
    return { items: [mcp], diagnostics: [] };
  });
  await ui.extensionAction(() => ui.loadExtensions());
  expect($("extensionSkills").children[0]!.textContent).toBe("Could not read skills: Native unavailable");
  expect($("extensionMcps").children[0]!.children[0]!.textContent).toBe("remote");
  expect($("extensionStatus").textContent).toContain("could not be read");
  expect(seen.some((call) => call.path.endsWith("/mcp?type=remote"))).toBe(true);
});

test.each(["keep", "replace", "clear"])("MCP header mode %s never echoes null placeholders or reloads automatically", async (mode) => {
  const { ui, $, seen } = await panel();
  ui.editExtensionMcp(mcp); $("extensionHeaderMode").value = mode;
  if (mode === "replace") {
    ui.addExtensionHeader();
    const inputs = $("extensionHeaderRows").children[0]!.querySelectorAll("input");
    inputs[0]!.value = "X-New"; inputs[1]!.value = "synthetic-private-value";
    expect(inputs[1]!.type).toBe("password");
  }
  await ui.submitExtensionMcp(submit);
  const write = seen.find((call) => call.init.method === "PUT")!;
  expect(write.path).toEndWith("/mcp/remote");
  const data = JSON.parse(String(write.init.body));
  if (mode === "keep") expect(Object.hasOwn(data, "headers")).toBe(false);
  if (mode === "clear") expect(data.headers).toEqual({});
  if (mode === "replace") expect(data.headers).toEqual({ "X-New": "synthetic-private-value" });
  expect($("extensionHeaderRows").children).toHaveLength(0);
  expect($("extensionPending").textContent).toContain("reload_required: true");
  expect(seen.some((call) => call.path === "/v1/agent/reload")).toBe(false);
});

test("retrying a failed MCP Replace requires fresh headers instead of sending Clear", async () => {
  let writes = 0;
  const { ui, $, seen } = await panel(async (_path, init) => {
    if (init?.method !== "PUT") return { items: [], diagnostics: [] };
    if (++writes === 1) throw new Error("Temporarily unavailable");
    return { reload_required: true };
  });
  ui.editExtensionMcp(mcp); $("extensionHeaderMode").value = "replace";
  const enterHeader = (value: string) => {
    ui.addExtensionHeader();
    const [name, input] = $("extensionHeaderRows").children[0]!.querySelectorAll("input");
    name!.value = "Authorization"; input!.value = value;
  };
  enterHeader("first-fixture-value");
  await ui.submitExtensionMcp(submit);
  expect($("extensionStatus").textContent).toContain("Temporarily unavailable");
  expect($("extensionHeaderRows").children).toHaveLength(0);
  expect($("extensionHeaderMode").value).toBe("replace");
  await ui.submitExtensionMcp(submit);
  expect(writes).toBe(1);
  expect($("extensionStatus").textContent).toContain("Enter at least one header");
  expect(ui.needsReload).toBe(false);
  ui.addExtensionHeader();
  await ui.submitExtensionMcp(submit);
  expect(writes).toBe(1);
  expect($("extensionStatus").textContent).toContain("Enter at least one header");
  $("extensionHeaderRows").children[0]!.remove();
  enterHeader("new-fixture-value");
  await ui.submitExtensionMcp(submit);
  expect(writes).toBe(2);
  expect(JSON.parse(String(seen.filter(({ init }) => init.method === "PUT")[1]!.init.body)).headers)
    .toEqual({ Authorization: "new-fixture-value" });
  expect($("extensionHeaderRows").children).toHaveLength(0);
});

test("duplicate header names fail before any write, while a reserved prototype name is an ordinary header key", async () => {
  const { ui, $, seen } = await panel();
  ui.editExtensionMcp(mcp); $("extensionHeaderMode").value = "replace";
  for (let index = 0; index < 2; index++) {
    ui.addExtensionHeader(); const inputs = $("extensionHeaderRows").children[index]!.querySelectorAll("input");
    inputs[0]!.value = "__proto__"; inputs[1]!.value = "synthetic";
  }
  await ui.submitExtensionMcp(submit);
  expect($("extensionStatus").textContent).toContain("unique");
  expect(seen).toHaveLength(0);
  $("extensionHeaderRows").children[1]!.remove();
  expect(JSON.parse(JSON.stringify(ui.extensionMcpPayload())).headers).toEqual({ ["__proto__"]: "synthetic" });
});

test("read-only write errors show only the explanation and do not claim a save or activation", async () => {
  const { ui, $, seen } = await panel(async () => { throw Object.assign(new Error("Read-only extension mount"), { status: 403, code: "read_only" }); });
  ui.editExtensionMcp(mcp);
  await ui.submitExtensionMcp(submit);
  expect($("extensionStatus").textContent).toBe("Read-only extension mount");
  expect(ui.needsReload).toBe(false);
  expect(seen).toHaveLength(1);
});

test("invalid uploads show only the explanation, and HTTP-only failures have a readable fallback", async () => {
  const { ui, $ } = await panel();
  await ui.extensionAction(() => Promise.reject(Object.assign(
    new Error("The archive root must contain SKILL.md"), { status: 422, code: "extension_invalid" },
  )), true);
  expect($("extensionStatus").textContent).toBe("The archive root must contain SKILL.md");
  expect(ui.needsReload).toBe(false);
  await ui.extensionAction(() => Promise.reject(Object.assign(new Error("HTTP 502"), { status: 502 })));
  expect($("extensionStatus").textContent).toBe("The request failed. Please try again.");
});

test("a successful write followed by failed refresh is not presented as an uncommitted write", async () => {
  const { ui, $ } = await panel(async (_path, init) => {
    if (init?.method === "PUT") return { reload_required: true };
    throw new Error("Offline");
  });
  ui.editExtensionMcp(mcp); await ui.submitExtensionMcp(submit);
  expect($("extensionStatus").textContent).toContain("Saved, but refresh failed");
  expect(ui.needsReload).toBe(true);
});

test("an older succeeded reload cannot clear a later write's pending activation", async () => {
  const { ui, $ } = await panel();
  ui.editExtensionMcp(mcp); await ui.submitExtensionMcp(submit);
  ui.renderExtensionReload({ id: "old-operation", state: "succeeded", error: null });
  expect(ui.needsReload).toBe(true);
  expect($("extensionPending").textContent).toContain("not activated");
});

test("failed reloads show the explanation and never clear pending activation", async () => {
  const { ui, $ } = await panel();
  ui.editExtensionMcp(mcp); await ui.submitExtensionMcp(submit);
  ui.renderExtensionReload({ id: "failed-operation", state: "failed",
    error: { code: "agent_reload_failed", message: "Agent reload failed" } });
  expect($("extensionReloadStatus").textContent).toBe("Agent reload: failed · Agent reload failed");
  expect(ui.needsReload).toBe(true);
});

test("explicit activation uses when_idle and clears pending only for its own successful operation", async () => {
  const { ui, $, seen } = await panel(async (path, init) => path === "/v1/agent/reload" ?
    { id: "new-operation", state: "succeeded", error: null } : init?.method ? { reload_required: true } : { items: [], diagnostics: [] });
  ui.editExtensionMcp(mcp); await ui.submitExtensionMcp(submit);
  $("extensionsDialog").open = true;
  ui.reloadExtensions();
  await Bun.sleep(0);
  const reload = seen.find((call) => call.path === "/v1/agent/reload" && call.init.method === "POST")!;
  expect(JSON.parse(String(reload.init.body))).toEqual({ mode: "when_idle" });
  expect($("extensionPending").textContent).toContain("Explicit reload succeeded");
  expect(ui.needsReload).toBe(false);
});

test("reload polling survives a busy refresh and status failure without erasing notices or repeating POST", async () => {
  let reads = 0;
  const { ui, $, seen, timers, tick } = await panel(async (path, init) => {
    if (path !== "/v1/agent/reload") return init?.method ? { reload_required: true } : { items: [], diagnostics: [] };
    if (init?.method === "POST") return { id: "reload", state: "waiting" };
    if (++reads === 2) throw new Error("Agent temporarily unavailable");
    return { id: "reload", state: reads < 4 ? "reloading" : "succeeded" };
  });
  ui.editExtensionMcp(mcp); await ui.submitExtensionMcp(submit);
  $("extensionsDialog").open = true;
  ui.reloadExtensions(); await Bun.sleep(0);
  let finishRefresh!: () => void;
  const refreshing = ui.extensionAction(() => new Promise<void>((resolve) => { finishRefresh = resolve; }));
  $("extensionStatus").textContent = "Keep this notice";
  await tick();
  expect($("extensionReloadStatus").textContent).toContain("Status unavailable");
  expect($("reloadExtensions").disabled).toBe(true);
  expect(ui.needsReload).toBe(true);
  finishRefresh(); await refreshing;
  await tick();
  expect($("extensionReloadStatus").textContent).toBe("Agent reload: reloading");
  expect($("extensionStatus").textContent).toBe("Keep this notice");
  await tick();
  expect($("extensionReloadStatus").textContent).toBe("Agent reload: succeeded");
  expect($("reloadExtensions").disabled).toBe(false);
  expect(ui.needsReload).toBe(false);
  expect(timers.size).toBe(0);
  expect(seen.filter(({ path, init }) => path === "/v1/agent/reload" && init.method === "POST")).toHaveLength(1);
});

test("closing the panel cancels polling and ignores a late result after reopening", async () => {
  let finishOldRead!: (value: unknown) => void;
  let reads = 0;
  const { ui, $, seen, timers } = await panel(async () => ++reads === 1 ?
    new Promise((resolve) => { finishOldRead = resolve; }) : { id: "new", state: "failed" });
  $("extensionsDialog").open = true;
  void ui.checkExtensionReload();
  await ui.checkExtensionReload();
  expect(seen).toHaveLength(1);
  $("extensionsDialog").open = false;
  ui.stopExtensionReloadPolling();
  expect(seen[0]?.init.signal?.aborted).toBe(true);
  $("extensionsDialog").open = true;
  await ui.checkExtensionReload();
  finishOldRead({ id: "old", state: "waiting" });
  await Bun.sleep(0);
  expect($("extensionReloadStatus").textContent).toBe("Agent reload: failed");
  expect(timers.size).toBe(0);
});

test("a missing reload result releases reload controls without claiming activation", async () => {
  const { ui, $, timers } = await panel(async (path, init) => path === "/v1/agent/reload" ?
    (init?.method === "POST" ? { id: "reload", state: "waiting" } : null) :
    init?.method ? { reload_required: true } : { items: [], diagnostics: [] });
  ui.editExtensionMcp(mcp); await ui.submitExtensionMcp(submit);
  $("extensionsDialog").open = true;
  ui.reloadExtensions(); await Bun.sleep(0);
  expect($("extensionReloadStatus").textContent).toContain("No reload result is available");
  expect($("reloadExtensions").disabled).toBe(false);
  expect(ui.needsReload).toBe(true);
  expect(timers.size).toBe(0);
});

test("Skill uploads are raw tar requests and their declared cap matches the generated contract source", async () => {
  const { ui, $, seen, html } = await panel();
  const archive = new Blob(["synthetic tar bytes"]);
  $("extensionSkillName").value = "example"; $("extensionSkillTar").files = [archive];
  await ui.submitExtensionSkill(submit);
  const write = seen.find((call) => call.init.method === "PUT")!;
  expect(write.init.body).toBe(archive);
  expect(write.init.headers).toEqual({ "content-type": "application/x-tar" });
  expect(html).toContain(EXTENSION_SKILL_LIMITS.file_bytes / 1_000_000 + " MB/file");
  expect(html).toContain(EXTENSION_SKILL_LIMITS.total_bytes / 1_000_000 + " MB total");
  expect(html).toContain(EXTENSION_SKILL_LIMITS.archive_bytes / 1_000_000 + " MB");
  expect(html).toContain("file.size > " + EXTENSION_SKILL_LIMITS.archive_bytes.toLocaleString("en-US").replaceAll(",", "_"));
});

test.each([EXTENSION_SKILL_LIMITS.archive_bytes, EXTENSION_SKILL_LIMITS.archive_bytes + 1])(
  "MB labels preserve the exact decimal tar boundary at %i bytes", async (size) => {
    const { ui, $, seen } = await panel();
    $("extensionSkillName").value = "example";
    $("extensionSkillTar").files = [new class extends Blob { override get size() { return size; } }()];
    await ui.submitExtensionSkill(submit);
    if (size === EXTENSION_SKILL_LIMITS.archive_bytes) {
      expect(seen.some((call) => call.init.method === "PUT")).toBe(true);
    } else {
      expect(seen).toHaveLength(0);
      expect($("extensionStatus").textContent).toContain("51 MB");
      expect($("extensionStatus").textContent).not.toContain("51,000,000");
      expect(ui.needsReload).toBe(false);
    }
  },
);
