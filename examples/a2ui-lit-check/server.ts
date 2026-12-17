// SPDX-License-Identifier: Apache-2.0
// Optional localhost compatibility page. Credentials exist only in this host proxy.
const port = Number(process.env.SUPERCLAW_A2UI_CHECK_PORT ?? "18082");
const runtimePort = Number(process.env.SUPERCLAW_DEMO_RUNTIME_PORT ?? "18080");
if (![port, runtimePort].every((value) => Number.isInteger(value) && value > 0 && value <= 65535) || port === runtimePort) {
  throw new Error("The check and Runtime ports must be distinct valid TCP ports");
}
const token = process.env.SUPERCLAW_DEMO_TOKEN ?? "demo-only-token";
const workspacePath = process.env.SUPERCLAW_A2UI_IMAGE_PATH ?? "images/example.png";
for (const name of ["NO_PROXY", "no_proxy"]) {
  process.env[name] = [process.env[name], "127.0.0.1", "localhost"].filter(Boolean).join(",");
}
const build = await Bun.build({ entrypoints: [new URL("./check.ts", import.meta.url).pathname], target: "browser" });
if (!build.success) throw new Error("A2UI browser build failed", { cause: build.logs });
const bundle = await build.outputs[0].text();
const html = await Bun.file(new URL("./index.html", import.meta.url)).text();
// A deterministic HTTP image keeps official-catalog compatibility independent of Internet availability.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAGAAAABACAIAAABqVuVZAAAAeklEQVR4nO3QMQ0AIADAMEQgGzkIxAEPBzuaTMDSMdfWpfH9IB4gQIAAAQoHCBAgQIDCAQIECBCgcIAAAQIEKBwgQIAAAQoHCBAgQIDCAQIECBCgcIAAAQIEKBwgQIAAAQoHCBAgQIDCAQIECBCgcIAAAQIEKBwgQG8dw5Dh0i0IqXoAAAAASUVORK5CYII=", "base64");
const upstream = `http://127.0.0.1:${runtimePort}`;
const origin = `http://127.0.0.1:${port}`;
const server = Bun.serve({ hostname: "127.0.0.1", port, async fetch(request) {
  const url = new URL(request.url);
  if (url.origin !== origin || request.headers.get("sec-fetch-site") === "cross-site" ||
      (request.headers.has("origin") && request.headers.get("origin") !== origin)) return new Response("Forbidden", { status: 403 });
  if (request.method !== "GET") return new Response("Not found", { status: 404 });
  const headers = (type: string) => ({ "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  if (url.pathname === "/") return new Response(html, { headers: headers("text/html; charset=utf-8") });
  if (url.pathname === "/check.js") return new Response(bundle, { headers: headers("text/javascript; charset=utf-8") });
  if (url.pathname === "/fixture.png") return new Response(png, { headers: headers("image/png") });
  if (url.pathname === "/favicon.ico") return new Response(null, { status: 204 });
  if (url.pathname === "/config.json") return Response.json({ workspace_path: workspacePath }, { headers: headers("application/json") });
  if (url.pathname === "/v1/workspaces/default/files/content") {
    try {
      const response = await fetch(upstream + url.pathname + url.search, {
        headers: { authorization: `Bearer ${token}` }, redirect: "manual", signal: request.signal,
      });
      return new Response(response.body, { status: response.status, headers: headers("application/octet-stream") });
    } catch { return new Response("Runtime unavailable", { status: 502 }); }
  }
  return new Response("Not found", { status: 404 });
} });
console.log(`A2UI official-renderer check: ${origin}/ (host-only, not shipped in the image)`);
process.on("SIGINT", () => server.stop(true));
process.on("SIGTERM", () => server.stop(true));
