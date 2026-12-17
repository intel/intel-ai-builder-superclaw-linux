// SPDX-License-Identifier: Apache-2.0
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RuntimeAgentReloadSchema, RuntimeSkillDetailSchema, RuntimeTurnSchema } from "@superclaw/contracts";
import { OpenCodeAdapter } from "../adapter/opencode/adapter";
import { OPENCODE_EXTENSION_LAYOUT } from "../adapter/opencode/driver/layout";
import { AdapterError } from "../adapter/errors";
import { record } from "../adapter/opencode/protocol/values";
import { lastUser, scriptedModel, type ModelReply } from "../adapter/opencode/testing/model-server";
import { RestartingAdapter } from "../adapter/restarting-adapter";
import { startRuntimeEntry } from "./runtime-entry";
import { skillArchive, skillMarkdown } from "../runtime/testing/skill-archive";
import { setLogSink, type LogSink } from "../log";
import { scriptedMcp } from "../adapter/opencode/testing/mcp-server";

const sourceCheckout = existsSync(new URL("../../../tools/opensource/source-checkout", import.meta.url));
const binary = process.env.SUPERCLAW_OPENCODE_BIN;
const source = process.env.PACKAGED_PRO_SOURCE;
const dependencies = process.env.PACKAGED_PRO_DEPS;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function until(phase: string, check: () => boolean | Promise<boolean>, budget = 30000) {
  const end = performance.now() + budget;
  while (performance.now() < end) { if (await check()) return; await Bun.sleep(20); }
  throw new Error(`Native reload acceptance timed out: ${phase}`);
}

