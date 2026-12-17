// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LRM_ALIASES, LRM_DEADLINE_HEADER, LrmInstanceCloudCatalogViewSchema, LrmInstanceCloudProvidersViewSchema, LrmInstanceCloudProviderViewSchema,
  LrmInstanceLocalViewSchema, LrmInstanceModelSettingsViewSchema, LrmInstanceUpstreamModelsSchema,
  RUNTIME_LRM_PREFIX, RUNTIME_ROUTES, RuntimeLrmProblemSchema,
  type LrmInstanceInternalModelInfo, type LrmInstanceModelSettingsView,
} from "@superclaw/contracts";
import { limitValue } from "./limits";
import { LrmManagement } from "./lrm";
import { LrmFacade } from "./lrm-facade";
import { runtimeHttp } from "./http";
import { RuntimeExecution } from "./execution";
import { RuntimeStore } from "./store";
import { fakeAdapter } from "./testing/fake-adapter";
import { setLogSink } from "../log";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

const local = { managed_by: "user", default_context: 65536,
  base_url: "http://models.test/v1", key_status: "configured", routing_embedding_status: "available", default: null };
const provider = { provider_id: "cloud", type: "openai_compatible", default_context: 196608,
  managed_by: "user", display_name: null, base_url: "http://models.test/v1", key_status: "configured", catalog_id: null };
const emptySettings = { local: null, cloud: null, routing_balance: 0 };
const settings: LrmInstanceModelSettingsView = { saved: emptySettings, effective: emptySettings,
  pending: false, aliases: LRM_ALIASES.map((alias) => ({ alias, status: "model_not_configured", context: null,
    reasoning_effort: null, reasoning_efforts: null })) };
const info: LrmInstanceInternalModelInfo = { contract_version: 1, saved_revision: 0, effective_revision: 0, pending: false,
  aliases: LRM_ALIASES.map((alias) => ({
    alias, status: "model_not_configured", model: null, window: null, vision: null, reasoning_effort: null, reasoning_efforts: null,
  })) };
const views = {
  local, provider, providers: { providers: [] },
  catalog: { entries: [{ catalog_id: "openai", display_name: "OpenAI",
    type: "openai_compatible", base_url: "https://api.openai.com/v1", configured: false }] },
  models: { models: [] },
  settings,
  info,
};
const viewOf = new Map<unknown, unknown>([[LrmInstanceLocalViewSchema, views.local], [LrmInstanceCloudProviderViewSchema, views.provider],
  [LrmInstanceCloudProvidersViewSchema, views.providers], [LrmInstanceCloudCatalogViewSchema, views.catalog],
  [LrmInstanceUpstreamModelsSchema, views.models], [LrmInstanceModelSettingsViewSchema, views.settings]]);
const lrmRoutes = Object.values(RUNTIME_ROUTES).filter((route) => "forward" in route);

