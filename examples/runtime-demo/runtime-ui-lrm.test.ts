// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { DEFAULT_LIMIT_TABLE } from "../../shared/contracts/src/instance-budgets.ts";

type Seen = Array<{ path: string; method: string; body: Record<string, unknown> | null }>;
type Key = { key: string; preventDefault: () => void };
// The parts of a DOM element the model boxes use.
type Element = { id: string; value: string; textContent: string; hidden: boolean; disabled: boolean; className: string;
  children: Element[]; attributes: Record<string, string>;
  classList: { add: (value: string) => void; remove: (value: string) => void; contains: (value: string) => boolean };
  append: (...items: Element[]) => void; replaceChildren: () => void; select: () => void;
  setAttribute: (name: string, value: string) => void; removeAttribute: (name: string) => void;
  onfocus?: () => void; oninput?: () => void; onblur?: () => void; onkeydown?: (event: Key) => void };
function element(): Element {
  const node: Element = { id: "", value: "", textContent: "", hidden: false, disabled: false, className: "", children: [], attributes: {},
    classList: {
      add: (value) => { if (!node.classList.contains(value)) node.className = (node.className + " " + value).trim(); },
      remove: (value) => { node.className = node.className.split(" ").filter((item) => item !== value).join(" "); },
      contains: (value) => node.className.split(" ").includes(value),
    },
    append(...items) { node.children.push(...items); }, replaceChildren() { node.children = []; }, select() {},
    setAttribute(name, value) { node.attributes[name] = value; }, removeAttribute(name) { delete node.attributes[name]; } };
  return node;
}
type Node = Partial<Omit<Element, "append" | "classList">> & { dataset?: Record<string, string>;
  options?: { value: string; textContent: string }[]; append?: (item: never) => void;
  classList?: { add: (value: string) => void; remove: (value: string) => void; contains?: (value: string) => boolean } };
type Panel = { refreshProviders: (preferred?: string) => Promise<void>; connectProvider: () => Promise<void>;
  saveCloudModel: () => Promise<void>; refreshModelSettings: () => Promise<void>;
  refreshLocal: () => Promise<void>; connectLocal: () => Promise<void>; deleteLocal: () => Promise<void>;
  saveLocalModel: () => Promise<void>; refreshModelChoices: () => Promise<void>; chooseModel: (alias: string) => void; rememberModel: (alias: string, threadId?: string) => void;
  refreshModelChoicesWhenApplied: () => Promise<void>; bindModelBox: (id: string) => void };

const sourceTest = test.skipIf(!existsSync(new URL("../../tools/opensource/source-checkout", import.meta.url)));

async function copyDeliveryFiles(source: string, destination: string): Promise<void> {
  const workflow = await Bun.file(new URL("../../.github/workflows/build-image.yml", import.meta.url)).text();
  const assembly = workflow.match(/- name: Assemble delivery package[\s\S]*?(?=\n      - name:)/)?.[0];
  if (!assembly) throw new Error("Delivery package assembly step is missing");
  const files = [...assembly.matchAll(new RegExp(`${source}/([\\w.-]+)`, "g"))];
  expect(files.length).toBeGreaterThan(0);
  await mkdir(destination, { recursive: true });
  for (const [, name] of files) {
    if (!name) throw new Error("Delivery source filename is missing");
    await copyFile(new URL(`../../${source}/${name}`, import.meta.url), join(destination, name));
  }
}

