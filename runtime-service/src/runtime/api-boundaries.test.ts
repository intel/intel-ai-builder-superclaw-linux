// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUNTIME_ROUTES, RuntimeThreadPageSchema, RuntimeThreadSchema, type RuntimePathParam, type RuntimeRoute, type RuntimeRouteId } from "@superclaw/contracts";
import { RuntimeExecution } from "./execution";
import { WorkspaceFiles } from "./files";
import { runtimeHttp } from "./http";
import { LrmManagement } from "./lrm";
import { LrmFacade } from "./lrm-facade";
import { RuntimeStore } from "./store";
import { fakeAdapter } from "./testing/fake-adapter";

const uuid = "123e4567-e89b-42d3-a456-426614174000";
const samplePath: Record<RuntimePathParam, string> = {
  workspace_id: "default", thread_id: uuid, turn_id: uuid, schedule_id: uuid, approval_id: uuid,
  question_id: uuid, note_id: "1", provider_id: "test-provider", upstream_id: "local", extension_name: "demo", mcp_name: "demo",
};
const ids = Object.keys(RUNTIME_ROUTES) as RuntimeRouteId[];
const deployedUrl = process.env.RUNTIME_BOUNDARY_TEST_URL;
const origin = deployedUrl ?? "http://runtime.test";
const token = deployedUrl === undefined ? "test" : process.env.SUPERCLAW_RUNTIME_E2E_TOKEN;
const headers = { authorization: `Bearer ${token}` };
let cleanup: (() => void) | undefined;
let handle: ReturnType<typeof runtimeHttp>;
let ready = true;

beforeAll(() => {
  if (deployedUrl !== undefined) {
    const url = new URL(origin);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.href !== url.origin + "/") {
      throw new Error("RUNTIME_BOUNDARY_TEST_URL must be a loopback HTTP origin of a disposable instance");
    }
    if (!token) throw new Error("Set SUPERCLAW_RUNTIME_E2E_TOKEN for the disposable instance in token auth mode");
    handle = (request) => fetch(request, { redirect: "error", signal: AbortSignal.timeout(10_000) });
    return;
  }
  const home = mkdtempSync(join(tmpdir(), "runtime-route-boundaries-"));
  mkdirSync(join(home, "workspace"));
  const store = new RuntimeStore(home);
  // A bad request must be rejected by the facade before it contacts LRM.
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: 500 }) });
  cleanup = () => { upstream.stop(true); store.close(); rmSync(home, { recursive: true, force: true }); };
  handle = runtimeHttp({ store, execution: new RuntimeExecution(store, fakeAdapter(), "boot"),
    userid: "test", token: "test", bootId: "boot", adapterInitialized: () => true, files: new WorkspaceFiles(join(home, "workspace")),
    agentReadiness: async () => ({ ready: true, version: null }),
    startup: { get ready() { return ready; }, snapshot: () => ({ ready, stages: [], boot_id: "boot" }) },
    lrm: new LrmFacade(new LrmManagement(upstream.url.origin), () => {}),
  });
});

afterAll(() => cleanup?.());

function send(path: string, init?: RequestInit): Promise<Response> {
  return handle(new Request(new URL(path, origin).href, init));
}

async function problem(response: Response, status: number, code: string, detail?: RegExp) {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toContain("application/problem+json");
  expect(await response.json()).toMatchObject({ status, type: `urn:superclaw:${code}`,
    ...(detail ? { detail: expect.stringMatching(detail) } : {}),
  });
}

