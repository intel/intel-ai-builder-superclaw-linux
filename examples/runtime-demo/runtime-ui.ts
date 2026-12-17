// SPDX-License-Identifier: Apache-2.0
// Host-only demo UI: browser -> localhost proxy -> authenticated Runtime.

const token = process.env.SUPERCLAW_DEMO_TOKEN ?? "demo-only-token";
for (const name of ["NO_PROXY", "no_proxy"]) {
  process.env[name] = [process.env[name], "127.0.0.1", "localhost"].filter(Boolean).join(",");
}
function fail(message: string): never {
  console.error(`Error: ${message}`);
  process.exit(1);
}
const uiPort = Number(process.env.SUPERCLAW_DEMO_UI_PORT ?? "18081");
const runtimePort = Number(process.env.SUPERCLAW_DEMO_RUNTIME_PORT ?? "18080");
const vlogMediaPort = process.env.SUPERCLAW_DEMO_VLOG_MEDIA_PORT;
if (![uiPort, runtimePort].every((port) => Number.isInteger(port) && port > 0 && port <= 65535) ||
    uiPort === runtimePort) {
  fail("SUPERCLAW_DEMO_UI_PORT and SUPERCLAW_DEMO_RUNTIME_PORT must be distinct valid TCP ports");
}
if (vlogMediaPort !== undefined && (!/^[1-9]\d{0,4}$/.test(vlogMediaPort) || Number(vlogMediaPort) > 65535)) {
  fail("SUPERCLAW_DEMO_VLOG_MEDIA_PORT must be a valid TCP port");
}
for (const name of ["runtime-ui.html", "runtime-trajectory.html"]) {
  if (!await Bun.file(new URL(`./${name}`, import.meta.url)).exists()) {
    fail(`${name} is missing; keep it in the same directory as runtime-ui.ts.`);
  }
}
const upstream = `http://127.0.0.1:${runtimePort}`;
const lrm = upstream + "/v1/lrm";
const providerPath = /^\/cloud\/providers\/[a-z0-9][a-z0-9_-]{0,63}$/;
const modelsPath = /^\/cloud\/providers\/[a-z0-9][a-z0-9_-]{0,63}\/models$/;
const lrmReadPaths = new Set(["/local", "/local/models", "/cloud/catalog", "/cloud/providers", "/model-settings"]);
const lrmWritePaths = new Map([["/model-settings", "PATCH"]]);
const localWriteMethods = new Set(["PUT", "DELETE"]);
// Per-turn attachment limit the page enforces. A copy of the contract's turns.attachments_max, kept here so this
// UI has no dependencies beyond Bun; runtime-ui-lrm.test.ts checks it against the contract limit table.
const attachmentsMax = 10;
const tokenSource = process.env.SUPERCLAW_DEMO_TOKEN === undefined
  ? "the built-in demo token (accepted only when the Runtime runs with SUPERCLAW_AUTH_MODE=mock)"
  : "SUPERCLAW_DEMO_TOKEN";
console.log(`Checking Runtime at ${upstream} with the token from ${tokenSource}`);
const response = await fetch(upstream + "/v1/status", {
  headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(2000),
}).catch(() => fail(`cannot reach the Runtime at ${upstream}. Check that the container is running and has finished ` +
  "starting (docker ps, docker logs) and that its port is published on 127.0.0.1 (for example " +
  "-p 127.0.0.1:18080:8080); if the host port differs, set SUPERCLAW_DEMO_RUNTIME_PORT."));
if (response.status === 401) {
  fail("the Runtime rejected the token (HTTP 401). In token mode set SUPERCLAW_DEMO_TOKEN to the container's " +
    "SUPERCLAW_CONTAINER_TOKEN; with SUPERCLAW_AUTH_MODE=mock any token is accepted.");
}
if (!response.ok) fail(`Runtime status returned HTTP ${response.status}`);
const runtimeStatus = await response.json().catch(() => null) as
  { startup?: string; accepting_turns?: boolean; reason?: string | null } | null;
console.log(`Runtime: startup=${runtimeStatus?.startup}, accepting_turns=${runtimeStatus?.accepting_turns}` +
  (runtimeStatus?.reason ? `, reason=${runtimeStatus.reason}` : ""));
