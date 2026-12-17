// SPDX-License-Identifier: Apache-2.0
import { beforeAll, describe, expect, test } from "bun:test";
import { cp, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RuntimeTurnFinishedEventSchema, RuntimeTurnSchema } from "@superclaw/contracts";
import { RuntimeExecution } from "../../runtime/execution";
import { LrmManagement } from "../../runtime/lrm";
import { LrmFacade } from "../../runtime/lrm-facade";
import { runtimeHttp } from "../../runtime/http";
import { RuntimeStore } from "../../runtime/store";
import { fakeAdapter } from "../../runtime/testing/fake-adapter";
import { OpenCodeAdapter } from "./adapter";
import { record } from "./protocol/values";
import { faultProxy } from "./testing/connect-proxy";
import { scriptedModel } from "./testing/model-server";

const binary = process.env.SUPERCLAW_OPENCODE_BIN;
// JSON argv allows a task-isolated container to supply the existing LRM Python dependencies.
const python = process.env.SUPERCLAW_TEST_LRM_COMMAND;
async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  const end = performance.now() + 10000;
  while (performance.now() < end) { if (await check()) return; await Bun.sleep(10); }
  throw new Error("LRM timeout fixture did not become ready");
}

async function announcement(stream: ReadableStream<Uint8Array>, timeoutMs = 10000) {
  const reader = stream.getReader(), decoder = new TextDecoder();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        let line = "";
        while (true) {
          const next = await reader.read();
          if (next.done) throw new Error("LRM fixture exited before publishing its loopback port");
          line += decoder.decode(next.value, { stream: true });
          if (line.length > 4096) throw new Error("LRM fixture announcement exceeds its size limit");
          if (!line.includes("\n")) continue;
          const value = record(JSON.parse(line.slice(0, line.indexOf("\n"))));
          if (typeof value.port !== "number" || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) {
            throw new Error("LRM fixture did not publish a valid loopback port");
          }
          return { port: value.port, default_timeouts: value.default_timeouts };
        }
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("LRM fixture announcement timed out")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    await reader.cancel();
    reader.releaseLock();
  }
}

async function stopFixture(child: Bun.Subprocess<"ignore", "pipe", "inherit">): Promise<void> {
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  try { await child.exited; } finally { clearTimeout(timer); }
}