function upstream(fetch: (req: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  cleanup.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

function api(client?: LrmManagement, ready = true, onConfigurationWrite: (metadataChanged: boolean) => void = () => {}) {
  const home = mkdtempSync(join(tmpdir(), "runtime-lrm-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const store = new RuntimeStore(home);
  cleanup.push(() => store.close());
  const handler = runtimeHttp({ store, execution: new RuntimeExecution(store, fakeAdapter(), "boot"),
    token: "runtime-token", userid: "fixed-user", bootId: "boot", adapterInitialized: () => true,
    agentReadiness: async () => ready ? { ready: true, version: null } :
      { ready: false, reason: { code: "not_ready", message: "Agent not ready" } },
    lrm: client ? new LrmFacade(client, onConfigurationWrite) : undefined });
  return (path: string, method = "GET", body?: string, headers: Record<string, string> = {}) =>
    handler(new Request(`http://runtime.test/v1/lrm${path}`, {
      method, headers: { authorization: "Bearer runtime-token", ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body }),
    }));
}

test("all facade routes preserve the LRM DTO, method and path; caller credentials never reach LRM", async () => {
  let expectedMethod = "";
  let expectedPath = "";
  let response = new Response();
  const base = upstream(async (request) => {
    expect(request.method).toBe(expectedMethod);
    expect(new URL(request.url).pathname).toBe(`/llm-router/v1${expectedPath}`);
    for (const name of ["authorization", "cookie", "x-user-id", "x-userid", "x-extra"]) {
      expect(request.headers.has(name)).toBe(false);
    }
    if (expectedMethod === "PUT" || expectedMethod === "PATCH") expect(await request.text()).toBe('{"api_key":"test-only-key"}');
    return response;
  });
  const send = api(new LrmManagement(base));
  expect(lrmRoutes.length).toBe(13);
  for (const route of lrmRoutes) {
    expectedMethod = route.method;
    expectedPath = route.path.slice(RUNTIME_LRM_PREFIX.length).replace("{provider_id}", "cloud").replace("{upstream_id}", "local");
    for (const status of route.status) {
      const value = route.response === null ? null : viewOf.get(route.response);
      expect(value).not.toBeUndefined();
      response = value === null ? new Response(null, { status }) : Response.json(value, { status });
      const result = await send(expectedPath, route.method,
        route.method === "PUT" || route.method === "PATCH" ? '{"api_key":"test-only-key"}' : undefined,
        { cookie: "private-cookie", "x-extra": "not-forwarded" });
      expect(result.status).toBe(status);
      expect(result.headers.get("cache-control")).toBe("no-store");
      if (value !== null) expect(await result.json()).toEqual(value);
    }
  }
});

test("forwarded JSON writes pass bodies up to 64 KiB and reject the next byte before contacting LRM", async () => {
  const received: number[] = [];
  const send = api(new LrmManagement(upstream(async (request) => {
    received.push((await request.arrayBuffer()).byteLength);
    return new Response(null, { status: 204 });
  })));
  const prefix = JSON.stringify({ api_key: "test-only-key" });
  for (const bytes of [65_535, 65_536]) {
    expect((await send("/credentials/local", "PUT", prefix.padEnd(bytes))).status).toBe(204);
  }
  const oversized = await send("/credentials/local", "PUT", prefix.padEnd(65_537));
  expect(oversized.status).toBe(413);
  expect(await oversized.json()).toMatchObject({ type: "urn:superclaw:payload_too_large" });
  expect(received).toEqual([65_535, 65_536]);
});

test("catalog reads are read-only and catalog-based provider writes preserve the DTO and notify metadata changes", async () => {
  const changes: boolean[] = [];
  const catalogProvider = { ...provider, provider_id: "openai", catalog_id: "openai" };
  const send = api(new LrmManagement(upstream(async (req) => {
    if (req.method === "GET") return Response.json(views.catalog);
    expect(new URL(req.url).pathname).toBe("/llm-router/v1/cloud/providers/openai");
    expect(await req.json()).toEqual({ api_key: "test-only-key" });
    return Response.json(catalogProvider, { status: 201 });
  })), true, (metadataChanged) => changes.push(metadataChanged));
  const catalog = await send("/cloud/catalog");
  expect(catalog.status).toBe(200);
  expect(await catalog.json()).toEqual(views.catalog);
  expect(changes).toEqual([]);
  const rejected = await send("/cloud/catalog", "POST", "{}");
  expect(rejected.status).toBe(405);
  expect(rejected.headers.get("allow")).toBe("GET");
  expect(changes).toEqual([]);
  const created = await send("/cloud/providers/openai", "PUT",
    JSON.stringify({ api_key: "test-only-key" }));
  expect(created.status).toBe(201);
  expect(await created.json()).toEqual(catalogProvider);
  expect(changes).toEqual([true]);
});

test("explicit facade callbacks include metadata writes but not credentials and never attach listeners to the client", async () => {
  const client = new LrmManagement(upstream((req) => {
    if (req.method === "DELETE" || new URL(req.url).pathname.includes("/credentials/")) return new Response(null, { status: 204 });
    if (req.method === "PATCH") return Response.json(settings);
    return Response.json(local);
  }));
  const changes: boolean[] = [];
  const send = api(client, true, (metadataChanged) => changes.push(metadataChanged));
  expect((await send("/local", "PUT", "{}")).status).toBe(200);
  expect((await send("/cloud/providers/cloud", "DELETE")).status).toBe(204);
  expect((await send("/model-settings", "PATCH", "{}")).status).toBe(200);
  expect((await send("/credentials/local", "PUT", "{}")).status).toBe(204);
  expect(changes).toEqual([true, true, false]);
  await api(client)("/model-settings", "PATCH", "{}");
  expect(changes).toHaveLength(3);
});

test("internal apply and model-info validate the separate versioned coordination view", async () => {
  const paths: string[] = [];
  const client = new LrmManagement(upstream((req) => {
    paths.push(`${req.method} ${new URL(req.url).pathname}`);
    return Response.json(views.info);
  }));
  expect(await client.apply()).toEqual(views.info);
  expect(await client.modelInfo()).toEqual(views.info);
  expect(paths).toEqual(["POST /llm-router/v1/model-settings/apply",
    "GET /llm-router/v1/model-info"]);
  for (const body of [settings, { ...info, contract_version: 2 }, { ...info, saved_revision: undefined }]) {
    const invalid = new LrmManagement(upstream(() => Response.json(body)));
    await expect(invalid.modelInfo()).rejects.toMatchObject({ code: "lrm_invalid_response", status: 502 });
    await expect(invalid.apply()).rejects.toMatchObject({ code: "lrm_invalid_response", status: 502 });
  }
});

test("facade path identifiers reserve local but permit edge as an ordinary cloud provider ID", async () => {
  let calls = 0;
  const send = api(new LrmManagement(upstream(() => { calls++; return Response.json(provider); })));
  for (const id of ["cloud", "edge", "a".repeat(64), "9_cloud-1"]) {
    expect((await send(`/cloud/providers/${id}`, "PUT", "{}")).status).toBe(200);
  }
  expect(calls).toBe(4);
  for (const id of ["local", "Cloud", "a".repeat(65), "-cloud", "%6cocal"]) {
    expect((await send(`/cloud/providers/${id}`, "PUT", "{}")).status).toBe(404);
  }
  expect(calls).toBe(4);
});

test("only attempted configuration writes notify, including a lost response, without retrying the write", async () => {
  let calls = 0;
  const changes: boolean[] = [];
  const send = api(new LrmManagement(upstream(() => { calls++; return new Response("Lost response", { status: 500 }); })),
    true, (metadataChanged) => changes.push(metadataChanged));
  expect((await send("/model-settings", "PATCH", "{}")).status).toBe(502);
  expect(calls).toBe(1);
  expect(changes).toEqual([false]);
  expect((await send("/local", "PUT", "{}", { authorization: "wrong" })).status).toBe(401);
  expect((await send("/local", "PUT", "{}", { "content-type": "text/plain" })).status).toBe(400);
  expect((await send("/local", "PUT", "x".repeat(65537))).status).toBe(413);
  expect((await send("/cloud/providers/local", "DELETE")).status).toBe(404);
  expect(calls).toBe(1);
  expect(changes).toEqual([false]);
});

test("auth and identity validation happen before forwarding, independent of agent readiness", async () => {
  let called = 0;
  const send = api(new LrmManagement(upstream(() => { called++; return Response.json(settings); })), false);
  expect((await send("/model-settings", "GET", undefined, { authorization: "Bearer wrong" })).status).toBe(401);
  expect((await send("/model-settings", "GET", undefined, { "x-user-id": "injected" })).status).toBe(400);
  expect(called).toBe(0);
  expect((await send("/model-settings")).status).toBe(200);
  expect(called).toBe(1);
});

test("no catch-all proxy, inference, usage, credential reads or external apply", async () => {
  let called = 0;
  const send = api(new LrmManagement(upstream(() => { called++; return new Response(); })));
  for (const path of ["/model-settings/apply", "/health", "/usage", "/chat/completions",
    "/cloud/providers/%2F/models", "/cloud/providers/local/models", "/credentials/has%3Fquery"]) {
    expect((await send(path, "POST")).status).toBe(404);
  }
  expect((await send("/credentials/local")).status).toBe(405);
  const removed = await send("/model-info");
  expect(removed.status).toBe(404);
  expect(RuntimeLrmProblemSchema.parse(await removed.json()).type).toBe("urn:superclaw:not_found");
  expect((await send("/model-settings?url=http://external.test")).status).toBe(400);
  expect((await send("/model-settings", "PATCH", "{}", { "content-type": "text/plain" })).status).toBe(400);
  expect((await send("/model-settings", "PATCH", "x".repeat(65537))).status).toBe(413);
  expect(called).toBe(0);
});

test("removed edge management routes fail without forwarding or triggering reconciliation", async () => {
  let called = 0;
  const changes: boolean[] = [];
  const send = api(new LrmManagement(upstream(() => { called++; return Response.json(local); })),
    true, (metadataChanged) => changes.push(metadataChanged));
  for (const path of ["/edge", "/edge/models"]) {
    for (const method of ["GET", "PUT", "DELETE"]) {
      expect((await send(path, method, method === "PUT" ? "{}" : undefined)).status).toBe(404);
    }
  }
  expect(called).toBe(0);
  expect(changes).toEqual([]);
});

test("LRM business errors become Problem with the same code and status, without retries", async () => {
  for (const [status, code] of [[424, "model_probe_failed"], [409, "key_managed_by_deployment"],
    [422, "invalid_request"], [503, "storage_unavailable"],
    [409, "catalog_provider_reserved"]] as const) {
    const body = { error: { code, message: "Nothing changed" } };
    let called = 0;
    const send = api(new LrmManagement(upstream(() => { called++; return Response.json(body, { status }); })));
    const result = await send("/model-settings", "PATCH", "{}");
    expect(result.status).toBe(status);
    expect(result.headers.get("content-type")).toContain("application/problem+json");
    expect(result.headers.get("cache-control")).toBe("no-store");
    const problem = RuntimeLrmProblemSchema.parse(await result.json());
    expect(problem).toMatchObject({ type: `urn:superclaw:${code}`, title: code, status, detail: body.error.message });
    expect(problem.request_id).toBeTruthy();
    expect(called).toBe(1);
  }
});

test("unsupported management methods return Problem and preserve Allow without contacting LRM", async () => {
  let calls = 0;
  const result = await api(new LrmManagement(upstream(() => { calls++; return Response.json(settings); })))(
    "/model-settings", "DELETE");
  expect(result.status).toBe(405);
  expect(result.headers.get("allow")).toBe("GET, PATCH");
  expect(RuntimeLrmProblemSchema.parse(await result.json()).type).toBe("urn:superclaw:method_not_allowed");
  expect(calls).toBe(0);
});

test("malformed, redirect and secret-bearing extra fields never escape as successful responses", async () => {
  let redirected = 0;
  const destination = upstream(() => { redirected++; return Response.json(settings); });
  for (const response of [
    new Response("raw-private-diagnostic", { status: 500 }),
    Response.json({ ...settings, api_key: "test-only-private-key" }),
    new Response(null, { status: 302, headers: { location: destination } }),
    new Response(null, { status: 204 }),
  ]) {
    const result = await api(new LrmManagement(upstream(() => response)))("/model-settings");
    expect(result.status).toBe(502);
    const value = await result.json();
    expect(RuntimeLrmProblemSchema.safeParse(value).success).toBe(true);
    expect(JSON.stringify(value)).not.toContain("private");
  }
  expect(redirected).toBe(0);
});

test("timeout and missing configuration are explicit, not success-shaped fallbacks", async () => {
  const result = await api(new LrmManagement(upstream(async () => {
    await Bun.sleep(100);
    return Response.json(settings);
  }), 10))("/model-settings");
  expect(result.status).toBe(504);
  expect(RuntimeLrmProblemSchema.safeParse(await result.json()).success).toBe(true);
  expect((await api()("/model-settings")).status).toBe(503);
  const stopped = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const address = `http://127.0.0.1:${stopped.port}`;
  stopped.stop(true);
  const unavailable = await api(new LrmManagement(address))("/model-settings");
  expect(unavailable.status).toBe(503);
  expect(RuntimeLrmProblemSchema.safeParse(await unavailable.json()).success).toBe(true);
});

test("every management request tells LRM how long Runtime still waits, less the margin", async () => {
  const deadlines: (string | null)[] = [];
  const base = upstream((request) => {
    deadlines.push(request.headers.get(LRM_DEADLINE_HEADER));
    return Response.json(settings);
  });
  await api(new LrmManagement(base))("/model-settings", "PATCH", "{}");
  await new LrmManagement(base).modelInfo().catch(() => {});
  await api(new LrmManagement(base, 30_000))("/model-settings");
  const wait = limitValue("lrm.management_wait_ms"), margin = limitValue("lrm.deadline_margin_ms");
  expect(margin).toBeLessThan(wait);
  expect(deadlines).toEqual([String(wait - margin), String(wait - margin), String(30_000 - margin)]);
});

test("a save LRM stops at the deadline reaches the client as model_probe_timeout, not lrm_timeout", async () => {
  let calls = 0;
  const writes: boolean[] = [];
  const result = await api(new LrmManagement(upstream(() => {
    calls++;
    return Response.json({ error: { code: "model_probe_timeout", message: "Probing did not finish; unchanged" } },
      { status: 504 });
  })), true, (metadataChanged) => { writes.push(metadataChanged); })("/model-settings", "PATCH", "{}");
  expect(result.status).toBe(504);
  const problem = await result.json();
  expect(RuntimeLrmProblemSchema.safeParse(problem).success).toBe(true);
  expect(problem).toMatchObject({ type: "urn:superclaw:model_probe_timeout", status: 504 });
  expect(calls).toBe(1);  // never retried
  expect(writes).toEqual([false]);  // coordination still re-reads state, as after any write
});

test("management client rejects non-loopback origins, credentials and path injection", () => {
  const credentialUrl = new URL("http://127.0.0.1");
  credentialUrl.username = "user";
  credentialUrl.password = crypto.randomUUID();
  for (const base of ["https://127.0.0.1", "http://localhost", "http://192.0.2.1", credentialUrl.href,
    "http://127.0.0.1/v1", "http://127.0.0.1/?url=x", "http://127.0.0.1/#x"]) {
    expect(() => new LrmManagement(base)).toThrow();
  }
  expect(() => new LrmManagement("http://[::1]:18322")).not.toThrow();
});

test("LRM transport failures preserve their status and request ID through structured HTTP logging", async () => {
  const lines: string[] = [];
  const previous = setLogSink((line) => lines.push(line));
  try {
    const response = await api()("/model-settings");
    const body = RuntimeLrmProblemSchema.parse(await response.json());
    expect(response.status).toBe(503);
    expect(body.status).toBe(503);
    expect(lines.some((line) => line.includes("request.rejected") &&
      line.includes(`request_id=${body.request_id}`) && line.includes("status=503") &&
      line.includes(`code=${body.title}`))).toBe(true);
    expect(lines.join("\n")).not.toContain("runtime-token");
  } finally { setLogSink(previous); }
});
