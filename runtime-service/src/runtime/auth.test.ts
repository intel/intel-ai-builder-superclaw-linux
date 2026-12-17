// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeAuthenticator } from "./auth";
import { runtimeHttp } from "./http";
import { RuntimeExecution } from "./execution";
import { WorkspaceFiles } from "./files";
import { RuntimeStore } from "./store";
import { fakeAdapter } from "./testing/fake-adapter";
import { setLogSink } from "../log";

function request(path = "/v1/info", authorization?: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  if (authorization !== undefined) headers.set("authorization", authorization);
  return new Request("http://runtime.test" + path, { ...init, headers });
}

test("token verifier preserves strict matching and never falls back to mock", () => {
  const authenticate = createRuntimeAuthenticator({ authMode: "token", containerToken: "fixture-token" });
  expect(authenticate(request("/v1/info", "Bearer fixture-token"))).toBe(true);
  for (const header of [undefined, "", "Basic fixture-token", "Bearer wrong", "Bearer fixture-tokeX", "Bearer fixture-token-extra"]) {
    expect(authenticate(request("/v1/info", header))).toBe(false);
  }
  expect(() => createRuntimeAuthenticator({ authMode: "token", containerToken: " " })).toThrow("SUPERCLAW_CONTAINER_TOKEN");
});

test("temporary mock accepts every credential shape and logs only its mode", () => {
  const lines: string[] = [];
  const previous = setLogSink((line) => lines.push(line));
  try {
    const authenticate = createRuntimeAuthenticator({ authMode: "mock" });
    for (const header of [undefined, "", "Basic arbitrary-secret", "Bearer arbitrary-secret", "not-a-bearer"]) {
      expect(authenticate(request("/v1/info", header))).toBe(true);
    }
    expect(lines.filter((line) => line.includes("auth.mock_enabled"))).toHaveLength(1);
    expect(lines.join("\n")).toContain("temporary=true");
    expect(lines.join("\n")).not.toContain("arbitrary-secret");
  } finally { setLogSink(previous); }
});

test("mock HTTP covers management and execution but retains business validation and SSE", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-mock-auth-"));
  const store = new RuntimeStore(home);
  const execution = new RuntimeExecution(store, fakeAdapter(), "boot");
  const options = { store, execution, userid: "fixed-user", bootId: "boot",
    adapterInitialized: () => true, agentReadiness: async () => ({ ready: true as const, version: null }),
    files: new WorkspaceFiles(home),
    lrm: { forward: async () => Response.json({ contract_version: 1, entries: [] }) } };
  const api = runtimeHttp({ ...options, authenticate: createRuntimeAuthenticator({ authMode: "mock" }) });
  try {
    expect((await api(request())).status).toBe(200);
    expect((await api(request("/v1/status", "Basic arbitrary-secret"))).status).toBe(200);
    expect((await api(request("/v1/workspaces", "Bearer wrong"))).status).toBe(200);
    expect((await api(request("/v1/lrm/cloud/catalog"))).status).toBe(200);
    expect((await api(request("/v1/workspaces/other"))).status).toBe(404);
    expect((await api(request("/v1/workspaces/default/files/content?path=../outside"))).status).toBe(400);
    expect((await api(request("/v1/info", undefined, { headers: { "x-user-id": "other" } }))).status).toBe(400);
    expect((await api(request("/v1/workspaces/default/turns", undefined, { method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "invalid" }, body: "{}" }))).status).toBe(400);
    const created = await api(request("/v1/workspaces/default/turns", undefined, { method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "valid" },
      body: JSON.stringify({ input: [{ type: "text", text: "hello" }], model: "auto" }) }));
    expect(created.status).toBe(202);
    const turn: unknown = await created.json();
    if (!turn || typeof turn !== "object" || !("id" in turn) || typeof turn.id !== "string") {
      throw new Error("Expected a created turn ID");
    }
    const events = await api(request(`/v1/workspaces/default/turns/${turn.id}/events`));
    expect(events.status).toBe(200);
    expect(await events.text()).toContain("event: turn.finished");
    expect((await api(request(`/v1/workspaces/default/turns/${turn.id}/result`))).status).toBe(200);

    const strict = runtimeHttp({ ...options, token: "fixture-token" });
    expect((await strict(request())).status).toBe(401);
    expect((await strict(request("/v1/info", "Bearer wrong"))).status).toBe(401);
    expect((await strict(request("/v1/info", "Bearer fixture-token"))).status).toBe(200);
    expect((await strict(request("/v1/readiness"))).status).toBe(401);
    expect(await (await strict(request("/v1/readiness", "Bearer fixture-token"))).json()).toEqual({ ready: true, boot_id: "boot", stages: [] });
    // @ts-expect-error runtimeHttp requires either a token or an authenticator
    expect(() => runtimeHttp(options)).toThrow("SUPERCLAW_CONTAINER_TOKEN");
    const approve = runtimeHttp({ ...options, authenticate: () => true });
    expect((await approve(request())).status).toBe(200);
    const reject = runtimeHttp({ ...options, authenticate: () => false });
    expect((await reject(request())).status).toBe(401);
    const broken = runtimeHttp({ ...options, authenticate: () => { throw new Error("private-auth-failure"); } });
    const failed = await broken(request());
    expect(failed.status).toBe(500);
    expect(await failed.text()).not.toContain("private-auth-failure");
  } finally {
    await execution.waitForIdle();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});