describe("LRM fixture startup", () => {
  test("reads a complete announcement across fragmented stdout chunks", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(encoder.encode('{"po'));
      controller.enqueue(encoder.encode('rt":1234}\n'));
      controller.close();
    } });
    expect(await announcement(stream)).toMatchObject({ port: 1234 });
  });
  test("reports an exited fixture and rejects invalid ports", async () => {
    await expect(announcement(new ReadableStream({ start(controller) { controller.close(); } })))
      .rejects.toThrow("exited before publishing");
    for (const port of ["1234", 0, 65536, 1.5]) {
      const stream = new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ port })}\n`));
      } });
      await expect(announcement(stream)).rejects.toThrow("valid loopback port");
    }
  });
  test("bounds a silent fixture and cancels its pending read", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    await expect(announcement(stream, 20)).rejects.toThrow("announcement timed out");
    expect(cancelled).toBe(true);
  });
});

describe.skipIf(!binary)("real LRM timeout through pinned native, Adapter and Runtime", () => {
  beforeAll(async () => {
    if (!binary) throw new Error("missing pinned executable");
    const probe = Bun.spawn([binary, "--version"], { stdout: "pipe", stderr: "inherit" });
    expect((await new Response(probe.stdout).text()).trim())
      .toBe((await readFile(new URL("../../../../agent-assets/PIN", import.meta.url), "utf8")).trim());
    expect(await probe.exited).toBe(0);
  });

  test("a confirmed LRM first-token timeout fails once, publishes the same HTTP/SSE error, and recovers", async () => {
    if (!binary || !python) throw new Error("missing real integration dependencies");
    const argv: unknown = JSON.parse(python);
    if (!Array.isArray(argv) || !argv.length || !argv.every((item) => typeof item === "string")) {
      throw new Error("SUPERCLAW_TEST_LRM_COMMAND must be a non-empty JSON string array");
    }
    const root = await mkdtemp(join(tmpdir(), "sc-lrm-timeout-"));
    const context = { userid: "fixture", home: join(root, "home"), workspace: join(root, "workspace") };
    let healthy: ReturnType<typeof scriptedModel> | undefined, upstream: ReturnType<typeof Bun.serve> | undefined;
    let child: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined;
    let adapter: OpenCodeAdapter | undefined, store: RuntimeStore | undefined, server: ReturnType<typeof Bun.serve> | undefined;
    let mode: "hang" | "reject" | "reject-image" | "healthy" | "tool-heartbeat" | "tool-empty" | "tool-partial" | "tool-slow" = "hang";
    let rejectionStatus = 400, requests = 0, closed = 0;
    let imageRequests = 0;
    try {
      const healthyModel = scriptedModel(() => ({ text: "healthy follow-up" }));
      healthy = healthyModel;
      const modelServer = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(request) {
        const body = record(await request.json());
        if (new URL(request.url).pathname.endsWith("/embeddings")) {
          return Response.json({ object: "list", data: [{ index: 0, embedding: Array(896).fill(0.1) }] });
        }
        if (body.max_tokens === 1) return Response.json({ choices: [] });
        // Reasoning effort probes at save: refused, so the model has only `model_default` and real requests stay unchanged.
        if (!Array.isArray(body.tools) && Array.isArray(body.messages) && body.messages.length === 1 &&
            record(body.messages[0]).content === ".") {
          return Response.json({ error: { message: "unsupported" } }, { status: 400 });
        }
        requests++;
        if (mode === "reject-image") {
          if (Array.isArray(body.messages) && body.messages.some((message) => {
            const content = record(message).content;
            return Array.isArray(content) && content.some((part) => record(part).type === "image_url");
          })) imageRequests++;
          return Response.json({ error: { message: "image input is not supported" } }, { status: rejectionStatus });
        }
        if (mode === "reject") return Response.json({ error: { code: "fixture_rejection", message: "fixture diagnostic" } },
          { status: rejectionStatus });
        if (mode === "hang") {
          await new Promise<void>((resolve) => {
            if (request.signal.aborted) resolve();
            else request.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          closed++;
          return new Response(null, { status: 499 });
        }
        if (mode.startsWith("tool-")) {
          const current = mode;
          if (current === "tool-slow") mode = "healthy";
          const frame = (delta: unknown, finish_reason: string | null = null) =>
            `data: ${JSON.stringify({ id: "stream-fixture", object: "chat.completion.chunk", created: 1,
              model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
          const header = frame({ role: "assistant", tool_calls: [{ index: 0, id: "pending-tool", type: "function",
            function: { name: "write", arguments: "" } }] });
          const argumentsText = JSON.stringify({ filePath: join(context.workspace, "stream-progress.txt"), content: "slow arguments completed" });
          const fragments = Array.from({ length: Math.ceil(argumentsText.length / 20) }, (_, index) =>
            frame({ tool_calls: [{ index: 0, function: { arguments: argumentsText.slice(index * 20, (index + 1) * 20) } }] }));
          fragments.push(frame({}, "tool_calls") + "data: [DONE]\n\n");
          let interval: ReturnType<typeof setInterval> | undefined;
          const encoder = new TextEncoder();
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(header));
              if (current === "tool-partial") controller.enqueue(encoder.encode('data: {"choices":[{"delta":'));
              // Keep the growing stream longer than the fixture's one-second deadline,
              // while each fragment arrives comfortably within its idle window.
              interval = setInterval(() => {
                if (current === "tool-slow") {
                  const fragment = fragments.shift();
                  if (fragment !== undefined) controller.enqueue(encoder.encode(fragment));
                  if (!fragments.length) { clearInterval(interval); controller.close(); }
                } else {
                  controller.enqueue(encoder.encode(current === "tool-heartbeat" ? ": keepalive\n\n"
                    : current === "tool-empty" ? frame({}) : " "));
                }
              }, current === "tool-slow" ? 150 : 30);
            },
            cancel() { clearInterval(interval); closed++; },
          }), { headers: { "content-type": "text/event-stream" } });
        }
        return fetch(`${healthyModel.baseURL}/chat/completions`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
        });
      } });
      upstream = modelServer;
      child = Bun.spawn([...argv, fileURLToPath(new URL("./testing/lrm-timeout-server.py", import.meta.url)),
        join(root, "lrm"), `http://127.0.0.1:${modelServer.port}/v1`], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
      const address = await announcement(child.stdout);
      expect(address.default_timeouts).toEqual({ connect: 10, first_token: 300, stream_idle: 120 });
      const url = `http://127.0.0.1:${address.port}`;
      await until(async () => {
        try { return (await fetch(`${url}/llm-router/v1/model-settings`)).ok; }
        catch (error) { if (error instanceof TypeError) return false; throw error; }
      });
      const saved = await fetch(`${url}/llm-router/v1/model-settings`, {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ local: { model_id: "fixture" } }),
      });
      expect(saved.status).toBe(200);
      expect((await fetch(`${url}/llm-router/v1/model-settings/apply`, { method: "POST" })).status).toBe(200);
      await mkdir(context.workspace);
      const imagePlugin = join(root, "attachment-images.ts");
      await cp(new URL("../../../../agent-assets/agent-config/pro/plugins/30_superclaw_attachment_images.ts", import.meta.url), imagePlugin);
      await symlink(process.env.PACKAGED_PRO_DEPS ? join(process.env.PACKAGED_PRO_DEPS, "node_modules")
        : fileURLToPath(new URL("../../../../node_modules", import.meta.url)), join(root, "node_modules"), "dir");
      const runningAdapter = new OpenCodeAdapter({ command: [binary], startupMs: 30000, shutdownMs: 5000,
        environment: { OPENCODE_LRM_TIMEOUT_FAIL_FAST: "1" },
      nativeConfig: { plugin: [pathToFileURL(imagePlugin).href], agent: { title: { disable: true }, summary: { disable: true } },
          permission: { write: "allow", edit: "allow" } },
        router: { providerID: "llmrouter", baseURL: `${url}/v1`, dataKey: "fixture", identityHeaders: () => ({}) },
        modelConfig: { revision: "fixture", source: "trusted", models: [{ id: "local-model", context: 65536, output: 8192, vision: true }] } });
      adapter = runningAdapter;
      expect((await runningAdapter.start(context)).ready).toBe(true);
      store = new RuntimeStore(context.home);
      const execution = new RuntimeExecution(store, runningAdapter, "fixture");
      const httpServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: runtimeHttp({ store, execution,
        token: "fixture", userid: context.userid, bootId: "fixture", adapterInitialized: () => true,
        agentReadiness: () => runningAdapter.readiness() }) });
      server = httpServer;
      const started = performance.now();
      const turn = execution.submit("synthetic timeout", undefined, "local-model", "timeout");
      await execution.waitForIdle();
      const elapsedMs = performance.now() - started;
      console.info("LRM timeout evidence", JSON.stringify({ requests, closed, elapsedMs, status: store.getTurn(turn.id)?.status,
        code: store.getTurn(turn.id)?.errorCode }));
      expect(requests).toBe(1);
      expect(elapsedMs).toBeLessThan(5000);
      await until(() => closed === requests);
      const get = (path: string) => fetch(`http://127.0.0.1:${httpServer.port}${path}`, { headers: { authorization: "Bearer fixture" } });
      const response = await get(`/v1/workspaces/default/turns/${turn.id}`);
      expect(response.status).toBe(200);
      const publicTurn = RuntimeTurnSchema.parse(await response.json());
      expect(publicTurn).toMatchObject({ status: "failed", error: { code: "upstream_timeout" } });
      const wire = await (await get(`/v1/workspaces/default/turns/${turn.id}/events`)).text();
      const frame = wire.trim().split("\n\n").find((item) => item.includes("\nevent: turn.finished\n"));
      const data = frame?.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
      if (!data) throw new Error("Missing failed terminal SSE event");
      expect(RuntimeTurnFinishedEventSchema.parse(JSON.parse(data))).toMatchObject({ type: "turn.finished", turn: publicTurn });
      expect(wire).not.toContain("synthetic timeout");
      mode = "healthy";
      const recovery = execution.submit("recover", turn.threadId, "local-model", "recovery");
      await execution.waitForIdle();
      expect(store.getTurn(recovery.id)).toMatchObject({ status: "completed", finalReply: "healthy follow-up" });
      expect(requests).toBe(2);
      for (const status of [400, 422]) {
        mode = "reject";
        rejectionStatus = status;
        const before = requests;
        const rejected = execution.submit("synthetic input rejection", turn.threadId, "local-model", `reject-${status}`);
        await execution.waitForIdle();
        const rejectedResponse = await get(`/v1/workspaces/default/turns/${rejected.id}`);
        expect(RuntimeTurnSchema.parse(await rejectedResponse.json())).toMatchObject({
          status: "failed", error: { code: "upstream_rejected", message: "The model provider rejected the request" },
        });
        expect(requests).toBe(before + 1);
        mode = "healthy";
        const followUp = execution.submit("valid follow-up", turn.threadId, "local-model", `after-reject-${status}`);
        await execution.waitForIdle();
        expect(store.getTurn(followUp.id)).toMatchObject({ status: "completed", finalReply: "healthy follow-up" });
        expect(requests).toBe(before + 2);
      }
      for (const stalledMode of ["tool-heartbeat", "tool-empty", "tool-partial"] as const) {
        mode = stalledMode;
        const before = requests, closedBefore = closed, started = performance.now();
        const stalled = execution.submit("synthetic pending tool", turn.threadId, "local-model", stalledMode);
        await execution.waitForIdle();
        const elapsedMs = performance.now() - started;
        const response = await get(`/v1/workspaces/default/turns/${stalled.id}`);
        const publicTurn = RuntimeTurnSchema.parse(await response.json());
        expect(publicTurn).toMatchObject({ status: "failed", error: { code: "upstream_timeout" } });
        expect(requests).toBe(before + 1);
        expect(elapsedMs).toBeLessThan(5000);
        await until(() => closed > closedBefore);
        const events = await (await get(`/v1/workspaces/default/turns/${stalled.id}/events`)).text();
        const finished = events.split("\n\n").find((item) => item.includes("\nevent: turn.finished\n"));
        const data = finished?.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
        if (!data) throw new Error("Missing semantic-timeout terminal SSE event");
        expect(RuntimeTurnFinishedEventSchema.parse(JSON.parse(data))).toMatchObject({ turn: publicTurn });
        const trace = await execution.trace(stalled.id, null, 100);
        expect(trace?.items.some((item) => item.role === "tool" && item.tool === "write" && item.status === "error")).toBe(true);
        console.info("LRM stream progress evidence", JSON.stringify({ stalledMode, requests: requests - before,
          closed: closed - closedBefore, elapsedMs, code: publicTurn.error?.code }));
        mode = "healthy";
        const next = execution.submit("recover after stalled input", turn.threadId, "local-model", `${stalledMode}-followup`);
        await execution.waitForIdle();
        expect(store.getTurn(next.id)).toMatchObject({ status: "completed", finalReply: "healthy follow-up" });
        expect(requests).toBe(before + 2);
      }
      mode = "tool-slow";
      const slow = execution.submit("slow but growing arguments", turn.threadId, "local-model", "slow");
      await execution.waitForIdle();
      expect(store.getTurn(slow.id)).toMatchObject({ status: "completed", finalReply: "healthy follow-up" });
      expect(await readFile(join(context.workspace, "stream-progress.txt"), "utf8")).toBe("slow arguments completed");
      await writeFile(join(context.workspace, "pixel.png"), Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64"));
      for (const status of [400, 500]) {
        mode = "reject-image";
        rejectionStatus = status;
        const before = requests, imagesBefore = imageRequests, imageStarted = performance.now();
        const rejected = execution.submit("Describe the attached image", undefined, "local-model",
          `reject-image-${status}`, ["pixel.png"]);
        await execution.waitForIdle();
        expect(performance.now() - imageStarted).toBeLessThan(5000);
        expect(requests).toBe(before + 1);
        expect(imageRequests).toBe(imagesBefore + 1);
        const rejectedResponse = await get(`/v1/workspaces/default/turns/${rejected.id}`);
        const publicRejection = RuntimeTurnSchema.parse(await rejectedResponse.json());
        expect(publicRejection).toMatchObject({ status: "failed", error: { code: "upstream_rejected" } });
        expect(publicRejection.error?.message).toContain("does not support image input");
        const events = await (await get(`/v1/workspaces/default/turns/${rejected.id}/events`)).text();
        const finished = events.trim().split("\n\n").find((item) => item.includes("\nevent: turn.finished\n"));
        const payload = finished?.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
        if (!payload) throw new Error("Missing image rejection terminal SSE event");
        expect(RuntimeTurnFinishedEventSchema.parse(JSON.parse(payload))).toMatchObject({
          type: "turn.finished", turn: publicRejection,
        });
        mode = "healthy";
        const followUp = execution.submit("valid text-only follow-up", undefined, "local-model", `after-image-${status}`);
        await execution.waitForIdle();
        expect(store.getTurn(followUp.id)).toMatchObject({ status: "completed", finalReply: "healthy follow-up" });
        expect(requests).toBe(before + 2);
      }
    } finally {
      const failures: unknown[] = [];
      for (const cleanup of [() => server?.stop(true), () => adapter?.stop(), () => store?.close(),
        () => child ? stopFixture(child) : undefined, () => upstream?.stop(true), () => healthy?.stop(),
        () => rm(root, { force: true, recursive: true })]) {
        try { await cleanup(); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw new AggregateError(failures, "LRM timeout fixture cleanup failed");
    }
  }, 180000);

  test("a connection to the upstream that stalls before TLS completes is retried and the turn completes", async () => {
    if (!binary || !python) throw new Error("missing real integration dependencies");
    const argv: unknown = JSON.parse(python);
    if (!Array.isArray(argv) || !argv.length || !argv.every((item) => typeof item === "string")) {
      throw new Error("SUPERCLAW_TEST_LRM_COMMAND must be a non-empty JSON string array");
    }
    const root = await mkdtemp(join(tmpdir(), "sc-lrm-connect-"));
    const context = { userid: "fixture", home: join(root, "home"), workspace: join(root, "workspace") };
    let healthy: ReturnType<typeof scriptedModel> | undefined, upstream: ReturnType<typeof Bun.serve> | undefined;
    let proxy: Awaited<ReturnType<typeof faultProxy>> | undefined;
    let child: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined;
    let adapter: OpenCodeAdapter | undefined, store: RuntimeStore | undefined;
    let requests = 0;
    try {
      // The LRM reaches a TLS upstream through an HTTP CONNECT proxy, as a deployment behind a corporate proxy does.
      const cert = Bun.spawn([...argv, fileURLToPath(new URL("./testing/fixture-cert.py", import.meta.url)), root,
        "upstream.test"], { stdin: "ignore", stdout: "inherit", stderr: "inherit" });
      expect(await cert.exited).toBe(0);
      const healthyModel = scriptedModel(() => ({ text: "healthy reply" }));
      healthy = healthyModel;
      const tlsUpstream = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0,
        tls: { cert: Bun.file(join(root, "cert.pem")), key: Bun.file(join(root, "key.pem")) }, async fetch(request) {
          const body = record(await request.json());
          // Like the upstream behind the production proxy, never keep a tunnel for the next request.
          const close = { connection: "close" };
          if (new URL(request.url).pathname.endsWith("/embeddings")) {
            return Response.json({ object: "list", data: [{ index: 0, embedding: Array(896).fill(0.1) }] }, { headers: close });
          }
          if (body.max_tokens === 1) return Response.json({ choices: [] }, { headers: close });
          // Reasoning effort probes at save: refused, so only turn requests are counted.
          if (!Array.isArray(body.tools) && Array.isArray(body.messages) && body.messages.length === 1 &&
              record(body.messages[0]).content === ".") {
            return Response.json({ error: { message: "unsupported" } }, { status: 400, headers: close });
          }
          requests++;
          const reply = await fetch(`${healthyModel.baseURL}/chat/completions`, {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
          });
          return new Response(reply.body, { status: reply.status,
            headers: { "content-type": reply.headers.get("content-type") ?? "application/json", ...close } });
        } });
      upstream = tlsUpstream;
      if (tlsUpstream.port === undefined) throw new Error("TLS upstream fixture has no TCP port");
      const faults = await faultProxy(tlsUpstream.port);
      proxy = faults;
      const environment: Record<string, string | undefined> = { ...process.env, SSL_CERT_FILE: join(root, "cert.pem"),
        HTTPS_PROXY: faults.url, https_proxy: faults.url, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
        ALL_PROXY: undefined, all_proxy: undefined, HTTP_PROXY: undefined, http_proxy: undefined };
      child = Bun.spawn([...argv, fileURLToPath(new URL("./testing/lrm-timeout-server.py", import.meta.url)),
        join(root, "lrm"), "https://upstream.test/v1"], { stdin: "ignore", stdout: "pipe", stderr: "inherit", env: environment });
      const url = `http://127.0.0.1:${(await announcement(child.stdout)).port}`;
      await until(async () => {
        try { return (await fetch(`${url}/llm-router/v1/model-settings`)).ok; }
        catch (error) { if (error instanceof TypeError) return false; throw error; }
      });
      expect((await fetch(`${url}/llm-router/v1/model-settings`, { method: "PATCH",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ local: { model_id: "fixture" } }) })).status).toBe(200);
      expect((await fetch(`${url}/llm-router/v1/model-settings/apply`, { method: "POST" })).status).toBe(200);
      await mkdir(context.workspace);
      const runningAdapter = new OpenCodeAdapter({ command: [binary], startupMs: 30000, shutdownMs: 5000,
        environment: { OPENCODE_LRM_TIMEOUT_FAIL_FAST: "1" },
        nativeConfig: { agent: { title: { disable: true }, summary: { disable: true } } },
        router: { providerID: "llmrouter", baseURL: `${url}/v1`, dataKey: "fixture", identityHeaders: () => ({}) },
        modelConfig: { revision: "fixture", source: "trusted", models: [{ id: "local-model", context: 65536, output: 8192 }] } });
      adapter = runningAdapter;
      expect((await runningAdapter.start(context)).ready).toBe(true);
      store = new RuntimeStore(context.home);
      const execution = new RuntimeExecution(store, runningAdapter, "fixture");
      const tunnelsBefore = faults.tunnels.length;
      faults.inject("stall");
      const turn = execution.submit("connect stall", undefined, "local-model", "connect-stall");
      await execution.waitForIdle();
      console.info("LRM connect stall evidence", JSON.stringify({ tunnels: faults.tunnels.slice(tunnelsBefore), requests,
        status: store.getTurn(turn.id)?.status, code: store.getTurn(turn.id)?.errorCode }));
      expect(faults.tunnels.slice(tunnelsBefore)).toEqual(["stall", "pass"]);
      expect(requests).toBe(1);
      expect(store.getTurn(turn.id)).toMatchObject({ status: "completed", finalReply: "healthy reply" });
    } finally {
      const failures: unknown[] = [];
      for (const cleanup of [() => adapter?.stop(), () => store?.close(), () => child ? stopFixture(child) : undefined,
        () => proxy?.stop(), () => upstream?.stop(true), () => healthy?.stop(),
        () => rm(root, { force: true, recursive: true })]) {
        try { await cleanup(); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw new AggregateError(failures, "LRM connect fixture cleanup failed");
    }
  }, 60000);
});