sourceTest("delivery workflow packages the standalone demo as three files with an inline renderer", async () => {
  const directory = await mkdtemp(join(tmpdir(), "superclaw-delivery-ui-"));
  try {
    await copyDeliveryFiles("examples/runtime-demo", directory);
    expect((await readdir(directory)).sort()).toEqual(["runtime-trajectory.html", "runtime-ui.html", "runtime-ui.ts"]);
    const runtime = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      if (new URL(request.url).pathname === "/v1/status") return Response.json({ startup: "ready", accepting_turns: true });
      return Response.json({ aliases: [] });
    } });
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port;
    probe.stop(true);
    const ui = Bun.spawn(["bun", "runtime-ui.ts"], { cwd: directory,
      env: { ...process.env, SUPERCLAW_DEMO_UI_PORT: String(port), SUPERCLAW_DEMO_RUNTIME_PORT: String(runtime.port),
        SUPERCLAW_DEMO_TOKEN: "fixture-delivery-token" }, stdout: "ignore", stderr: "pipe" });
    try {
      const base = `http://127.0.0.1:${port}`;
      let ready = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        if (ui.exitCode !== null) throw new Error(await new Response(ui.stderr).text());
        try { ready = (await fetch(base + "/demo/config")).ok; }
        catch (error) {
          if (!(error instanceof TypeError) && !(error instanceof Error && "code" in error && error.code === "ConnectionRefused")) throw error;
        }
        if (ready) break;
        await Bun.sleep(50);
      }
      expect(ready).toBe(true);
      const page = await (await fetch(base + "/")).text();
      expect(page).toContain('<script id="a2ui-render">');
      expect(page).toContain("global.SuperclawA2ui = { renderSurface, renderTool, releaseHidden }");
      expect(page).not.toContain('<script src="/a2ui-render.js">');
      expect((await fetch(base + "/a2ui-render.js")).status).toBe(404);
      expect((await fetch(base + "/runtime-trajectory.html")).status).toBe(200);
    } finally {
      ui.kill("SIGTERM");
      await ui.exited;
      runtime.stop(true);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

sourceTest("delivery workflow packages the generated A2UI catalog", async () => {
  const directory = await mkdtemp(join(tmpdir(), "superclaw-delivery-guide-"));
  try {
    await copyDeliveryFiles("deploy/userguide", directory);
    const catalog = await Bun.file(join(directory, "superclaw_a2ui_catalog.json")).text();
    // Compare copied bytes to their delivery source; Windows checkout line endings may differ from generated files.
    expect(catalog).toBe(
      await Bun.file(new URL("../../deploy/userguide/superclaw_a2ui_catalog.json", import.meta.url)).text(),
    );
    expect(JSON.parse(catalog)).toEqual(
      await Bun.file(new URL("../../shared/contracts/generated/a2ui/superclaw-catalog-v1.json", import.meta.url)).json(),
    );
  } finally { await rm(directory, { recursive: true, force: true }); }
});

// Runs the page's model-panel script against fake DOM nodes and the given management fetch.
async function loadPanel(fetchMock: (path: string, init?: RequestInit) => Promise<Response>,
  state: { active: { done: boolean } | null; model?: string } = { active: null }, storage: Record<string, string> = {}) {
  const html = await Bun.file(new URL("./runtime-ui.html", import.meta.url)).text();
  const start = html.indexOf("  const lrmPath = '/demo/lrm';");
  const end = html.indexOf("  function titleFor(", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const select = () => ({ value: "", disabled: false, options: [] as { value: string; textContent: string }[],
    replaceChildren() { this.options = []; this.value = ""; },
    append(item: { value: string; textContent: string }) { this.options.push(item); if (this.options.length === 1) this.value = item.value; } });
  const classes = new Set<string>();
  const nodes: Record<string, Node> = {
    catalogProvider: select(), cloudModel: select(), providerKey: { value: "" }, providerStatus: { textContent: "" },
    customFields: {}, customProviderId: { value: "" }, customBaseUrl: { value: "" },
    connectProvider: {}, saveCloudModel: {}, refreshModelSettings: {}, modelStatus: { textContent: "",
      classList: { add: (value) => { classes.add(value); }, remove: (value) => { classes.delete(value); } } },
    localStatus: { textContent: "" }, localBaseUrl: { value: "" }, localKey: { value: "" }, connectLocal: {},
    deleteLocal: { textContent: "" }, localModel: select(), saveLocalModel: {}, modelPick: select(),
    localEffort: { value: "model_default" }, cloudEffort: { value: "model_default" }, effortPick: select(),
    localModelSearch: element(), localModelList: Object.assign(element(), { hidden: true }), localModelCount: { textContent: "" },
    cloudModelSearch: element(), cloudModelList: Object.assign(element(), { hidden: true }), cloudModelCount: { textContent: "" },
  };
  const notices: string[] = [];
  const alerts: string[] = [];
  const ui = runInNewContext(`${html.slice(start, end)}\n({ refreshProviders, connectProvider, saveCloudModel, refreshModelSettings,
    refreshLocal, connectLocal, deleteLocal, saveLocalModel,
    refreshModelChoices, chooseModel, rememberModel, refreshModelChoicesWhenApplied, bindModelBox })`, {
    state, $: (id: string) => nodes[id], fetch: fetchMock, showMessage: async (_title: string, message: string) => { alerts.push(message); },
    localStorage: { getItem: (key: string) => storage[key] ?? null, setItem: (key: string, value: string) => { storage[key] = value; } }, Response, Map, updateControls: () => {},
    setTimeout: (callback: () => void) => setTimeout(callback, 0),
    api: (path: string) => fetchMock(path).then((response) => response.json()),
    document: { createElement: element },
    notify: (message: string) => notices.push(message), encodeURIComponent,
    json: (method: string, value: object) => ({ method, body: JSON.stringify(value), headers: { "content-type": "application/json" } }),
  }) as Panel;
  return { ui, nodes, notices, classes, alerts };
}

test("reasoning effort: saves send the chosen default, an unsupported one alerts, and the composer offers an alias's efforts", async () => {
  const seen: Seen = [];
  let refuse = false;
  const aliases = [
    { alias: "local-model", status: "ready", context: 32768, reasoning_effort: "low", reasoning_efforts: ["model_default", "off", "low"] },
    { alias: "cloud-model", status: "ready", context: 32768, reasoning_effort: "model_default", reasoning_efforts: ["model_default"] },
    { alias: "auto", status: "ready", context: 32768, reasoning_effort: null, reasoning_efforts: null },
  ];
  const settings = { pending: false, saved: { local: { model_id: "qwen", reasoning_effort: "low" }, cloud: null },
    effective: { local: { model_id: "qwen", reasoning_effort: "low" }, cloud: null }, aliases };
  const { ui, nodes, alerts } = await loadPanel(async (path, init) => {
    seen.push({ path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
    if (path === "/v1/status") return Response.json({ model_settings: { state: "idle" } });
    if (path.endsWith("/model-settings") && init?.method === "PATCH" && refuse) {
      return Response.json({ error: { code: "reasoning_effort_unsupported", message: "no" } }, { status: 422 });
    }
    if (path.endsWith("/model-settings")) return Response.json(settings);
    if (path.endsWith("/local")) return Response.json({ managed_by: "user", base_url: "http://local/v1", key_status: "configured", default: null });
    if (path.endsWith("/local/models")) return Response.json({ models: [{ model_id: "qwen", selectable: true }] });
    return Response.json({});
  }, { active: null, model: "" });
  await ui.refreshModelSettings();
  expect([nodes.localEffort?.value, nodes.cloudEffort?.value]).toEqual(["low", "model_default"]);
  await ui.refreshLocal();
  nodes.localModel!.value = "qwen";
  nodes.localEffort!.value = "off";
  await ui.saveLocalModel();
  expect(seen.find((item) => item.method === "PATCH")?.body).toEqual({ local: { model_id: "qwen", reasoning_effort: "off" } });
  refuse = true;
  nodes.localEffort!.value = "high";
  await ui.saveLocalModel();
  expect(alerts).toHaveLength(1);
  expect(nodes.modelStatus?.textContent).toContain("does not support the chosen reasoning effort");
  ui.chooseModel("local-model");
  expect(nodes.effortPick?.options?.map((item) => item.value)).toEqual(["", "model_default", "off", "low"]);
  // The first option follows Model settings: it sends no effort, so LRM applies the saved default.
  expect(nodes.effortPick?.options?.map((item) => item.textContent)).toEqual(["Effort: as configured (Low)",
    "Effort: Model's own", "Effort: Off", "Effort: Low"]);
  expect([nodes.effortPick?.value, nodes.effortPick?.disabled]).toEqual(["", false]);
  ui.chooseModel("auto");
  expect([nodes.effortPick?.value, nodes.effortPick?.disabled]).toEqual(["", true]);
  expect(nodes.effortPick?.options?.map((item) => item.textContent)).toEqual(["Effort: as configured"]);
});

test("model panel clears keys, saves for idle application and refreshes coordination without writing", async () => {
  const seen: Seen = [];
  let connected = false, pending = false, failFirstProbe = true;
  let coordinationFailed = false;
  const cloud = { provider_id: "minimax-cn-coding-plan", model_id: "MiniMax-M2.5" };
  const fetchMock = async (path: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    seen.push({ path, method: init?.method || "GET", body });
    if (path.endsWith("/cloud/catalog")) return Response.json({ entries: [{ catalog_id: cloud.provider_id,
      display_name: "MiniMax CN", base_url: "https://api.minimax.cn/v1", configured: connected }] });
    if (path.endsWith("/cloud/providers")) return Response.json({ providers: connected ? [
      { provider_id: cloud.provider_id, catalog_id: cloud.provider_id, managed_by: "user", key_status: "configured" }] : [] });
    if (path.endsWith("/cloud/providers/" + cloud.provider_id) && init?.method === "PUT") {
      if (failFirstProbe) { failFirstProbe = false; return Response.json({ title: "upstream_probe_failed" }, { status: 424 }); }
      connected = true; return Response.json({ key_status: "configured" }, { status: 201 });
    }
    if (path.endsWith("/cloud/providers/" + cloud.provider_id + "/models")) {
      return Response.json({ models: [{ model_id: cloud.model_id, selectable: true }] });
    }
    if (path.endsWith("/model-settings") && init?.method === "PATCH") {
      pending = true; return Response.json({ pending });
    }
    if (path.endsWith("/model-settings")) return Response.json({ pending, saved: { cloud: pending ? cloud : null },
      effective: { cloud: null }, aliases: [{ alias: "auto", status: "auto_route_not_configured", context: null }] });
    if (path === "/v1/status") return Response.json({ model_settings: {
      state: coordinationFailed ? "failed" : pending ? "pending" : "idle",
      error: coordinationFailed ? { code: "storage_unavailable" } : null,
    } });
    throw new Error("Unexpected request");
  };
  const state = { active: null as { done: boolean } | null };
  const { ui, nodes, notices, classes } = await loadPanel(fetchMock, state);
  await ui.refreshProviders();
  expect(nodes.catalogProvider?.options?.map((item) => item.value)).toEqual([cloud.provider_id, "__custom__"]);
  expect(nodes.cloudModel?.disabled).toBe(true);
  nodes.providerKey!.value = "sk-ui-test-secret";
  await ui.connectProvider();
  expect(nodes.providerKey?.value).toBe("");
  expect(nodes.cloudModel?.disabled).toBe(true);
  expect(classes.has("error")).toBe(true);
  expect(nodes.modelStatus?.textContent).toContain("the upstream was not saved and no model list will appear");
  expect(nodes.modelStatus?.textContent).toContain("HTTP(S)_PROXY / NO_PROXY");
  expect(nodes.modelStatus?.textContent).not.toContain("sk-ui-test-secret");
  nodes.providerKey!.value = "sk-ui-test-secret";
  await ui.connectProvider();
  expect(nodes.providerKey?.value).toBe("");
  expect(nodes.cloudModel?.disabled).toBe(false);
  expect(classes.has("error")).toBe(false);
  expect(seen.find((item) => item.method === "PUT")?.body).toEqual({ api_key: "sk-ui-test-secret" });
  await ui.saveCloudModel();
  expect(nodes.modelStatus?.textContent).toContain("Pending: yes");
  expect(nodes.modelStatus?.textContent).toContain("Runtime coordination: pending");
  expect(seen.some((item) => item.path.endsWith("/model-settings/apply"))).toBe(false);
  state.active = { done: false };
  await ui.refreshModelSettings();
  expect(nodes.modelStatus?.textContent).toContain("Pending: yes");
  expect(nodes.refreshModelSettings?.disabled).toBe(false);
  const beforeRefresh = seen.length;
  pending = false;
  await ui.refreshModelSettings();
  expect(nodes.modelStatus?.textContent).toContain("Pending: no");
  expect(nodes.modelStatus?.textContent).toContain("Runtime coordination: idle");
  expect(seen.slice(beforeRefresh).every((item) => item.method === "GET")).toBe(true);
  coordinationFailed = true;
  await ui.refreshModelSettings();
  expect(classes.has("error")).toBe(true);
  expect(nodes.modelStatus?.textContent).toContain("failed · storage_unavailable");
  coordinationFailed = false;
  expect(seen.some((item) => item.path.endsWith("/model-settings/apply"))).toBe(false);
  expect(seen.find((item) => item.method === "PATCH")?.body).toMatchObject({ cloud });
  expect(notices.join(" ")).not.toContain("sk-ui-test-secret");
});

test("model panel adds a cloud provider at a custom address and keeps it selectable", async () => {
  const seen: Seen = [];
  const custom = { provider_id: "my-cloud", type: "openai_compatible", managed_by: "user", base_url: "https://cloud.test/v1",
    key_status: "configured", catalog_id: null };
  let added = false;
  const fetchMock = async (path: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    seen.push({ path, method: init?.method || "GET", body });
    if (path.endsWith("/cloud/catalog")) return Response.json({ entries: [{ catalog_id: "openai", display_name: "OpenAI",
      base_url: "https://api.openai.com/v1", configured: false }] });
    if (path.endsWith("/cloud/providers")) return Response.json({ providers: added ? [custom] : [] });
    if (path.endsWith("/cloud/providers/my-cloud") && init?.method === "PUT") { added = true; return Response.json(custom, { status: 201 }); }
    if (path.endsWith("/cloud/providers/my-cloud/models")) return Response.json({ models: [{ model_id: "m1", selectable: true }] });
    if (path.endsWith("/model-settings")) return Response.json({ pending: false, saved: {}, effective: {}, aliases: [] });
    if (path === "/v1/status") return Response.json({ model_settings: { state: "idle", error: null } });
    throw new Error("Unexpected request");
  };
  const { ui, nodes, notices } = await loadPanel(fetchMock);
  await ui.refreshProviders("__custom__");
  expect(nodes.catalogProvider?.value).toBe("__custom__");
  expect(nodes.customFields?.hidden).toBe(false);
  nodes.customProviderId!.value = "openai";
  nodes.customBaseUrl!.value = "https://cloud.test/v1";
  await ui.connectProvider();
  expect(notices.at(-1)).toContain("built-in catalog");
  nodes.customProviderId!.value = "Bad ID";
  await ui.connectProvider();
  expect(notices.at(-1)).toContain("Invalid provider ID format");
  expect(nodes.modelStatus?.textContent).toContain("Invalid provider ID format");
  expect(seen.some((item) => item.method === "PUT")).toBe(false);
  nodes.customProviderId!.value = "my-cloud";
  nodes.providerKey!.value = "sk-ui-test-secret";
  await ui.connectProvider();
  // The form sends no protocol: LRM infers it from the address and the selected model.
  expect(seen.find((item) => item.method === "PUT")?.body).toEqual({
    base_url: "https://cloud.test/v1", api_key: "sk-ui-test-secret" });
  expect(nodes.providerKey?.value).toBe("");
  expect(nodes.catalogProvider?.options?.map((item) => item.value)).toEqual(["openai", "my-cloud", "__custom__"]);
  expect(nodes.catalogProvider?.value).toBe("my-cloud");
  expect(nodes.customProviderId?.value).toBe("my-cloud");
  expect(nodes.customProviderId?.disabled).toBe(true);
  expect(nodes.cloudModel?.options?.map((item) => item.value)).toEqual(["m1"]);
  // Entering an ID that already exists in the custom form updates that provider.
  nodes.catalogProvider!.value = "__custom__";
  nodes.customProviderId!.value = "my-cloud";
  nodes.customBaseUrl!.value = "https://cloud.test/v1";
  await ui.connectProvider();
  expect(seen.filter((item) => item.method === "PUT")).toHaveLength(2);
  expect(seen.filter((item) => item.method === "PUT")[1]?.body).toEqual({ base_url: "https://cloud.test/v1" });
});

test("composer model picker offers only ready aliases from Runtime model-settings and keeps a choice while it stays ready", async () => {
  const seen: string[] = [];
  let ready = ["cloud-model", "auto"];
  const states: string[] = [];
  const settings = () => Response.json({ pending: false, saved: {}, effective: {}, aliases: ["local-model", "cloud-model", "auto"].map((alias) =>
    ({ alias, status: ready.includes(alias) ? "ready" : "model_not_configured", context: null })) });
  const fetchMock = async (path: string) => {
    seen.push(path);
    if (path.endsWith("/model-settings")) return settings();
    if (path === "/v1/status") return Response.json({ model_settings: { state: states.shift() ?? "idle", error: null } });
    throw new Error("Unexpected request");
  };
  const state: { active: null; model?: string } = { active: null };
  const { ui, nodes } = await loadPanel(fetchMock, state);
  await ui.refreshModelChoices();
  expect(seen).toEqual(["/v1/lrm/model-settings"]);
  expect(nodes.modelPick?.options?.map((item) => item.value)).toEqual(["", "cloud-model", "auto"]);
  expect([nodes.modelPick?.value, state.model, nodes.modelPick?.disabled]).toEqual(["", "", false]);
  ui.chooseModel("cloud-model");
  ready = ["cloud-model"];
  await ui.refreshModelSettings();
  expect([nodes.modelPick?.value, state.model]).toEqual(["cloud-model", "cloud-model"]);
  ready = [];
  await ui.refreshModelChoices();
  expect(nodes.modelPick?.options?.map((item) => item.textContent)).toEqual(["Configure a model first"]);
  expect([nodes.modelPick?.value, state.model, nodes.modelPick?.disabled]).toEqual(["", "", true]);
  // After a save, the choices wait until Runtime has applied the settings.
  states.push("pending", "applying", "idle");
  seen.length = 0; ready = ["local-model"];
  await ui.refreshModelChoicesWhenApplied();
  expect(seen).toEqual(["/v1/status", "/v1/status", "/v1/status", "/v1/lrm/model-settings"]);
  expect(nodes.modelPick?.options?.map((item) => item.value)).toEqual(["", "local-model"]);
});

test("model panel overrides the deployment's local, saves its model and restores the default", async () => {
  const seen: Seen = [];
  const defaultUrl = "http://default.test/v1", overrideUrl = "http://override.test/v1";
  const defaultView = { base_url: defaultUrl, key_status: "not_configured" };
  let overridden = false, pending = false, requireKey = true;
  const localView = () => ({ default_context: 65536, managed_by: overridden ? "user" : "deployment",
    base_url: overridden ? overrideUrl : defaultUrl, key_status: overridden ? "configured" : "not_configured",
    routing_embedding_status: "available", default: defaultView });
  const fetchMock = async (path: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    const method = init?.method || "GET";
    seen.push({ path, method, body });
    if (path.endsWith("/local") && method === "PUT") {
      if (requireKey && !body?.api_key) return Response.json({ title: "api_key_required" }, { status: 409 });
      overridden = true; return Response.json(localView(), { status: 201 });
    }
    if (path.endsWith("/local") && method === "DELETE") { overridden = false; return new Response(null, { status: 204 }); }
    if (path.endsWith("/local")) return Response.json(localView());
    if (path.endsWith("/local/models")) return Response.json({ models: [
      { model_id: "KaLM-embedding-v2.5", selectable: false }, { model_id: overridden ? "qwen-override" : "qwen", selectable: true }] });
    if (path.endsWith("/model-settings") && method === "PATCH") { pending = true; return Response.json({ pending }); }
    if (path.endsWith("/model-settings")) return Response.json({ pending,
      saved: { local: pending ? { model_id: "qwen-override" } : null, cloud: null }, effective: { local: null, cloud: null },
      aliases: [{ alias: "auto", status: "auto_route_not_configured", context: null }] });
    if (path === "/v1/status") return Response.json({ model_settings: { state: pending ? "pending" : "idle", error: null } });
    throw new Error("Unexpected request " + path);
  };
  const { ui, nodes, notices, classes } = await loadPanel(fetchMock);
  await ui.refreshLocal();
  expect(nodes.localStatus?.textContent).toContain("deployment default");
  expect(nodes.localBaseUrl?.value).toBe(defaultUrl);
  expect(nodes.deleteLocal?.textContent).toBe("Restore deployment default");
  expect(nodes.deleteLocal?.disabled).toBe(true);  // nothing to delete while the default is in use
  expect(nodes.localModel?.options?.map((item) => item.value)).toEqual(["qwen"]);

  nodes.localBaseUrl!.value = overrideUrl;
  await ui.connectLocal();  // refused: a changed address needs a key
  expect(classes.has("error")).toBe(true);
  expect(nodes.modelStatus?.textContent).toContain("enter a new key as well");
  requireKey = false;
  nodes.localKey!.value = "sk-local-secret";
  await ui.connectLocal();
  expect(nodes.localKey?.value).toBe("");
  expect(seen.filter((item) => item.method === "PUT").at(-1)?.body).toEqual({ base_url: overrideUrl, api_key: "sk-local-secret" });
  expect(nodes.localStatus?.textContent).toContain("overrides deployment default");
  expect(nodes.localStatus?.textContent).toContain(defaultUrl);
  expect(nodes.deleteLocal?.disabled).toBe(false);
  expect(nodes.localModel?.value).toBe("qwen-override");

  await ui.saveLocalModel();
  expect(seen.find((item) => item.method === "PATCH")?.body).toEqual({ local: { model_id: "qwen-override", reasoning_effort: "model_default" } });
  expect(nodes.modelStatus?.textContent).toContain("Saved local: qwen-override");
  expect(nodes.modelStatus?.textContent).toContain("Pending: yes");

  await ui.deleteLocal();
  expect(seen.some((item) => item.method === "DELETE" && item.path.endsWith("/local"))).toBe(true);
  expect(nodes.localStatus?.textContent).toContain("deployment default");
  expect(nodes.localBaseUrl?.value).toBe(defaultUrl);
  expect(notices).toContain("Deployment default local restored");
  expect(seen.some((item) => item.path.endsWith("/model-settings/apply"))).toBe(false);
  expect([...notices, nodes.modelStatus?.textContent, nodes.localStatus?.textContent].join(" ")).not.toContain("sk-local-secret");
});

test("local model box keeps the saved model after a refresh instead of falling back to the first option", async () => {
  let saved = "qwen-a";
  const fetchMock = async (path: string, init?: RequestInit) => {
    if (path.endsWith("/local")) return Response.json({ managed_by: "deployment", base_url: "http://default.test/v1", key_status: "configured", routing_embedding_status: "available" });
    if (path.endsWith("/local/models")) return Response.json({ models: ["qwen-a", "qwen-b"].map((model_id) => ({ model_id, selectable: true })) });
    if (path.endsWith("/model-settings") && init?.method === "PATCH") { saved = JSON.parse(String(init.body)).local.model_id; return Response.json({ pending: true }); }
    if (path.endsWith("/model-settings")) return Response.json({ pending: false, saved: { local: { model_id: saved }, cloud: null },
      effective: { local: null, cloud: null }, aliases: [] });
    if (path === "/v1/status") return Response.json({ model_settings: { state: "idle", error: null } });
    throw new Error("Unexpected request " + path);
  };
  const { ui, nodes } = await loadPanel(fetchMock);
  await ui.refreshLocal();
  expect(nodes.localModel?.value).toBe("qwen-a");
  nodes.localModel!.value = "qwen-b";
  await ui.saveLocalModel();
  expect(nodes.localModel?.value).toBe("qwen-b");
});

// The open model list as [vendor, model IDs] per group, or model IDs when ungrouped.
const listed = (node?: Node) => node?.children?.map((item) => item.attributes.role === "group"
  ? [item.attributes["aria-label"], item.children.filter((child) => child.attributes.role === "option").map((child) => child.textContent)]
  : item.textContent);
const activeModel = (node?: Node) => node?.children?.flatMap((item) => item.attributes.role === "group" ? item.children : [item])
  .filter((item) => item.classList.contains("active")).map((item) => item.textContent);
const key = (name: string) => { const event = { key: name, prevented: false, preventDefault() { event.prevented = true; } }; return event; };

async function loadAggregators() {
  const seen: Seen = [];
  const providers = [
    { provider_id: "openrouter", catalog_id: "openrouter", type: "openai_compatible", managed_by: "user", key_status: "configured" },
    { provider_id: "amazon-bedrock-us-west-2", catalog_id: "amazon-bedrock-us-west-2", type: "bedrock_converse", managed_by: "user", key_status: "configured" },
    { provider_id: "deepseek", catalog_id: "deepseek", type: "openai_compatible", managed_by: "user", key_status: "configured" },
  ];
  const models: Record<string, string[]> = {
    openrouter: ["openai/gpt-10", "plain-model", "anthropic/claude-sonnet-4.5", "openrouter/auto", "openai/gpt-5", "anthropic/claude-3.5-haiku"],
    "amazon-bedrock-us-west-2": ["us.anthropic.claude-sonnet-4-5-v1:0", "meta.llama3-70b-instruct-v1:0",
      "global.anthropic.claude-opus-4-5-v1:0", "anthropic.claude-3-haiku-v1:0", "amazon.nova-pro-v1:0"],
    deepseek: ["deepseek-reasoner", "deepseek-chat"],
  };
  const fetchMock = async (path: string, init?: RequestInit) => {
    seen.push({ path, method: init?.method || "GET", body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null });
    if (path.endsWith("/cloud/catalog")) return Response.json({ entries: providers.map((item) => ({ catalog_id: item.provider_id,
      display_name: item.provider_id, base_url: "https://cloud.test/v1", configured: true })) });
    if (path.endsWith("/cloud/providers")) return Response.json({ providers });
    const provider = /\/cloud\/providers\/([^/]+)\/models$/.exec(path)?.[1];
    if (provider) return Response.json({ models: [...models[provider]!.map((model_id) => ({ model_id, selectable: true })),
      { model_id: "embedding/unselectable", selectable: false }] });
    if (path.endsWith("/model-settings")) return Response.json({ pending: false,
      saved: { cloud: { provider_id: "openrouter", model_id: "anthropic/claude-sonnet-4.5" } }, effective: {}, aliases: [] });
    if (path === "/v1/status") return Response.json({ model_settings: { state: "idle", error: null } });
    throw new Error("Unexpected request " + path);
  };
  const panel = await loadPanel(fetchMock);
  panel.ui.bindModelBox("cloudModel");
  return { ...panel, seen };
}

test("cloud model box groups aggregator models by vendor and keeps single-vendor lists in upstream order", async () => {
  const { ui, nodes } = await loadAggregators();
  await ui.refreshProviders("openrouter");
  expect(nodes.cloudModelSearch?.value).toBe("anthropic/claude-sonnet-4.5");
  expect(nodes.cloudModelList?.hidden).toBe(true);
  nodes.cloudModelSearch!.onfocus!();
  expect(nodes.cloudModelList?.hidden).toBe(false);
  expect(listed(nodes.cloudModelList)).toEqual([
    ["anthropic", ["anthropic/claude-3.5-haiku", "anthropic/claude-sonnet-4.5"]],
    ["openai", ["openai/gpt-5", "openai/gpt-10"]],
    ["openrouter", ["openrouter/auto"]],
    ["Other", ["plain-model"]],
  ]);
  expect(activeModel(nodes.cloudModelList)).toEqual(["anthropic/claude-sonnet-4.5"]);
  await ui.refreshProviders("amazon-bedrock-us-west-2");
  nodes.cloudModelSearch!.onfocus!();
  expect(listed(nodes.cloudModelList)).toEqual([
    ["amazon", ["amazon.nova-pro-v1:0"]],
    ["anthropic", ["anthropic.claude-3-haiku-v1:0", "global.anthropic.claude-opus-4-5-v1:0", "us.anthropic.claude-sonnet-4-5-v1:0"]],
    ["meta", ["meta.llama3-70b-instruct-v1:0"]],
  ]);
  await ui.refreshProviders("deepseek");
  nodes.cloudModelSearch!.onfocus!();
  expect(listed(nodes.cloudModelList)).toEqual(["deepseek-reasoner", "deepseek-chat"]);
});

test("cloud model box filters by every typed term, picks by keyboard and restores the choice when left", async () => {
  const { ui, nodes, seen } = await loadAggregators();
  await ui.refreshProviders("openrouter");
  const search = nodes.cloudModelSearch!;
  expect(nodes.cloudModelCount?.textContent).toBe("6 models");
  search.onfocus!();
  search.value = "GPT";
  search.oninput!();
  expect(listed(nodes.cloudModelList)).toEqual([["openai", ["openai/gpt-5", "openai/gpt-10"]]]);
  expect(nodes.cloudModelCount?.textContent).toBe("2 of 6 models match");
  search.onkeydown!(key("ArrowDown"));
  expect(activeModel(nodes.cloudModelList)).toEqual(["openai/gpt-10"]);
  search.onkeydown!(key("Enter"));
  expect([nodes.cloudModel?.value, search.value, nodes.cloudModelList?.hidden]).toEqual(["openai/gpt-10", "openai/gpt-10", true]);
  await ui.saveCloudModel();
  expect(seen.find((item) => item.method === "PATCH")?.body).toEqual({ cloud: { provider_id: "openrouter", model_id: "openai/gpt-10", reasoning_effort: "model_default" } });

  // Escape and leaving the box both discard the typed text and keep the chosen model.
  const chosen = nodes.cloudModel?.value;
  search.onfocus!();
  search.value = "claude haiku";
  search.oninput!();
  expect(listed(nodes.cloudModelList)).toEqual([["anthropic", ["anthropic/claude-3.5-haiku"]]]);
  const escape = key("Escape");
  search.onkeydown!(escape);
  expect([escape.prevented, search.value, nodes.cloudModel?.value, nodes.cloudModelList?.hidden]).toEqual([true, chosen, chosen, true]);
  search.onfocus!();
  search.value = "no such model";
  search.oninput!();
  expect(listed(nodes.cloudModelList)).toEqual(["No matching models"]);
  expect(nodes.cloudModelCount?.textContent).toBe("0 of 6 models match");
  search.onblur!();
  expect([search.value, nodes.cloudModel?.value, nodes.cloudModelCount?.textContent]).toEqual([chosen, chosen, "6 models"]);
});

test("model picker restores the alias chosen before the UI was restarted", async () => {
  const settings = () => Response.json({ pending: false, saved: {}, effective: {}, aliases: ["local-model", "cloud-model", "auto"].map((alias) =>
    ({ alias, status: "ready", context: null })) });
  const stored: Record<string, string> = {};
  const first = await loadPanel(async () => settings(), { active: null }, stored);
  first.ui.rememberModel("cloud-model"); // what the picker's change handler does
  const restarted = await loadPanel(async () => settings(), { active: null }, stored);
  await restarted.ui.refreshModelChoices();
  expect(restarted.nodes.modelPick?.value).toBe("cloud-model");
});

test("each thread keeps its own model while the last choice stays the default for new threads", async () => {
  const stored: Record<string, string> = {};
  const { ui } = await loadPanel(async () => Response.json({}), { active: null }, stored);
  ui.rememberModel("cloud-model", "t1");
  ui.rememberModel("local-model", "t2");
  expect(stored).toEqual({ "superclaw.demo.model": "local-model", "superclaw.demo.model.t1": "cloud-model", "superclaw.demo.model.t2": "local-model" });
});

test("model panel offers to set a local when none is configured", async () => {
  const fetchMock = async (path: string) => {
    if (path.endsWith("/local")) return Response.json({ title: "upstream_not_found" }, { status: 404 });
    throw new Error("Unexpected request " + path);
  };
  const { ui, nodes } = await loadPanel(fetchMock);
  await ui.refreshLocal();
  expect(nodes.localStatus?.textContent).toBe("local not configured");
  expect(nodes.connectLocal?.disabled).toBe(true);
  expect(nodes.deleteLocal?.disabled).toBe(true);
  expect(nodes.localModel?.disabled).toBe(true);
});

// Starts runtime-ui.ts on a free port against the given fake Runtime and waits until it serves.
async function startUi(runtimePort: number, extraEnv: Record<string, string> = {}) {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port;
  probe.stop(true);
  const ui = Bun.spawn(["bun", "runtime-ui.ts"], { cwd: import.meta.dir,
    env: { ...process.env, SUPERCLAW_DEMO_UI_PORT: String(port), SUPERCLAW_DEMO_RUNTIME_PORT: String(runtimePort),
      SUPERCLAW_DEMO_TOKEN: "fixture-runtime-token", ...extraEnv }, stdout: "ignore", stderr: "ignore" });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 100 && !ready; attempt++) {
    try { ready = (await fetch(base + "/demo/config")).ok; } catch { /* Startup is in progress. */ }
    if (!ready) await Bun.sleep(50);
  }
  return { ui, base, ready };
}

test("legacy NAS settings do not affect startup and the old thumbnail route is gone", async () => {
  const runtime = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ startup: "starting" }) });
  const { ui, base, ready } = await startUi(runtime.port!, { NAS_BASE_URL: "not a url" });
  try {
    expect(ready).toBe(true);
    expect((await fetch(base + "/demo/nas/thumbnail/12345678-1234-4234-8234-123456789abc")).status).toBe(404);
  } finally { ui.kill("SIGTERM"); await ui.exited; runtime.stop(true); }
});

