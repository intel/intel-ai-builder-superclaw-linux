// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { RUNTIME_PATH_PARAMS, RUNTIME_ROUTES, routeErrors } from "./runtime-routes";

const routes = Object.entries(RUNTIME_ROUTES);
const hasDeliveryGuide = existsSync(new URL("../../../deploy/userguide/", import.meta.url));

describe("Runtime route registry", () => {
  it("has one route per method and path shape, with a schema for every path parameter", () => {
    const shapes = routes.map(([, route]) => `${route.method} ${route.path.replace(/\{[a-z_]+\}/g, "{}")}`);
    expect(new Set(shapes).size).toBe(shapes.length);
    for (const [, route] of routes) {
      for (const [, name] of route.path.matchAll(/\{([a-z_]+)\}/g)) expect(Object.keys(RUNTIME_PATH_PARAMS)).toContain(name);
    }
  });

  it("requires bearer auth everywhere and answers only readiness, status and info before ready", () => {
    expect(routes.every(([, route]) => route.auth === "bearer")).toBe(true);
    expect(routes.filter(([, route]) => route.beforeReady).map(([, route]) => route.path))
      .toEqual(["/v1/readiness", "/v1/status", "/v1/info"]);
    expect(routeErrors(RUNTIME_ROUTES["readiness.get"])).not.toContain("not_ready");
    expect(routeErrors(RUNTIME_ROUTES["threads.get"])).toEqual(expect.arrayContaining(["unauthorized", "not_ready", "not_found"]));
  });

  it("keeps turns and their sub-resources under the workspace, with no instance-level alias", () => {
    for (const [id, route] of routes) {
      if (/^(threads|turns|approvals|questions|files)\./.test(id)) expect(route.path.startsWith("/v1/workspaces/{workspace_id}/")).toBe(true);
    }
    expect(routes.some(([, route]) => route.path.startsWith("/v1/turns"))).toBe(false);
    expect(RUNTIME_ROUTES["turns.create"].headers).toEqual(["Idempotency-Key"]);
  });

  it("keeps the LRM management allowlist explicit: no apply, edge, usage or credential reads", () => {
    const lrm = routes.filter(([, route]) => route.forward === "lrm").map(([, route]) => `${route.method} ${route.path}`);
    expect(lrm).toHaveLength(13);
    expect(lrm).not.toContain("GET /v1/lrm/model-info");
    expect(routes.filter(([, route]) => route.path.startsWith("/v1/lrm/")).length).toBe(lrm.length);
    expect(lrm.filter((route) => route.includes(" /v1/lrm/local"))).toEqual([
      "GET /v1/lrm/local", "PUT /v1/lrm/local", "DELETE /v1/lrm/local", "GET /v1/lrm/local/models",
    ]);
    expect(lrm.filter((route) => route.endsWith(" /v1/lrm/cloud/catalog"))).toEqual(["GET /v1/lrm/cloud/catalog"]);
    for (const absent of ["POST /v1/lrm/model-settings/apply", "GET /v1/lrm/credentials/{upstream_id}"]) expect(lrm).not.toContain(absent);
    expect(lrm.some((route) => /\/(edge|usage)/.test(route))).toBe(false);
  });
});

