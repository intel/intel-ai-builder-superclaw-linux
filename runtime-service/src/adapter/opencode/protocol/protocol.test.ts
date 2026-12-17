// SPDX-License-Identifier: Apache-2.0
import { describe, expect, spyOn, test } from "bun:test";
import { AdapterError, nativeFailure } from "../../errors";
import type { ThreadHandle } from "../../types";
import { nativeRequestInit, OpenCodeClient } from "./client";
import { inputMessageID } from "./input-id";
import { References } from "./refs";
import { sseData } from "./sse";

const context = { userid: "test-user", workspace: "/test-workspace", home: "/test-home" };

test("external input IDs sort before native successors with the same creation time", () => {
  const now = 0x19000000100;
  const ids = new Set(Array.from({ length: 100 }, () => inputMessageID(now)));
  expect(ids.size).toBe(100);
  const successor = `msg_000000100001${"0".repeat(14)}`;
  for (const id of ids) {
    expect(id).toMatch(/^msg_000000100000[0-9A-Za-z]{14}$/);
    expect(id < successor).toBe(true);
  }
  // Millisecond-hex IDs used a different prefix and could reverse this tie-break.
  expect(`msg_${now.toString(16)}${"0".repeat(24)}` > successor).toBe(true);
});

describe("durable, resource-scoped native references", () => {
  test("survive reconstruction but reject a different user, workspace, kind and malformed input", () => {
    const refs = new References(context);
    const handle = refs.thread("ses_root");
    expect(new References(context).session(handle)).toBe("ses_root");
    for (const other of [{ ...context, userid: "other" }, { ...context, workspace: "/other" }]) {
      expect(() => new References(other).session(handle)).toThrow("invalid for this resource");
    }
    expect(() => refs.session(refs.agent("ses_root") as unknown as ThreadHandle)).toThrow(AdapterError);
    expect(() => refs.session("oc1.garbage" as ThreadHandle)).toThrow(AdapterError);
    const cursor = refs.cursor("ses_root", "native-before");
    expect(refs.before("ses_root", cursor)).toBe("native-before");
    expect(() => refs.before("ses_other", cursor)).toThrow(AdapterError);
  });
});

function chunks(bytes: Uint8Array, step: number): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += step) controller.enqueue(bytes.slice(i, i + step));
      controller.close();
    },
  });
}

describe("native SSE framing", () => {
  test("UTF-8 fragments, LF/CRLF/CR, comments, multiline data and partial EOF", async () => {
    const payload = ': heartbeat\r\nevent: message\r\ndata: {"text":\r\ndata: "你好🌍"}\r\n\r\ndata:{"n":2}\r\rdata:{"n":3}\n\ndata:{"truncated":true}';
    for (const step of [1, 2, 7, 999]) {
      const values: unknown[] = [];
      for await (const value of sseData(chunks(new TextEncoder().encode(payload), step))) values.push(value);
      expect(values).toEqual([{ text: "你好🌍" }, { n: 2 }, { n: 3 }]);
    }
  });
  test("rejects malformed and oversized data without leaking the data", async () => {
    for (const payload of ['data: secret-not-json\n\n', `data: {"secret":"${"x".repeat(500)}"}\n\n`]) {
      let failure: unknown;
      try { for await (const _ of sseData(chunks(new TextEncoder().encode(payload), 2), 128)) { /* consume */ } }
      catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(AdapterError);
      expect(String(failure)).not.toContain("secret");
    }
  });
});

describe("private native HTTP", () => {
  test("Basic auth, directory query, cursor headers and safe failures", async () => {
    const seen: { url: URL; auth: string | null }[] = [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      const url = new URL(request.url);
      seen.push({ url, auth: request.headers.get("authorization") });
      if (url.pathname === "/bad") return new Response("secret-key and prompt", { status: 500 });
      if (url.pathname === "/redirect") return Response.redirect(`${url.origin}/target`);
      if (url.pathname === "/missing") return new Response("missing", { status: 404 });
      return Response.json([], { headers: { "x-next-cursor": "before-123" } });
    } });
    const client = new OpenCodeClient(new URL(`http://127.0.0.1:${server.port}`), "/workspace/中文 ?", { username: "u", password: "secret" });
    try {
      expect((await client.json("GET", "/session/s/message?limit=3")).headers.get("x-next-cursor")).toBe("before-123");
      expect(seen[0].url.searchParams.get("directory")).toBe("/workspace/中文 ?");
      expect(seen[0].url.searchParams.get("limit")).toBe("3");
      expect(seen[0].auth).toBe(`Basic ${Buffer.from("u:secret").toString("base64")}`);
      await expect(client.json("GET", "/bad")).rejects.toMatchObject({ code: "transport_failed", message: "The agent service request failed." });
      await expect(client.json("GET", "/missing")).rejects.toMatchObject({ code: "not_found" });
      await expect(client.json("GET", "/redirect")).rejects.toMatchObject({ code: "transport_failed" });
      expect(seen.some((request) => request.url.pathname === "/target")).toBe(false);
    } finally { client.close(); await server.stop(true); }
  });
  test("timeout covers response body; never retries a prompt", async () => {
    let calls = 0;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
      calls++;
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("{")); } }));
    } });
    const client = new OpenCodeClient(new URL(`http://127.0.0.1:${server.port}`), "/w", { username: "u", password: "p" });
    try {
      await expect(client.json("POST", "/session/s/message", {}, 30)).rejects.toMatchObject({ code: "request_timeout" });
      expect(calls).toBe(1);
    } finally { client.close(); await server.stop(true); }
  });
  test("native errors never become successful ordinary text", () => {
    expect(nativeFailure({ name: "MessageAbortedError", data: { message: "secret" } }).code).toBe("execution_interrupted");
    expect(nativeFailure({ name: "ProviderNoProvidersError" }).code).toBe("model_unavailable");
    expect(nativeFailure({ name: "APIError", data: { message: "Bearer secret prompt" } })).toEqual({
      code: "execution_failed", message: "The agent execution failed.",
    });
  });
});
describe("native requests are not cut by Bun's default fetch timeout", () => {
  test("nativeRequestInit disables the 300 s default and keeps the caller's fields", () => {
    const signal = new AbortController().signal;
    expect(nativeRequestInit({ method: "POST", signal })).toEqual({ method: "POST", signal, timeout: false });
  });

  test("prompt-style POST and the event stream both reach fetch with timeout: false", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      if (new URL(request.url).pathname === "/event") {
        return new Response("data: {\"type\":\"server.connected\",\"properties\":{}}\n\n", { headers: { "content-type": "text/event-stream" } });
      }
      return Response.json({ ok: true });
    } });
    const spy = spyOn(globalThis, "fetch");
    try {
      const client = new OpenCodeClient(new URL(`http://127.0.0.1:${server.port}`), "/w", { username: "u", password: "p" });
      await client.json("POST", "/session/s/message", { parts: [] }, 0);
      const stream = new AbortController();
      for await (const event of client.events(stream.signal)) { expect(event.type).toBe("server.connected"); break; }
      stream.abort();
      const inits = spy.mock.calls.map((call) => call[1] as { timeout?: unknown } | undefined);
      expect(inits.length).toBeGreaterThanOrEqual(2);
      for (const init of inits) expect(init?.timeout).toBe(false);
    } finally {
      spy.mockRestore();
      server.stop(true);
    }
  });
});