test("demo UI proxy streams a held-open turn's events, sending headers before any event", async () => {
  const encoder = new TextEncoder();
  let push: (text: string) => void = () => {}, end = () => {};
  let authorization: string | null = null;
  const runtime = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/v1/status") return Response.json({ startup: "starting", accepting_turns: false });
    if (path !== "/v1/workspaces/default/turns/turn-1/events") return new Response("Not found", { status: 404 });
    authorization = request.headers.get("authorization");
    // The Runtime's opening comment line, then nothing until the test pushes an event.
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(encoder.encode(": subscribed\n\n"));
      push = (text) => controller.enqueue(encoder.encode(text));
      end = () => controller.close();
    } }), { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
  } });
  const { ui, base, ready } = await startUi(runtime.port);
  try {
    expect(ready).toBe(true);
    const response = await Promise.race([fetch(base + "/v1/workspaces/default/turns/turn-1/events"),
      Bun.sleep(2000).then(() => null)]);
    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toBe("text/event-stream");
    expect(response?.headers.get("content-length")).toBeNull();
    expect(authorization).toBe("Bearer fixture-runtime-token");
    const reader = response!.body!.getReader(); // non-null: the race above resolved with a 200 response
    const decoder = new TextDecoder();
    const next = async () => {
      const read = await Promise.race([reader.read(), Bun.sleep(2000).then(() => null)]);
      return read && !read.done ? decoder.decode(read.value) : null;
    };
    expect(await next()).toBe(": subscribed\n\n");
    const finished = 'id: 1\nevent: turn.finished\ndata: {"turn":{"status":"failed"}}\n\n';
    push(finished);
    expect(await next()).toBe(finished); // forwarded while the upstream stream is still open
    end();
    expect(await reader.read()).toMatchObject({ done: true });
  } finally {
    ui.kill("SIGTERM");
    await ui.exited;
    runtime.stop(true);
  }
});