describe.skipIf(!binary || !source || !dependencies)("Runtime reload API with packaged pro and real pinned OpenCode", () => {
  let previousSink: LogSink | undefined;
  afterAll(() => { if (previousSink) setLogSink(previousSink); });
  beforeAll(async () => {
    // Keep lifecycle evidence: the global test preload otherwise discards all application logs.
    previousSink = setLogSink();
    if (!binary) throw new Error("Missing pinned executable");
    const probe = Bun.spawn([binary, "--version"], { stdout: "pipe", stderr: "ignore" });
    expect((await new Response(probe.stdout).text()).trim()).toBe(
      (await readFile(new URL("../../../agent-assets/PIN", import.meta.url), "utf8")).trim());
    expect(await probe.exited).toBe(0);
  });
  for (const scenario of ["when_idle", "immediate", "immediate_abort_failure", "when_idle_escalated"] as const) {
    // The mode first requested, and the mode the operation ends in: an escalated idle reload is upgraded to immediate.
    const requested = scenario.startsWith("when_idle") ? "when_idle" : "immediate";
    const mode = scenario === "when_idle" ? "when_idle" : "immediate";
    // The agent stops answering cancellation, so only replacing the process ends the busy turn.
    const cancelFails = scenario === "immediate_abort_failure" || scenario === "when_idle_escalated";
    test(`${scenario}: busy semantics, newly added plugin invocation, history and session survival`, async () => {
      if (!binary || !source || !dependencies) throw new Error("Missing native fixture inputs");
      const root = await mkdtemp(join(tmpdir(), "sc-runtime-reload-"));
      cleanup.push(() => rm(root, { recursive: true, force: true }));
      const home = join(root, "home"), workspace = join(root, "workspace");
      await Promise.all([home, workspace].map((path) => mkdir(path)));
      const busy = deferred<ModelReply>();
      const model = scriptedModel(async ({ body }) => {
        const input = lastUser(body);
        if (input === "hold-busy") return busy.promise;
        if (input === "probe-extensions") {
          const messages = JSON.stringify(body.messages);
          if (!messages.includes("PLUGIN_RELOAD_MARKER")) return { tool: "reload_probe", arguments: {} };
          return { text: "EXTENSIONS_VERIFIED" };
        }
        if (input === "probe-skill") {
          if (!JSON.stringify(body.messages).includes("# EXTENSION PROBE")) return { tool: "skill", arguments: { name: "api-probe" } };
          return { text: "SKILL_VERIFIED" };
        }
        if (input === "install-project-dependency") {
          if (JSON.stringify(body.messages).includes("PROJECT_NPM_INSTALLED")) return { text: "NPM_VERIFIED" };
          return { tool: "bash", arguments: {
            command: "cd .opencode && npm install --offline --ignore-scripts --no-audit --no-fund --save-dev ./offline-dependency && printf PROJECT_NPM_INSTALLED",
            description: "Install the local test dependency",
            workdir: workspace,
            timeout: 10000,
          } };
        }
        return { text: input === "stale-check" ? "still-running-old-generation" : "BASELINE_OK" };
      });
      cleanup.push(async () => { busy.resolve({ text: "BUSY_FINISHED" }); await model.stop(); });
      const failures: number[] = [];
      let generations = 0, cancellationFailures = 0;
      const start = () => startRuntimeEntry({
        authMode: "token", containerToken: "reload-test-token", userid: "reload-test",
        dataKey: "reload-model-key", routerUrl: model.baseURL, home, workspace,
        timezone: "UTC", host: "127.0.0.1", port: 0,
      }, () => new RestartingAdapter(() => {
        generations++;
        const adapter = new OpenCodeAdapter({
          command: [binary], profile: { source, dependencies },
          modelConfig: { revision: "reload-native", source: "trusted",
            models: [{ id: "auto", context: 65536, input: 56320, output: 8192 }] },
          router: { providerID: "llmrouter", baseURL: model.baseURL, dataKey: "reload-model-key", identityHeaders: () => ({}) },
          nativeConfig: { agent: { title: { disable: true }, summary: { disable: true },
            "superclaw-default": { permission: { reload_probe: "allow", ...(scenario === "when_idle" ? { bash: "allow" } : {}) } } } },
        });
        if (cancelFails) {
          adapter.cancel = async () => { cancellationFailures++; throw new AdapterError("transport_failed"); };
        }
        return adapter;
      }, undefined, OPENCODE_EXTENSION_LAYOUT), { onServiceExit: (code) => { failures.push(code); } });
      const runtime = await start();
      cleanup.push(async () => {
        // A failed assertion must not leave the scripted request holding shutdown open.
        busy.resolve({ text: "BUSY_FINISHED" });
        await runtime.stop();
      });
      const send = async (path: string, method = "GET", data?: unknown, key: string = crypto.randomUUID()) => {
        const response = await fetch(`http://127.0.0.1:${runtime.port}${path}`, {
          method, headers: { authorization: "Bearer reload-test-token", "content-type": data instanceof Uint8Array ? "application/x-tar" : "application/json", "idempotency-key": key },
          ...(data === undefined ? {} : { body: data instanceof Uint8Array ? data : JSON.stringify(data) }),
        });
        return response;
      };
      const submit = async (text: string, thread?: string, key?: string) => {
        const response = await send("/v1/workspaces/default/turns", "POST",
          { input: [{ type: "text", text }], model: "auto", ...(thread ? { thread_id: thread } : {}) }, key);
        expect(response.status).toBe(202);
        return RuntimeTurnSchema.parse(await response.json());
      };
      const turn = async (id: string) => {
        const response = await send(`/v1/workspaces/default/turns/${id}`);
        expect(response.status).toBe(200);
        return RuntimeTurnSchema.parse(await response.json());
      };
      const finished = async (id: string) => {
        await until(`turn ${id} terminal state`, async () => !["accepted", "running"].includes((await turn(id)).status));
        return turn(id);
      };
      const baseline = await submit("baseline");
      expect((await finished(baseline.id)).status).toBe("completed");
      if (scenario === "when_idle") {
        // The packaged pro skills and the pin's own built-in skill are protected from what the native agent reports.
        for (const name of ["docx", "pdf", "pptx", "spreadsheet", "customize-opencode"]) {
          const protectedWrite = await send(`/v1/workspaces/default/extensions/skills/${name}`, "PUT", skillArchive({ "SKILL.md": skillMarkdown(name) }));
          expect({ name, status: protectedWrite.status }).toEqual({ name, status: 403 });
          expect(await protectedWrite.json()).toMatchObject({ type: "urn:superclaw:extension_protected" });
        }
        const path = "/v1/workspaces/default/extensions/skills/limits-probe";
        const markdown = skillMarkdown("limits-probe");
        const save = async (files: Record<string, string | Uint8Array>) => {
          const response = await send(path, "PUT", skillArchive(files));
          expect(response.status).toBe(200);
          expect(await response.json()).toEqual({ reload_required: true });
          const detail = await send(path);
          expect(detail.status).toBe(200);
          return RuntimeSkillDetailSchema.parse(await detail.json());
        };
        const counted: Record<string, string | Uint8Array> = { "SKILL.md": markdown };
        for (let i = 0; i < 199; i++) counted[`file-${i}`] = "";
        const countDetail = await save(counted);
        expect(countDetail.files).toHaveLength(200);
        expect(countDetail.files.map((file) => file.path).sort()).toEqual(Object.keys(counted).sort());
        const maximum: Record<string, string | Uint8Array> = { "SKILL.md": markdown };
        for (let i = 0; i < 4; i++) maximum[`large-${i}`] = Buffer.alloc(10_000_000, i + 1);
        maximum.last = Buffer.alloc(10_000_000 - Buffer.byteLength(markdown), 5);
        const sizeDetail = await save(maximum);
        expect(sizeDetail.files.map((file) => file.path).sort()).toEqual(Object.keys(maximum).sort());
        expect(sizeDetail.files.reduce((sum, file) => sum + file.size, 0)).toBe(50_000_000);
        expect(Math.max(...sizeDetail.files.map((file) => file.size))).toBe(10_000_000);
        for (const [name, content] of Object.entries(maximum)) {
          const actual = await readFile(join(workspace, ".opencode", "skills", "limits-probe", name));
          expect(createHash("sha256").update(actual).digest("hex")).toBe(createHash("sha256").update(content).digest("hex"));
        }
        const removed = await send(path, "DELETE");
        expect(removed.status).toBe(200);
        expect(await removed.json()).toEqual({ reload_required: true });
      }
      const extensionRoot = join(workspace, ".opencode");
      await mkdir(join(extensionRoot, "plugins"), { recursive: true });
      await writeFile(join(extensionRoot, "plugins", "reload-probe.ts"), [
        "// SPDX-License-Identifier: Apache-2.0",
        "export default async () => ({",
        '  "experimental.chat.system.transform": async (_input, output) => { output.system.push("RELOAD_PLUGIN_HOOK"); },',
        '  tool: { reload_probe: { description: "Reload acceptance probe", args: {}, execute: async () => "PLUGIN_RELOAD_MARKER" } },',
        "});",
      ].join("\n"));
      const saved = await send("/v1/workspaces/default/extensions/skills/api-probe", "PUT", skillArchive({
        "SKILL.md": skillMarkdown("api-probe", "# EXTENSION PROBE"),
      }));
      expect(saved.status).toBe(200);
      expect(await saved.json()).toEqual({ reload_required: true });
      const stale = await submit("stale-check", baseline.thread_id);
      expect((await finished(stale.id)).status).toBe("completed");
      const staleRequest = model.requests.find((request) => lastUser(request.body) === "stale-check");
      expect(staleRequest).toBeDefined();
      expect(JSON.stringify(staleRequest?.body.tools)).not.toContain("reload_probe");
      expect(JSON.stringify(staleRequest?.body.messages)).not.toContain("RELOAD_PLUGIN_HOOK");
      const running = await submit("hold-busy", baseline.thread_id, "busy-replay");
      await until("scripted upstream received hold-busy", () => model.requests.some((request) => lastUser(request.body) === "hold-busy"));
      const reloadStarted = performance.now();
      const reloading = await send("/v1/agent/reload", "POST", requested === "when_idle" ? {} : { mode: requested });
      expect(reloading.status).toBe(202);
      const operation = RuntimeAgentReloadSchema.parse(await reloading.json());
      expect(operation.mode).toBe(requested);
      expect((await send("/v1/workspaces/default/turns", "POST", { input: [{ type: "text", text: "blocked" }], model: "auto" })).status).toBe(503);
      expect((await submit("hold-busy", baseline.thread_id, "busy-replay")).id).toBe(running.id);
      if (requested === "when_idle") {
        await Bun.sleep(150);
        expect((await turn(running.id)).status).toBe("running");
        expect(generations).toBe(1);
        expect(RuntimeAgentReloadSchema.parse(await (await send("/v1/agent/reload")).json()).state).toBe("waiting");
        if (scenario === "when_idle") busy.resolve({ text: "BUSY_FINISHED" });
        else {
          // The busy turn would never finish: upgrading the same operation is the way out.
          const upgraded = await send("/v1/agent/reload", "POST", { mode: "immediate" });
          expect(upgraded.status).toBe(202);
          expect(RuntimeAgentReloadSchema.parse(await upgraded.json())).toMatchObject({ id: operation.id, mode: "immediate" });
        }
      }
      await until(`${scenario} reload succeeded`, async () => {
        const status = RuntimeAgentReloadSchema.parse(await (await send("/v1/agent/reload")).json());
        if (status.state === "failed") throw new Error(JSON.stringify(status));
        return status.state === "succeeded";
      });
      expect((await finished(running.id)).status).toBe(mode === "immediate" ? "cancelled" : "completed");
      const events = await send(`/v1/workspaces/default/turns/${running.id}/events`);
      expect(await events.text()).toContain(`"status":"${mode === "immediate" ? "cancelled" : "completed"}"`);
      expect(generations).toBe(2);
      if (cancelFails) {
        expect(cancellationFailures).toBeGreaterThan(0);
        expect(performance.now() - reloadStarted).toBeGreaterThanOrEqual(5000);
        expect(performance.now() - reloadStarted).toBeLessThan(30000);
      }
      const probe = await submit("probe-extensions", baseline.thread_id);
      expect((await finished(probe.id)).status).toBe("completed");
      const probeEvents = await (await send(`/v1/workspaces/default/turns/${probe.id}/events`)).text();
      expect(probeEvents).toContain('"tool":"reload_probe"');
      expect(probeEvents).toContain("PLUGIN_RELOAD_MARKER");
      expect(model.requests.filter((request) => lastUser(request.body) === "probe-extensions")).toHaveLength(2);
      expect(JSON.stringify(model.requests.at(-1)?.body.messages)).toContain("RELOAD_PLUGIN_HOOK");
      const skillProbe = await submit("probe-skill", baseline.thread_id);
      expect((await finished(skillProbe.id)).status).toBe("completed");
      const skillEvents = await (await send(`/v1/workspaces/default/turns/${skillProbe.id}/events`)).text();
      expect(skillEvents).toContain('"tool":"skill"');
      expect(skillEvents).toContain("# EXTENSION PROBE");
      const history = await send(`/v1/workspaces/default/threads/${baseline.thread_id}/history`);
      expect(history.status).toBe(200);
      const contents = await history.text();
      expect(contents).toContain("BASELINE_OK");
      expect(contents).toContain("PLUGIN_RELOAD_MARKER");
      expect(contents).toContain("# EXTENSION PROBE");
      const skills = record(await (await send("/v1/workspaces/default/extensions/skills")).json());
      expect(skills.items).toContainEqual({ name: "api-probe", description: expect.any(String), state: "loaded", validation_error: null });
      expect(failures).toEqual([]);
      expect(record(await (await send("/v1/status")).json()).accepting_turns).toBe(true);
      if (scenario === "when_idle" && sourceCheckout) {
        const script = [
          "from pathlib import Path",
          "from e2e_support import RouteCoverage, RuntimeClient, Scenario",
          "from runtime_api_checks import test_extensions",
          "document = Path('../../shared/contracts/generated/openapi/runtime.openapi.json')",
          "coverage = RouteCoverage.load(document)",
          `client = RuntimeClient('http://127.0.0.1:${runtime.port}', 'reload-test-token', 60, coverage)`,
          "test_extensions(Scenario(client, 'native-api', '', ''))",
          "expected = {operation for operation in coverage.operations if operation.startswith('extensions.')}",
          "assert len(expected) == 7 and expected <= coverage.reached, expected - coverage.reached",
          "print('native-api: all seven extension routes verified')",
        ].join("\n");
        const python = Bun.spawn([process.env.SUPERCLAW_E2E_PYTHON ?? "python3", "-B", "-c", script], {
          cwd: fileURLToPath(new URL("../../../tests/e2e", import.meta.url)),
          stdout: "pipe", stderr: "pipe",
        });
        const [output, errors, status] = await Promise.all([new Response(python.stdout).text(), new Response(python.stderr).text(), python.exited]);
        if (status !== 0) throw new Error(`Extension API verification failed: ${output}\n${errors}`);
        expect(output).toContain("native-api: all seven extension routes verified");
      }

      if (scenario === "when_idle") {
        const project = join(workspace, ".opencode");
        const manifest = join(project, "package.json"), lock = join(project, "package-lock.json");
        const modules = join(project, "node_modules");
        expect((await lstat(modules)).isSymbolicLink()).toBe(true);
        // Keep the native SDK installed from the image so npm can reify offline without a registry.
        await writeFile(manifest, JSON.stringify({
          name: "bootstrap-probe", version: "1.0.0",
          dependencies: { "@opencode-ai/plugin": `file:${join(dependencies, "node_modules", "@opencode-ai", "plugin")}` },
        }));
        await writeFile(lock, '{"name":"bootstrap-probe","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"bootstrap-probe","version":"1.0.0"}}}');
        await mkdir(join(project, "offline-dependency"));
        await writeFile(join(project, "offline-dependency", "package.json"), '{"name":"bootstrap-local-probe","version":"1.0.0"}');
        const install = await submit("install-project-dependency");
        expect((await finished(install.id)).status).toBe("completed");
        expect(await (await send(`/v1/workspaces/default/turns/${install.id}/events`)).text()).toContain("PROJECT_NPM_INSTALLED");
        expect((await lstat(modules)).isDirectory()).toBe(true);
        const installed = join(modules, "bootstrap-local-probe", "package.json");
        const dependencyFiles = [manifest, lock, installed];
        const saved = await Promise.all(dependencyFiles.map((path) => readFile(path, "utf8")));
        expect(JSON.parse(saved[0]!).devDependencies).toHaveProperty("bootstrap-local-probe");

        const reloadResponse = await send("/v1/agent/reload", "POST", {});
        expect(reloadResponse.status).toBe(202);
        const latest = RuntimeAgentReloadSchema.parse(await reloadResponse.json());
        await until("reload after npm install", async () => {
          if (failures.length) throw new Error(`Runtime exited after npm install: ${failures.join(",")}`);
          const current = RuntimeAgentReloadSchema.parse(await (await send("/v1/agent/reload")).json());
          return current.id === latest.id && current.state === "succeeded";
        });
        expect(await Promise.all(dependencyFiles.map((path) => readFile(path, "utf8")))).toEqual(saved);
        await runtime.stop();
        const restarted = await start();
        cleanup.push(() => restarted.stop());
        const statusResponse = await fetch(`http://127.0.0.1:${restarted.port}/v1/status`, {
          headers: { authorization: "Bearer reload-test-token" },
        });
        expect(statusResponse.status).toBe(200);
        expect(record(await statusResponse.json()).accepting_turns).toBe(true);
        expect(await Promise.all(dependencyFiles.map((path) => readFile(path, "utf8")))).toEqual(saved);
        expect(failures).toEqual([]);
      }
    }, 120000);
  }

  test("remote_mcp: explicit reload activates remote MCP creation, replacement, disable and deletion without restarting Runtime", async () => {
    if (!binary || !source || !dependencies) throw new Error("Missing native fixture inputs");
    const root = await mkdtemp(join(tmpdir(), "sc-mcp-reload-"));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const home = join(root, "home"), workspace = join(root, "workspace");
    await Promise.all([home, workspace].map((path) => mkdir(path)));
    const mcp = scriptedMcp();
    cleanup.push(async () => { await mcp.stop(); });
    const model = scriptedModel(({ body }) => {
      const tools = Array.isArray(body.tools) ? body.tools.map(record) : [];
      const name = tools.map((tool) => record(tool.function).name)
        .find((name) => typeof name === "string" && name.includes("reloadprobe") && name.endsWith("echo"));
      if (typeof name !== "string") return { text: "MCP_ABSENT" };
      if (!JSON.stringify(body.messages).includes("REMOTE_MCP_V")) return { tool: name, arguments: {} };
      return { text: "MCP_CALLED" };
    });
    cleanup.push(async () => { await model.stop(); });
    const failures: number[] = [];
    const runtime = await startRuntimeEntry({
      authMode: "token", containerToken: "mcp-acceptance-token", userid: "mcp-acceptance",
      dataKey: "scripted-key", routerUrl: model.baseURL, home, workspace,
      timezone: "UTC", host: "127.0.0.1", port: 0,
    }, () => new RestartingAdapter(() => new OpenCodeAdapter({
      command: [binary], profile: { source, dependencies },
      modelConfig: { revision: "mcp-native", source: "trusted",
        models: [{ id: "auto", context: 65536, input: 56320, output: 8192 }] },
      router: { providerID: "llmrouter", baseURL: model.baseURL, dataKey: "scripted-key", identityHeaders: () => ({}) },
      nativeConfig: { agent: { title: { disable: true }, summary: { disable: true } } },
    }), undefined, OPENCODE_EXTENSION_LAYOUT), { onServiceExit: (code) => { failures.push(code); } });
    cleanup.push(() => runtime.stop());
    const send = (path: string, method = "GET", data?: unknown) =>
      fetch(`http://127.0.0.1:${runtime.port}${path}`, {
        method, headers: { authorization: "Bearer mcp-acceptance-token",
          "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      });
    const configPath = "/v1/workspaces/default/extensions/mcp/reloadprobe";
    const boot = record(await (await send("/v1/info")).json()).boot_id;
    const reload = async () => {
      const response = await send("/v1/agent/reload", "POST", { mode: "when_idle" });
      expect(response.status).toBe(202);
      await until("remote MCP explicit reload", async () => {
        const operation = RuntimeAgentReloadSchema.parse(await (await send("/v1/agent/reload")).json());
        expect(operation?.state).not.toBe("failed");
        return operation?.state === "succeeded";
      });
      expect(record(await (await send("/v1/info")).json()).boot_id).toBe(boot);
    };
    const probe = async (marker: string) => {
      const accepted = await send("/v1/workspaces/default/turns", "POST",
        { input: [{ type: "text", text: "Call the reloadprobe echo tool" }], model: "auto" });
      expect(accepted.status).toBe(202);
      const turn = RuntimeTurnSchema.parse(await accepted.json());
      await until("remote MCP native invocation", async () => {
        const value = RuntimeTurnSchema.parse(await (await send(`/v1/workspaces/default/turns/${turn.id}`)).json());
        if (value.status === "failed") throw new Error("Native MCP acceptance turn failed");
        return value.status === "completed";
      });
      expect(await (await send(`/v1/workspaces/default/turns/${turn.id}/events`)).text()).toContain(marker);
    };
    const save = async (suffix = "", enabled = true) => {
      const response = await send(configPath, "PUT", { type: "remote", url: mcp.url + suffix, enabled, oauth: false });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ reload_required: true });
    };
    await save();
    await probe("MCP_ABSENT");
    await reload();
    await probe("REMOTE_MCP_V1");
    await save("/v2");
    await reload();
    await probe("REMOTE_MCP_V2");
    await save("/v2", false);
    await reload();
    await probe("MCP_ABSENT");
    await save("/v2");
    await reload();
    await probe("REMOTE_MCP_V2");
    expect((await send(configPath, "DELETE")).status).toBe(200);
    await reload();
    await probe("MCP_ABSENT");
    expect(mcp.calls).toEqual(["REMOTE_MCP_V1", "REMOTE_MCP_V2", "REMOTE_MCP_V2"]);
    expect(failures).toEqual([]);
  }, 120000);

  test.skipIf(!process.env.SUPERCLAW_READONLY_EXTENSIONS_WORKSPACE)("read-only extension mount keeps reads and rejects every public write", async () => {
    if (!binary || !source || !dependencies) throw new Error("Missing native fixture inputs");
    const workspace = process.env.SUPERCLAW_READONLY_EXTENSIONS_WORKSPACE;
    if (!workspace) throw new Error("Missing read-only extension workspace");
    const mounts = (await readFile("/proc/self/mountinfo", "utf8")).split("\n").map((line) => line.split(" "));
    expect(mounts.some((fields) => fields[4] === `${workspace}/.opencode` && fields[5]!.split(",").includes("ro"))).toBe(true);
    const home = await mkdtemp(join(tmpdir(), "sc-extensions-readonly-"));
    cleanup.push(() => rm(home, { recursive: true, force: true }));
    const before = await Promise.all(["opencode.json", "skills/readonly-probe/SKILL.md"].map((path) => readFile(join(workspace, ".opencode", path), "utf8")));
    const runtime = await startRuntimeEntry({
      authMode: "token", containerToken: "readonly-test-token", userid: "readonly-test",
      dataKey: "unused", routerUrl: "http://127.0.0.1:9", home, workspace,
      timezone: "UTC", host: "127.0.0.1", port: 0,
    }, () => new RestartingAdapter(() => new OpenCodeAdapter({ command: [binary], profile: { source, dependencies } }), undefined, OPENCODE_EXTENSION_LAYOUT),
    { onServiceExit: () => { throw new Error("Read-only native instance exited"); } });
    cleanup.push(() => runtime.stop());
    const send = (path: string, method = "GET", data?: string | Uint8Array) =>
      fetch(`http://127.0.0.1:${runtime.port}/v1/workspaces/default${path}`, {
        method, headers: { authorization: "Bearer readonly-test-token", "content-type": data instanceof Uint8Array ? "application/x-tar" : "application/json" },
        ...(data === undefined ? {} : { body: data }),
      });
    for (const path of ["/extensions/skills", "/extensions/skills/readonly-probe", "/extensions/mcp"]) {
      expect((await send(path)).status).toBe(200);
    }
    const skillView = await send("/extensions/skills");
    const skillBody = await skillView.text();
    expect(JSON.parse(skillBody)).toMatchObject({
      items: [{ name: "readonly-probe" }],
      diagnostics: [{ name: "Legacy_Notes", reason: "unsupported_name" }],
    });
    expect(skillBody).not.toContain("fixture-skill-private");
    const remoteView = await send("/extensions/mcp?type=remote");
    expect(remoteView.status).toBe(200);
    const remoteBody = await remoteView.text();
    expect(JSON.parse(remoteBody)).toMatchObject({
      type: "remote", items: [{ name: "probe", type: "remote" }],
      diagnostics: [{ name: "oauth-remote", reason: "unsupported_configuration" }],
    });
    expect(remoteBody).not.toContain("host-local");
    expect(remoteBody).not.toContain("fixture-local-only");
    expect(remoteBody).not.toContain("fixture-oauth-private");
    for (const type of ["all", "local"]) expect((await send(`/extensions/mcp?type=${type}`)).status).toBe(400);
    for (const [path, method, data] of [
      ["/extensions/skills/readonly-probe", "PUT", skillArchive({ "SKILL.md": before[1]! })],
      ["/extensions/skills/readonly-probe", "DELETE"],
      ["/extensions/mcp/probe", "PUT", JSON.stringify({ type: "remote", url: "https://example.test/mcp", oauth: false })],
      ["/extensions/mcp/probe", "DELETE"],
    ] as const) {
      const response = await send(path, method, data);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ type: "urn:superclaw:read_only" });
    }
    expect(await Promise.all(["opencode.json", "skills/readonly-probe/SKILL.md"].map((path) => readFile(join(workspace, ".opencode", path), "utf8")))).toEqual(before);
    expect((await send("/files?path=.opencode")).status).toBe(403);
    expect(await (await send("/files/archive?path=")).text()).not.toContain(".opencode");
  }, 120000);
});