if (runtimeStatus?.startup === "failed") {
  console.warn("Warning: the Runtime failed to start, so the UI cannot send messages. Read `docker logs <container>` " +
    "(look for runtime.startup_stages), fix the cause and recreate the container.");
} else if (runtimeStatus?.accepting_turns === false) {
  console.warn("Warning: the Runtime is not accepting turns yet. The page opens anyway and shows the reason; " +
    "wait for startup or check `docker logs`, then reload.");
} else if (runtimeStatus?.startup === "ready") {
  // Best effort: the page works without this, it only tells the user whether a message can be sent.
  const settings = await fetch(lrm + "/model-settings", { headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(2000) }).then((reply) => reply.json()).catch(() => null) as
    { aliases?: { alias: string; status: string }[] } | null;
  if (Array.isArray(settings?.aliases)) {
    const ready = settings.aliases.filter((item) => item.status === "ready").map((item) => item.alias);
    if (ready.length) console.log(`Model aliases ready: ${ready.join(", ")}`);
    else console.warn("Warning: no model alias is ready, so messages cannot be sent yet. Open \"Model settings\" in the page " +
      "to add a cloud provider and save a model, or configure the upstreams through /v1/lrm (see the user guide).");
  }
}
try {
  Bun.serve({ hostname: "127.0.0.1", port: uiPort, fetch: () => new Response() }).stop(true);
} catch {
  fail(`UI port ${uiPort} is already in use (an earlier UI may still be running). Stop it or set SUPERCLAW_DEMO_UI_PORT.`);
}

const html = await Bun.file(new URL("./runtime-ui.html", import.meta.url)).text();
const trajectoryHtml = await Bun.file(new URL("./runtime-trajectory.html", import.meta.url)).text();
const server = Bun.serve({ hostname: "127.0.0.1", port: uiPort, fetch(request, listener) {
  const url = new URL(request.url);
  const origin = `http://127.0.0.1:${uiPort}`;
  if (url.origin !== origin || (request.headers.get("origin") && request.headers.get("origin") !== origin) ||
      request.headers.get("sec-fetch-site") === "cross-site") return new Response("Forbidden", { status: 403 });
  if (url.pathname === "/" && request.method === "GET") {
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }
  if (url.pathname === "/runtime-trajectory.html" && request.method === "GET") {
    return new Response(trajectoryHtml, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }
  if (url.pathname === "/demo/config" && request.method === "GET") {
    return Response.json({ token: "", attachments_max: attachmentsMax,
      ...(vlogMediaPort === undefined ? {} : { vlog_media_origin: `http://127.0.0.1:${vlogMediaPort}` }) },
      { headers: { "cache-control": "no-store" } });
  }
  if (url.pathname.startsWith("/demo/lrm/")) {
    const path = url.pathname.slice("/demo/lrm".length);
    const allowed = !url.search && (request.method === "GET" && (lrmReadPaths.has(path) || modelsPath.test(path)) ||
      request.method === "PUT" && providerPath.test(path) || lrmWritePaths.get(path) === request.method ||
      path === "/local" && localWriteMethods.has(request.method));
    if (!allowed) return new Response("Not found", { status: 404 });
    return (async () => {
      let body: Uint8Array<ArrayBuffer> | undefined;
      if (request.method === "PUT" || request.method === "PATCH") {
        if (!request.headers.get("content-type")?.startsWith("application/json")) return new Response("JSON required", { status: 415 });
        const reader = request.body?.getReader();
        if (!reader) return new Response("JSON required", { status: 400 });
        const chunks: Uint8Array[] = [];
        let size = 0;
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 8192) { await reader.cancel(); return new Response("Request too large", { status: 413 }); }
          chunks.push(value);
        }
        body = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
      }
      const headers = new Headers(body ? { "content-type": "application/json" } : undefined);
      headers.set("authorization", "Bearer " + token);
      const response = await fetch(lrm + path, { method: request.method, body, headers,
        redirect: "manual", signal: request.signal });
      const retryAfter = response.status === 429 ? response.headers.get("retry-after") : null;
      return new Response(response.body, { status: response.status, headers: {
        "content-type": response.headers.get("content-type") ?? "application/json",
        "cache-control": "no-store", "x-content-type-options": "nosniff",
        ...(retryAfter === null ? {} : { "retry-after": retryAfter }),
      } });
    })().catch(() => new Response("Runtime model management unavailable", { status: 502 }));
  }
  if (!url.pathname.startsWith("/v1/")) return new Response("Not found", { status: 404 });
  if (typeof listener.timeout === "function" && /^\/v1\/workspaces\/default\/(turns\/[^/]+\/events|files|extensions\/skills\/[^/]+$)/.test(url.pathname)) listener.timeout(request, 0);
  const headers = new Headers(request.headers);
  for (const name of ["host", "cookie", "origin", "connection"]) headers.delete(name);
  headers.set("authorization", `Bearer ${token}`);
  return fetch(upstream + url.pathname + url.search, {
    method: request.method, headers, body: request.body, redirect: "manual", signal: request.signal,
  }).then((response) => {
    if (!/^\/v1\/workspaces\/default\/turns\/[^/]+\/trace$/.test(url.pathname)) return response;
    const safeHeaders = new Headers(response.headers);
    safeHeaders.set("cache-control", "no-store");
    return new Response(response.body, { status: response.status, headers: safeHeaders });
  }).catch(() => new Response("Runtime unavailable", { status: 502 }));
} });
console.log(`Runtime UI: http://127.0.0.1:${uiPort}/. Ctrl+C stops only the UI.`);
process.on("SIGINT", () => server.stop(true));
process.on("SIGTERM", () => server.stop(true));