test("demo UI routes restricted model management through authenticated Runtime, never direct LRM or external apply", async () => {
  const seen: Array<{ path: string; method: string; authorization: string | null; cookie: string | null; body: unknown }> = [];
  let directLrmCalls = 0;
  const lrm = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    directLrmCalls++;
    return new Response("Direct LRM access is forbidden", { status: 500 });
  } });
  const runtime = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/v1/status") return Response.json({ startup: "ready", accepting_turns: true });
    const body = request.method === "PUT" || request.method === "PATCH" ? await request.json() : null;
    seen.push({ path, method: request.method, authorization: request.headers.get("authorization"),
      cookie: request.headers.get("cookie"), body });
    if (path === "/v1/lrm/cloud/catalog") return Response.json({ entries: [{ catalog_id: "minimax-cn-coding-plan",
      display_name: "MiniMax CN", base_url: "https://api.minimax.cn/v1", type: "openai_compatible", configured: false }] });
    if (path === "/v1/lrm/cloud/providers/minimax-cn-coding-plan" && request.method === "PUT") {
      return Response.json({ catalog_id: "minimax-cn-coding-plan", key_status: "configured" }, { status: 201 });
    }
    if (path === "/v1/lrm/cloud/providers/minimax-cn-coding-plan/models") {
      return Response.json({ models: [{ model_id: "MiniMax-M2.5", selectable: true }] });
    }
    if (path === "/v1/lrm/model-settings" && request.method === "PATCH") {
      return Response.json({ pending: true });
    }
    if (path === "/v1/lrm/model-settings" && request.method === "GET") return Response.json({ pending: false });
    if (path === "/v1/lrm/local" && request.method === "PUT") return Response.json({ managed_by: "user" }, { status: 201 });
    if (path === "/v1/lrm/local" && request.method === "DELETE") return new Response(null, { status: 204 });
    if (path === "/v1/lrm/local") return Response.json({ managed_by: "deployment" });
    if (path === "/v1/lrm/local/models" && seen.filter((item) => item.path === path).length === 2) {
      return Response.json({ type: "urn:superclaw:rate_limited" }, { status: 429, headers: { "retry-after": "1" } });
    }
    if (path === "/v1/lrm/local/models") return Response.json({ models: [{ model_id: "qwen", selectable: true }] });
    return new Response("Not found", { status: 404 });
  } });
  const { ui, base, ready } = await startUi(runtime.port, { SUPERCLAW_DEMO_LRM_PORT: String(lrm.port) });
  try {
    expect(ready).toBe(true);
    const page = await (await fetch(base + "/")).text();
    expect(page).toContain("modelDialog");
    const script = page.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(script).toBeDefined();
    new Function(script);
    expect(seen.shift()).toMatchObject({ path: "/v1/lrm/model-settings", method: "GET", authorization: "Bearer fixture-runtime-token" });

    const catalog = await fetch(base + "/demo/lrm/cloud/catalog");
    expect(catalog.status).toBe(200);
    expect(catalog.headers.get("cache-control")).toBe("no-store");
    expect((await catalog.json()).entries[0].catalog_id).toBe("minimax-cn-coding-plan");
    const config = await (await fetch(base + "/demo/config")).json();
    expect(config).toEqual({ token: "", attachments_max: DEFAULT_LIMIT_TABLE.limits.find((limit) => limit.id === "turns.attachments_max")?.value });
    const key = "sk-ui-test-secret";
    const add = await fetch(base + "/demo/lrm/cloud/providers/minimax-cn-coding-plan", { method: "PUT",
      headers: { "content-type": "application/json", authorization: "Bearer user", cookie: "session=secret" },
      body: JSON.stringify({ api_key: key }) });
    expect(add.status).toBe(201);
    expect(await add.text()).not.toContain(key);
    expect((await (await fetch(base + "/demo/lrm/cloud/providers/minimax-cn-coding-plan/models")).json()).models[0].model_id).toBe("MiniMax-M2.5");
    const update = { cloud: { provider_id: "minimax-cn-coding-plan", model_id: "MiniMax-M2.5" } };
    expect((await fetch(base + "/demo/lrm/model-settings", { method: "PATCH",
      headers: { "content-type": "application/json" }, body: JSON.stringify(update) })).status).toBe(200);
    expect((await fetch(base + "/demo/lrm/model-settings/apply", { method: "POST" })).status).toBe(404);
    expect((await fetch(base + "/demo/lrm/model-info")).status).toBe(404);
    expect((await fetch(base + "/demo/lrm/model-settings")).status).toBe(200);
    expect(seen.map((item) => item.path)).toEqual([
      "/v1/lrm/cloud/catalog", "/v1/lrm/cloud/providers/minimax-cn-coding-plan",
      "/v1/lrm/cloud/providers/minimax-cn-coding-plan/models", "/v1/lrm/model-settings",
      "/v1/lrm/model-settings",
    ]);
    expect(seen[1]?.body).toEqual({ api_key: key });
    expect(seen[3]?.body).toEqual(update);
    expect(seen.every((item) => item.authorization === "Bearer fixture-runtime-token" && item.cookie === null)).toBe(true);
    expect(directLrmCalls).toBe(0);

    expect((await (await fetch(base + "/demo/lrm/local")).json()).managed_by).toBe("deployment");
    const local = { base_url: "http://override.test/v1", api_key: "sk-local-secret" };
    const setLocal = await fetch(base + "/demo/lrm/local", { method: "PUT",
      headers: { "content-type": "application/json", authorization: "Bearer user", cookie: "session=secret" },
      body: JSON.stringify(local) });
    expect(setLocal.status).toBe(201);
    expect(await setLocal.text()).not.toContain(local.api_key);
    expect((await (await fetch(base + "/demo/lrm/local/models")).json()).models[0].model_id).toBe("qwen");
    expect((await fetch(base + "/demo/lrm/local", { method: "DELETE" })).status).toBe(204);
    expect(seen.slice(5).map((item) => `${item.method} ${item.path}`)).toEqual([
      "GET /v1/lrm/local", "PUT /v1/lrm/local", "GET /v1/lrm/local/models", "DELETE /v1/lrm/local",
    ]);
    expect(seen[6]?.body).toEqual(local);
    const limited = await fetch(base + "/demo/lrm/local/models");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("1");
    expect(await limited.json()).toEqual({ type: "urn:superclaw:rate_limited" });
    expect(seen.every((item) => item.authorization === "Bearer fixture-runtime-token" && item.cookie === null)).toBe(true);
    expect(directLrmCalls).toBe(0);

    for (const [path, init] of [
      ["/demo/lrm/local", { method: "POST" }],
      ["/demo/lrm/local/models", { method: "DELETE" }],
      ["/demo/lrm/credentials/local", { method: "PUT" }],
      ["/demo/lrm/credentials/minimax-cn-coding-plan", { method: "PUT" }],
      ["/demo/lrm/cloud/providers/minimax-cn-coding-plan", { method: "DELETE" }],
      ["/demo/lrm/cloud/catalog?url=https://example.com", {}],
      ["/demo/lrm/cloud/providers/bad%2Fid/models", {}],
    ] as const) expect((await fetch(base + path, init)).status).toBe(404);
    expect((await fetch(base + "/demo/lrm/cloud/catalog", { headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await fetch(base + "/demo/lrm/cloud/providers/minimax-cn-coding-plan", { method: "PUT",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ api_key: "x".repeat(9000) }) })).status).toBe(413);
    expect(seen).toHaveLength(10);
  } finally {
    ui.kill("SIGTERM");
    await ui.exited;
    lrm.stop(true);
    runtime.stop(true);
  }
});