describe("generated Runtime API documents", () => {
  it("documents Runtime rate limiting and Retry-After on every route", async () => {
    const { readFileSync } = await import("node:fs");
    const doc = JSON.parse(readFileSync(new URL("../generated/openapi/runtime.openapi.json", import.meta.url), "utf8"));
    for (const [, route] of routes) {
      const response = doc.paths[route.path][route.method.toLowerCase()].responses["429"];
      expect(routeErrors(route)).toContain("rate_limited");
      expect(response.headers["Retry-After"]).toEqual({ $ref: "#/components/headers/RateLimitRetryAfter" });
      const schema = response.content["application/problem+json"].schema;
      if (route.forward === "lrm") {
        expect(schema.$ref).toBe("#/components/schemas/RuntimeLrmProblem");
        expect(doc.components.schemas.RuntimeLrmProblem.properties.type.enum).toEqual(expect.arrayContaining([
          "urn:superclaw:rate_limited", "urn:superclaw:upstream_rate_limited",
        ]));
      } else {
        expect(schema.allOf[1].properties.type.enum).toEqual(["urn:superclaw:rate_limited"]);
      }
    }
  });
  it("documents readiness JSON rather than Problem Details on HTTP 503", async () => {
    const { readFileSync } = await import("node:fs");
    const doc = JSON.parse(readFileSync(new URL("../generated/openapi/runtime.openapi.json", import.meta.url), "utf8"));
    expect(doc.paths["/v1/readiness"].get.responses["503"].content).toEqual({
      "application/json": { schema: { $ref: "#/components/schemas/RuntimeReadiness" } },
    });
  });
  it("does not advertise retryable deletion errors for thread renames", async () => {
    const { readFileSync } = await import("node:fs");
    const doc = JSON.parse(readFileSync(new URL("../generated/openapi/runtime.openapi.json", import.meta.url), "utf8"));
    const route = doc.paths["/v1/workspaces/{workspace_id}/threads/{thread_id}"];
    expect(route.patch.responses["404"]).toBeDefined();
    expect(JSON.stringify(route.patch.responses)).not.toContain("thread_deletion_pending");
    expect(route.patch.responses["503"]?.headers?.["Retry-After"]).toBeUndefined();
    expect(JSON.stringify(route.delete.responses)).toContain("thread_deletion_pending");
  });
  it("describes the headers, tagged unions, server and workspace the Runtime really uses", async () => {
    const { readFileSync } = await import("node:fs");
    const doc = JSON.parse(readFileSync(new URL("../generated/openapi/runtime.openapi.json", import.meta.url), "utf8"));
    const del = doc.paths["/v1/workspaces/{workspace_id}/threads/{thread_id}"].delete;
    expect(del.responses["503"].headers["Retry-After"]).toEqual({ $ref: "#/components/headers/RetryAfter" });
    expect(del.responses["503"].content["application/problem+json"].schema.allOf[1].properties.type.enum)
      .toContain("urn:superclaw:thread_deletion_pending");
    expect(doc.paths["/v1/lrm/local"].get.responses["200"].headers["Cache-Control"]).toBeDefined();
    // The LRM passes its own codes through with the same statuses, e.g. 503 storage_unavailable.
    expect(doc.paths["/v1/lrm/local"].get.responses["503"].content["application/problem+json"].schema)
      .toEqual({ $ref: "#/components/schemas/RuntimeLrmProblem" });
    expect(doc.paths["/v1/workspaces/{workspace_id}/files/download"].get.responses["200"].headers["Content-Disposition"]).toBeDefined();
    expect(Object.values<Record<string, { responses: Record<string, unknown> }>>(doc.paths)
      .flatMap((methods) => Object.values(methods)).filter((operation) => "405" in operation.responses)).toEqual([]);
    expect(doc.components.schemas.RuntimeAgentEvent.discriminator.propertyName).toBe("type");
    expect(doc.components.schemas.RuntimeTracePage.properties.items.items.discriminator.propertyName).toBe("role");
    expect(doc.paths["/v1/agent/reload"].post.requestBody.required).toBe(false);
    expect(doc.paths["/v1/workspaces/{workspace_id}/threads"].post.requestBody.required).toBe(false);
    expect(doc.paths["/v1/workspaces/{workspace_id}/turns"].post.requestBody.required).toBe(true);
    expect(doc.paths["/v1/lrm/cloud/providers/{provider_id}"].put.requestBody.required).toBe(true);
    expect(doc.servers).toHaveLength(1);
    expect(doc.paths["/v1/workspaces/{workspace_id}"].get.parameters[0].schema.enum).toEqual(["default"]);
  });
  it("document the LRM's 422 invalid_request on /v1/lrm routes that take a body", async () => {
    const { readFileSync } = await import("node:fs");
    const doc = JSON.parse(readFileSync(new URL("../generated/openapi/runtime.openapi.json", import.meta.url), "utf8"));
    expect(doc.paths["/v1/lrm/model-settings"].patch.responses["422"].description).toContain("invalid_request");
    expect(doc.paths["/v1/lrm/model-settings"].get.responses["422"]).toBeUndefined();
    const list = readFileSync(new URL("../generated/docs/runtime-api.md", import.meta.url), "utf8");
    expect(list).toContain("there it is 422 when the LRM rejects a management body");
  });
  it.skipIf(!hasDeliveryGuide)("delivers OpenAPI YAML equivalent to the generated JSON", () => {
    const doc = JSON.parse(readFileSync(new URL("../generated/openapi/runtime.openapi.json", import.meta.url), "utf8"));
    const delivered = parseYaml(readFileSync(new URL("../../../deploy/userguide/superclaw_api_spec.yaml", import.meta.url), "utf8"));
    expect(delivered).toEqual(doc);
  });
  it("publishes the raw content, upload and download routes but not preview", () => {
    const doc = JSON.parse(readFileSync(new URL("../generated/openapi/runtime.openapi.json", import.meta.url), "utf8"));
    const base = "/v1/workspaces/{workspace_id}/files";
    expect(doc.paths[`${base}/preview`]).toBeUndefined();
    expect(doc.paths[`${base}/content`].get.operationId).toBe("files.content.get");
    expect(doc.paths[`${base}/content`].get.responses["200"].headers?.["Content-Disposition"]).toBeUndefined();
    expect(doc.paths[`${base}/content`].put.operationId).toBe("files.content.put");
    expect(doc.paths[`${base}/upload`].post.requestBody.content["application/octet-stream"]).toBeDefined();
    expect(doc.paths[`${base}/download`].get.responses["200"].headers["Content-Disposition"]).toBeDefined();
  });
});
