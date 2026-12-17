// SPDX-License-Identifier: Apache-2.0
import { expect, it } from "vitest";
import { z } from "zod";
import { RUNTIME_PROBLEMS } from "./runtime-problem.js";
import { RUNTIME_ROUTES, type RuntimeRoute } from "./runtime-routes.js";
import { EXTENSION_SKILL_LIMITS, RuntimeMcpPageSchema, RuntimeMcpUpdateSchema, RuntimeMcpViewSchema, RuntimeSkillPageSchema } from "./runtime-extensions.js";

it("keeps masked header values out of writes and forbids local MCP and OAuth credentials", () => {
  const remote = { type: "remote", url: "https://example.test/mcp", oauth: false };
  for (const headers of [undefined, {}, { Authorization: "synthetic-secret" }]) {
    expect(RuntimeMcpUpdateSchema.safeParse({ ...remote, headers }).success).toBe(true);
  }
  const credentialUrl = new URL("https://example.test/mcp");
  credentialUrl.username = "user";
  credentialUrl.password = crypto.randomUUID();
  for (const input of [
    { ...remote, headers: { Authorization: null } }, { ...remote, type: "local", command: ["sh"] },
    { ...remote, oauth: { clientSecret: "synthetic-secret" } },
    { ...remote, url: credentialUrl.href },
    { ...remote, headers: { Authorization: "one\r\ntwo" } },
  ]) expect(RuntimeMcpUpdateSchema.safeParse(input).success).toBe(false);
  expect(RuntimeMcpViewSchema.safeParse({ ...remote, name: "remote", headers: { Authorization: null } }).success).toBe(true);
  expect(RuntimeMcpViewSchema.safeParse({ ...remote, name: "remote", headers: { Authorization: "secret" } }).success).toBe(false);
});
it("registers seven workspace extension routes and the approved decimal limits", () => {
  const routes = Object.entries(RUNTIME_ROUTES).filter(([id]) => id.startsWith("extensions."));
  expect(routes).toHaveLength(7);
  expect(routes.every(([, route]) => route.path.startsWith("/v1/workspaces/{workspace_id}/extensions/"))).toBe(true);
  expect(EXTENSION_SKILL_LIMITS).toMatchObject({ file_bytes: 10_000_000, total_bytes: 50_000_000, files: 200 });
  expect(RUNTIME_PROBLEMS.path_reserved.status).toBe(403);
  expect(RUNTIME_PROBLEMS.read_only.status).toBe(403);
});
it("declares a stable remote-only listing query and echoes the listing type in its response", () => {
  const route: RuntimeRoute = RUNTIME_ROUTES["extensions.mcp.list"];
  if (!route.query) throw new Error("Missing MCP listing query schema");
  expect(route.query.parse({})).toEqual({ type: "remote" });
  expect(route.query.parse({ type: "remote" })).toEqual({ type: "remote" });
  expect(z.toJSONSchema(route.query).required ?? []).not.toContain("type");
  for (const type of ["all", "local", "", "REMOTE"]) expect(route.query.safeParse({ type }).success).toBe(false);
  expect(RuntimeMcpPageSchema.safeParse({ type: "remote", items: [], diagnostics: [], next_cursor: null }).success).toBe(true);
  expect(RuntimeMcpPageSchema.safeParse({ items: [], diagnostics: [], next_cursor: null }).success).toBe(false);
  expect(RuntimeMcpPageSchema.safeParse({ type: "all", items: [], diagnostics: [], next_cursor: null }).success).toBe(false);
});
it("declares safe per-entry diagnostics separately from managed listing items", () => {
  const diagnostics = [{ name: "name with spaces", reason: "unsupported_name" }];
  expect(RuntimeMcpPageSchema.safeParse({ type: "remote", items: [], diagnostics, next_cursor: null }).success).toBe(true);
  expect(RuntimeSkillPageSchema.safeParse({ items: [], diagnostics, next_cursor: null }).success).toBe(true);
  expect(RuntimeMcpPageSchema.safeParse({ type: "remote", items: [], next_cursor: null }).success).toBe(false);
  expect(RuntimeSkillPageSchema.safeParse({ items: [], next_cursor: null }).success).toBe(false);
  for (const diagnostic of [
    { name: "bad", reason: "unknown_reason" },
    { name: "bad", reason: "unsupported_configuration", raw: "must-not-appear" },
  ]) expect(RuntimeMcpPageSchema.safeParse({ type: "remote", items: [], diagnostics: [diagnostic], next_cursor: null }).success).toBe(false);
});