describe.each(ids)("%s", (id) => {
  const route: RuntimeRoute = RUNTIME_ROUTES[id];
  const path = route.path.replace(/\{(\w+)\}/g, (_, name: string) => {
    const sample = samplePath[name as RuntimePathParam];
    if (!sample) throw new Error(`Missing path sample: ${name}`);
    return sample;
  });
  test("missing bearer returns unauthorized", async () => {
    await problem(await send(path, { method: route.method }), 401, "unauthorized");
  });
  test("wrong bearer returns unauthorized", async () => {
    await problem(await send(path, { method: route.method, headers: { authorization: `Bearer ${token}-wrong` } }), 401, "unauthorized");
  });
  test("unsupported method advertises the registered method", async () => {
    const response = await send(path, { method: "OPTIONS", headers });
    expect(response.headers.get("allow")?.split(", ")).toContain(route.method);
    await problem(response, 405, "method_not_allowed");
  });
  test.skipIf(deployedUrl !== undefined)("startup exposes only readiness, status and info", async () => {
    ready = false;
    try {
      const starting = await send(path, { method: route.method, headers });
      if (id === "readiness.get") {
        expect(starting.status).toBe(503);
        expect(await starting.json()).toMatchObject({ ready: false });
      } else if (id === "status.get" || id === "info.get") expect(starting.status).toBe(200);
      else await problem(starting, 503, "not_ready");
    } finally { ready = true; }
  });
  if (route.path.includes("{workspace_id}")) {
    test("well-formed but absent workspace returns not found", async () => {
      await problem(await send(path.replace("/workspaces/default", "/workspaces/absent"), { method: route.method, headers }), 404, "not_found", /Workspace not found/);
    });
  }
  for (const match of route.path.matchAll(/\{(\w+)\}/g)) {
    const param = match[1] as RuntimePathParam;
    if (param === "workspace_id") continue; // Workspace names are opaque; absence is tested above.
    test(`malformed ${param} does not match the route`, async () => {
      const malformed = route.path.replaceAll(`{${param}}`, "!invalid").replace(/\{(\w+)\}/g, (_, key: RuntimePathParam) => samplePath[key]);
      await problem(await send(malformed, { method: route.method, headers }), 404, "not_found", /Route not found/);
    });
  }
  function queryUrl() {
    const query = new URL(path, origin);
    if (route.query && "path" in route.query.shape) query.searchParams.set("path", "report.txt");
    return query;
  }
  test("unexpected query key is rejected", async () => {
    const query = queryUrl();
    query.searchParams.set("unexpected", "x");
    await problem(await send(query.href, { method: route.method, headers }), 400, "invalid_request", /query/i);
  });
  if (route.query) {
    for (const key of Object.keys(route.query.shape)) {
      test(`duplicate query key ${key} is rejected`, async () => {
        const query = queryUrl();
        query.searchParams.set(key, "x");
        query.searchParams.append(key, "x");
        await problem(await send(query.href, { method: route.method, headers }), 400, "invalid_request", /duplicate query/i);
      });
    }
    if ("limit" in route.query.shape) {
      for (const limit of [0, 1.5, 101]) {
        test(`out-of-range or fractional page limit ${limit} is rejected before reading a resource`, async () => {
          const query = queryUrl();
          query.searchParams.set("limit", String(limit));
          await problem(await send(query.href, { method: route.method, headers }), 400, "invalid_request", /query.*limit/i);
        });
      }
    }
  }
});

describe("thread and file list pagination", () => {
  const workspace = "/v1/workspaces/default";
  const directory = `boundary-pages-${crypto.randomUUID()}`;
  const names = Array.from({ length: 101 }, (_, index) => `report-${index}.txt`);
  const threadIds: string[] = [];
  let directoryCreated = false;
  const jsonHeaders = { ...headers, "content-type": "application/json" };

  beforeAll(async () => {
    const existing = await send(`${workspace}/threads?limit=1`, { headers });
    expect(existing.status).toBe(200);
    expect(RuntimeThreadPageSchema.parse(await existing.json()).items.length, "Use an empty disposable instance for the pagination fixture").toBe(0);
    for (const name of names) {
      const created = await send(`${workspace}/threads`, { method: "POST", headers: jsonHeaders, body: JSON.stringify({ title: name }) });
      expect(created.status).toBe(201);
      const thread = RuntimeThreadSchema.parse(await created.json());
      threadIds.push(thread.id);
      expect(thread.title).toBe(name);
    }
    const created = await send(`${workspace}/files/directories`, { method: "POST", headers: jsonHeaders, body: JSON.stringify({ path: directory }) });
    expect(created.status).toBe(201);
    directoryCreated = true;
    for (const name of names) {
      const path = encodeURIComponent(`${directory}/${name}`);
      expect((await send(`${workspace}/files/content?path=${path}`, { method: "PUT", headers, body: name })).status).toBe(204);
    }
    const sample = await send(`${workspace}/files/content?path=${encodeURIComponent(`${directory}/${names[0]}`)}`, { headers });
    expect(sample.status).toBe(200);
    expect(await sample.text()).toBe(names[0]);
  });

  afterAll(async () => {
    const paths = threadIds.map((id) => `${workspace}/threads/${id}`);
    if (directoryCreated) paths.push(`${workspace}/files?path=${encodeURIComponent(directory)}`);
    for (const path of paths) expect((await send(path, { method: "DELETE", headers })).status).toBe(204);
  });

  const lists = [
    { operation: "threads.list", path: `${workspace}/threads`, field: "id", entries: threadIds },
    { operation: "files.list", path: `${workspace}/files?path=${encodeURIComponent(directory)}`, field: "name", entries: names },
  ] as const;
  for (const { operation, path, field, entries } of lists) {
    describe(operation, () => {
      async function readPage(limit: number, cursor?: string) {
        const url = new URL(path, origin);
        url.searchParams.set("limit", String(limit));
        if (cursor !== undefined) url.searchParams.set("cursor", cursor);
        const response = await send(url.href, { headers });
        expect(response.status).toBe(200);
        return await response.json() as { items: Record<string, string>[]; next_cursor: string | null };
      }

      for (const limit of [1, 2, 99, 100]) {
        test(`limit ${limit} splits 101 entries into two complete pages`, async () => {
          const first = await readPage(limit);
          expect(first.items).toHaveLength(limit);
          const cursor = first.next_cursor;
          if (!cursor) throw new Error("A page with remaining entries must provide a cursor");
          const second = await readPage(100, cursor);
          expect(second.items).toHaveLength(entries.length - limit);
          expect(second.next_cursor).toBeNull();
          expect([...first.items, ...second.items].map((item) => item[field]).sort()).toEqual([...entries].sort());
        });
      }
    });
  }
});