describe.skipIf(!python)("real LRM model settings save within the Runtime deadline", () => {
  test("probes that each succeed but together pass the deadline answer model_probe_timeout and save nothing", async () => {
    if (!python) throw new Error("missing SUPERCLAW_TEST_LRM_COMMAND");
    const argv: unknown = JSON.parse(python);
    if (!Array.isArray(argv) || !argv.length || !argv.every((item) => typeof item === "string")) {
      throw new Error("SUPERCLAW_TEST_LRM_COMMAND must be a non-empty JSON string array");
    }
    const root = await mkdtemp(join(tmpdir(), "sc-lrm-deadline-"));
    let child: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined;
    let model: ReturnType<typeof Bun.serve> | undefined, store: RuntimeStore | undefined;
    let delayMs = 0, probes = 0;
    try {
      // Each probe answers well inside the fixture's one-second model_probe; only their sum is slow.
      model = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(request) {
        if (new URL(request.url).pathname.endsWith("/embeddings")) {
          return Response.json({ object: "list", data: [{ index: 0, embedding: Array(896).fill(0.1) }] });
        }
        probes++;
        await Bun.sleep(delayMs);
        return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
      } });
      child = Bun.spawn([...argv, fileURLToPath(new URL("./testing/lrm-timeout-server.py", import.meta.url)),
        join(root, "lrm"), `http://127.0.0.1:${model.port}/v1`], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
      const url = `http://127.0.0.1:${(await announcement(child.stdout)).port}`;
      await until(async () => {
        try { return (await fetch(`${url}/llm-router/v1/model-settings`)).ok; }
        catch (error) { if (error instanceof TypeError) return false; throw error; }
      });
      store = new RuntimeStore(join(root, "home"));
      // A 3-second wait leaves LRM 1.5 seconds (half, as the margin is longer than the wait).
      const handler = runtimeHttp({ store, execution: new RuntimeExecution(store, fakeAdapter(), "boot"),
        token: "runtime-token", userid: "fixed-user", bootId: "boot", adapterInitialized: () => true,
        agentReadiness: async () => ({ ready: true, version: null }),
        lrm: new LrmFacade(new LrmManagement(url, 3000), () => {}) });
      const call = (method: string, body?: unknown) => handler(new Request("http://runtime.test/v1/lrm/model-settings", {
        method, headers: { authorization: "Bearer runtime-token", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));
      const before = await (await call("GET")).json();
      delayMs = 400;  // connectivity, vision and four effort probes: about 2.4 s, past the 1.5 s deadline
      const started = performance.now();
      const slow = await call("PATCH", { local: { model_id: "fixture" } });
      const elapsed = performance.now() - started;
      expect(slow.status).toBe(504);
      expect(await slow.json()).toMatchObject({ type: "urn:superclaw:model_probe_timeout", status: 504 });
      expect(elapsed).toBeLessThan(3000);  // LRM answered before Runtime's own wait ran out
      // Nothing lands after the answer: the cancelled probes never reach the write.
      const sent = probes;
      await Bun.sleep(1500);
      expect(probes).toBe(sent);
      expect(await (await call("GET")).json()).toEqual(before);
      delayMs = 0;
      const ok = await call("PATCH", { local: { model_id: "fixture" } });
      expect(ok.status).toBe(200);
      expect(record(record(await ok.json()).saved).local).toMatchObject({ model_id: "fixture" });
    } finally {
      const failures: unknown[] = [];
      for (const cleanup of [() => store?.close(), () => child ? stopFixture(child) : undefined, () => model?.stop(true),
        () => rm(root, { force: true, recursive: true })]) {
        try { await cleanup(); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw new AggregateError(failures, "LRM deadline fixture cleanup failed");
    }
  }, 60000);
});
