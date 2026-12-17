// SPDX-License-Identifier: Apache-2.0
/**
 * The Runtime API documents generated from `RUNTIME_ROUTES` (src/runtime-routes.ts): an OpenAPI 3.1
 * document and a Markdown API list. Every JSON body a route names must be a registered descriptor,
 * so it is also a component here, a JSON Schema and a Pydantic model.
 */
import { readFileSync } from "node:fs";
import { z } from "zod";

import { RuntimeLrmProblemSchema } from "../src/runtime-lrm.ts";
import { RuntimeAgentEventSchema, RuntimeTurnFinishedEventSchema } from "../src/runtime-api.ts";
import { RuntimeInstanceEventSchema } from "../src/runtime-events.ts";
import { RuntimeProblemSchema, RUNTIME_PROBLEMS } from "../src/runtime-problem.ts";
import { RUNTIME_PATH_PARAMS, RUNTIME_ROUTES, routeErrors } from "../src/runtime-routes.ts";

/**
 * The Runtime's release version: what `GET /v1/info` reports as `version`. Bumping it in runtime-service/package.json
 * therefore needs `pnpm contracts:gen`; `gen:check` reports a missed regeneration.
 */
const RELEASE_VERSION = JSON.parse(readFileSync(new URL("../../../runtime-service/package.json", import.meta.url), "utf8")).version;

/** Response headers the Runtime sends; routes refer to them by name. */
const HEADERS = {
  RetryAfter: { description: "Sent only with `thread_deletion_pending`: seconds to wait before repeating the DELETE.",
    schema: { type: "integer", minimum: 0 } },
  RateLimitRetryAfter: { description: "Seconds to wait before retrying a Runtime `rate_limited` response. Not sent for LRM upstream errors.",
    schema: { type: "integer", minimum: 1 } },
  CacheControl: { description: "Always `no-store`: `/v1/lrm/*` responses are never cached.", schema: { type: "string", const: "no-store" } },
  ContentDisposition: { description: "`attachment` with an ASCII fallback `filename` and the UTF-8 `filename*`.", schema: { type: "string" } },
};
const headerRef = (name) => ({ $ref: `#/components/headers/${name}` });

const RAW = {
  bytes: { media: "application/octet-stream", label: "bytes" },
  tar: { media: "application/x-tar", label: "tar archive" },
  sse: { media: "text/event-stream", label: "SSE stream" },
};

function jsonSchema(schema, io) {
  const { $schema: _ignored, ...json } = z.toJSONSchema(schema, { target: "draft-2020-12", io });
  return json;
}

/** A schema as an OpenAPI component: its document-relative `$ref`s now point inside the component. */
function component(schema, title, io) {
  const base = `#/components/schemas/${title}`;
  const rebase = (value) => {
    if (Array.isArray(value)) return value.map(rebase);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, key === "$ref" && typeof item === "string" && item.startsWith("#") ? base + item.slice(1) : rebase(item)]));
  };
  return rebase(jsonSchema(schema, io));
}

/** The component name of each registered schema; a route body outside the registry is an error. */
function componentNames(descriptors) {
  const names = new Map(descriptors.map((d) => [d.schema, d.title]));
  for (const [id, route] of Object.entries(RUNTIME_ROUTES)) {
    for (const body of [route.request, route.response]) {
      if (body && typeof body === "object" && !names.has(body)) {
        throw new Error(`route ${id}: its body schema is not a registered descriptor`);
      }
    }
  }
  return names;
}

function queryParameters(query) {
  if (!query) return [];
  const json = jsonSchema(query, "input");
  return Object.entries(json.properties ?? {}).map(([name, schema]) => ({
    name, in: "query", required: (json.required ?? []).includes(name), schema,
  }));
}

function pathParameters(path) {
  return [...path.matchAll(/\{([a-z_]+)\}/g)].map(([, name]) => {
    const schema = RUNTIME_PATH_PARAMS[name];
    if (!schema) throw new Error(`${path}: no schema for path parameter ${name}`);
    // Documentation only: the registry keeps a plain string so other workspaces answer 404 as before.
    const documented = name === "workspace_id"
      ? { type: "string", enum: ["default"], description: "This version serves only the workspace `default`." }
      : jsonSchema(schema, "input");
    return { name, in: "path", required: true, schema: documented };
  });
}

function headerParameters(headers) {
  return headers.map((name) => name === "Idempotency-Key"
    ? { name, in: "header", required: true, schema: { type: "string", minLength: 1, maxLength: 256 },
      description: "Must not be blank. A replay with the same request returns the first result; a different request is 409 idempotency_mismatch." }
    : { name, in: "header", required: false, schema: { type: "string", pattern: "^(0|[1-9][0-9]*)$" },
      description: "The last event id received; the stream resumes after it. A value outside this pattern or the replay window is 410 replay_unavailable." });
}

/** The SSE stream of each route that has one: what its events' `data` is. */
const SSE = {
  "events.stream": { description: "Each event's `data` is a RuntimeInstanceEvent `{seq, type, boot_id, workspace_id, occurred_at, data}`; " +
    "its SSE `id` is `seq`. A comment line is sent every 15 seconds, and the stream stays open until the client closes it.",
  schemas: ["RuntimeInstanceEvent"] },
  default: { description: "Each event's `data` is a RuntimeAgentEvent, except the last: `turn.finished`, " +
    "RuntimeTurnFinishedEvent `{type, turn: RuntimeTurn, final_message_id}`, after which the server closes the stream.",
  schemas: ["RuntimeAgentEvent", "RuntimeTurnFinishedEvent"] },
};

function content(body, names, id) {
  if (body === null) return undefined;
  if (typeof body === "string") {
    const raw = RAW[body];
    const sse = SSE[id] ?? SSE.default;
    const schema = body === "sse"
      ? { type: "string", description: sse.description,
        "x-event-schema": { oneOf: sse.schemas.map((name) => ({ $ref: `#/components/schemas/${name}` })) } }
      : { type: "string", contentMediaType: raw.media };
    return { [raw.media]: { schema } };
  }
  return { "application/json": { schema: { $ref: `#/components/schemas/${names.get(body)}` } } };
}

/** The shared Problem schema narrowed to the codes (and so the status) this response can carry. */
function problemSchema(problem, codes, status) {
  return { allOf: [{ $ref: `#/components/schemas/${problem}` },
    { properties: { type: { enum: codes.map((code) => `urn:superclaw:${code}`) }, status: { const: status } } }] };
}

function problemResponses(route, id) {
  const byStatus = new Map();
  // 405 is not listed: it answers any other method on the path, with `Allow`, and is described in the document.
  for (const code of routeErrors(route).filter((code) => code !== "method_not_allowed")) {
    const { status } = RUNTIME_PROBLEMS[code];
    byStatus.set(status, [...(byStatus.get(status) ?? []), code]);
  }
  const problem = route.forward === "lrm" ? "RuntimeLrmProblem" : "RuntimeProblem";
  // An LRM route also passes the LRM's own codes through with their status (e.g. 503 `storage_unavailable`), so only
  // the Runtime's own routes are narrowed to the codes they list.
  const schema = (codes, status) => route.forward === "lrm"
    ? { $ref: `#/components/schemas/${problem}` } : problemSchema(problem, codes, status);
  const responses = Object.fromEntries([...byStatus].sort(([a], [b]) => a - b).map(([status, codes]) => [String(status), {
    description: codes.map((code) => `\`${code}\``).join(", ") + (route.forward === "lrm" ? ", or an LRM code with this status" : ""),
    content: { "application/problem+json": { schema: schema(codes, status) } },
  }]));
  if (route.forward === "lrm") {
    // The LRM's invalid_request for a management body is 422, beside the Runtime's own 400.
    if (route.request !== null) {
      responses["422"] = { description: "`invalid_request` from the LRM: the management body is invalid.",
        content: { "application/problem+json": { schema: { $ref: "#/components/schemas/RuntimeLrmProblem" } } } };
    }
    responses.default = { description: `An LRM management error, with the LRM's code and status (${id}).`,
      content: { "application/problem+json": { schema: { $ref: "#/components/schemas/RuntimeLrmProblem" } } } };
  }
  return responses;
}

const pascal = (text) => text.split(/[^A-Za-z0-9]+/).filter(Boolean).map((word) => word[0].toUpperCase() + word.slice(1)).join("");

/**
 * A JSON body whose fields are all optional may be omitted; the Runtime then reads it as `{}`. An LRM route forwards
 * its body unread, so the LRM, not this rule, decides.
 */
const optionalBody = (route) => route.forward !== "lrm" && typeof route.request === "object" && route.request !== null &&
  route.request.safeParse({}).success;

/**
 * A union whose members are objects sharing a constant string property, with a different value in each, is a tagged
 * union: name each member as a component and say so with `oneOf` and a `discriminator`, which inline members cannot carry.
 * A member may itself be a union of objects that share the tag's value and differ by another tag; it becomes one
 * component, tagged in turn.
 */
function tagUnions(node, title, schemas, hint = "") {
  if (Array.isArray(node)) { node.forEach((item) => tagUnions(item, title, schemas, hint)); return; }
  if (!node || typeof node !== "object") return;
  const members = node.anyOf;
  const objects = (member) => member?.type === "object" && member.properties ? [member]
    : Array.isArray(member?.anyOf) && member.anyOf.every((option) => option?.type === "object" && option.properties) ? member.anyOf : [];
  const tagOf = (member, key) => {
    const values = new Set(objects(member).map((option) => option.properties[key]?.const));
    const [value] = values;
    return values.size === 1 && typeof value === "string" ? value : undefined;
  };
  const tags = Array.isArray(members) && members.length > 1
    ? Object.keys(objects(members[0])[0]?.properties ?? {}).filter((key) => members.every((m) => tagOf(m, key) !== undefined) &&
      new Set(members.map((m) => tagOf(m, key))).size === members.length) : [];
  if (tags.length) {
    const [key] = tags;
    const values = members.map((m) => tagOf(m, key));
    const names = values.map((value) => `${title}${hint}${pascal(value)}`);
    if (new Set(names).size !== names.length || names.some((name) => name in schemas)) throw new Error(`${title}: union member names collide`);
    members.forEach((member, index) => {
      schemas[names[index]] = member;
      if (member.anyOf) tagUnions(member, names[index], schemas);
    });
    node.oneOf = names.map((name) => ({ $ref: `#/components/schemas/${name}` }));
    node.discriminator = { propertyName: key,
      mapping: Object.fromEntries(values.map((value, index) => [value, `#/components/schemas/${names[index]}`])) };
    delete node.anyOf;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "properties") {
      for (const [name, child] of Object.entries(value)) tagUnions(child, title, schemas, pascal(name).replace(/s$/, ""));
    } else tagUnions(value, title, schemas, hint);
  }
}

export function runtimeOpenApi(descriptors) {
  const names = componentNames(descriptors);
  const used = new Set(["RuntimeProblem", "RuntimeLrmProblem", "RuntimeAgentEvent", "RuntimeTurnFinishedEvent", "RuntimeInstanceEvent"]);
  const io = new Map([[RuntimeProblemSchema, "output"], [RuntimeLrmProblemSchema, "output"], [RuntimeAgentEventSchema, "output"],
    [RuntimeTurnFinishedEventSchema, "output"], [RuntimeInstanceEventSchema, "output"]]);
  const paths = {};
  for (const [id, route] of Object.entries(RUNTIME_ROUTES)) {
    for (const [body, mode] of [[route.request, "input"], [route.response, "output"]]) {
      if (body && typeof body === "object") { used.add(names.get(body)); io.set(body, mode); }
    }
    const success = Object.fromEntries(route.status.map((status) => [String(status), {
      description: id === "readiness.get" && status === 503
        ? "Startup not ready or failed; read stages in the JSON body." : route.response === null ? "No body." : "Success.",
      ...(route.response === null ? {} : { content: content(route.response, names, id) }),
    }]));
    const problems = problemResponses(route, id);
    const operation = {
      operationId: id,
      summary: route.summary,
      tags: [id.split(".")[0]],
      security: [{ bearer: [] }],
      parameters: [...pathParameters(route.path), ...queryParameters(route.query), ...headerParameters(route.headers)],
      ...(route.request === null ? {} : { requestBody: { required: !optionalBody(route), content: content(route.request, names) } }),
      responses: Object.fromEntries(Object.entries({ ...problems, ...success }).map(([status, response]) => [status,
        success[status] && problems[status] ? {
          ...response, description: `${response.description} Or ${problems[status].description}.`,
          content: { ...problems[status].content, ...response.content },
        } : response])),
      "x-before-ready": route.beforeReady,
    };
    if (!operation.parameters.length) delete operation.parameters;
    for (const [status, response] of Object.entries(operation.responses)) {
      const headers = {
        ...(route.forward === "lrm" ? { "Cache-Control": headerRef("CacheControl") } : {}),
        ...(route.errors.includes("thread_deletion_pending") && status === "503" ? { "Retry-After": headerRef("RetryAfter") } : {}),
        ...(status === "429" ? { "Retry-After": headerRef("RateLimitRetryAfter") } : {}),
        ...((id === "files.download" || id === "files.archive") && status === "200" ? { "Content-Disposition": headerRef("ContentDisposition") } : {}),
      };
      if (Object.keys(headers).length) response.headers = headers;
    }
    (paths[route.path] ??= {})[route.method.toLowerCase()] = operation;
  }
  const schemas = Object.fromEntries(descriptors.filter((d) => used.has(d.title))
    .map((d) => [d.title, component(d.schema, d.title, io.get(d.schema) ?? "output")]));
  for (const [title, schema] of Object.entries({ ...schemas })) tagUnions(schema, title, schemas);
  return {
    openapi: "3.1.0",
    info: { title: "SuperClaw Runtime API", version: RELEASE_VERSION,
      description: "Contract state: provisional, so any release may change fields. A path that exists with another " +
        "method answers 405 `method_not_allowed` with an `Allow` header; operations do not list it.",
      license: { name: "Apache-2.0", identifier: "Apache-2.0" }, "x-contract-state": "provisional" },
    servers: [{ url: "{instance_url}", description: "The Runtime URL of one instance (one URL, one instance).",
      variables: { instance_url: { default: "http://127.0.0.1:18080" } } }],
    security: [{ bearer: [] }],
    paths,
    components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } }, headers: HEADERS, schemas },
  };
}

const cell = (text) => String(text).replace(/\|/g, "\\|");

function bodyLabel(body, names) {
  if (body === null) return "—";
  if (typeof body === "string") return RAW[body].label;
  return `\`${names.get(body)}\``;
}

function queryLabel(query) {
  if (!query) return "—";
  const json = jsonSchema(query, "input");
  return Object.keys(json.properties ?? {}).map((name) => `\`${name}\`${(json.required ?? []).includes(name) ? "" : "?"}`).join(", ");
}

export function runtimeApiMarkdown(descriptors) {
  const names = componentNames(descriptors);
  const lines = [
    "<!-- @generated by shared/contracts/scripts/gen.mjs from RUNTIME_ROUTES — DO NOT EDIT. -->",
    "",
    "# SuperClaw Runtime API",
    "",
    "Contract state: provisional. The OpenAPI document is `generated/openapi/runtime.openapi.json`; schemas are in",
    "`generated/json-schema/` under the names below.",
    "",
    "- Every route needs `Authorization: Bearer <service token>`. Caller identity headers (`x-user-id`, `x-userid`) are refused.",
    "- Business errors are RFC 9457 Problem Details (`application/problem+json`, `RuntimeProblem`) with a `request_id`.",
    "- `GET /v1/readiness` is the sole startup readiness signal: 200 when ready, 503 otherwise, both with the same JSON body.",
    "  Its 503 is a stage report, not a Problem. Read `stages` even on 503; stage count depends on deployment.",
    "  It stays ready within a boot and says nothing about admission. Verify that gateways preserve 503 bodies.",
    "- Until readiness returns 200, routes not marked *before ready* return 503 `not_ready`.",
    "- `GET /v1/status`: admit turns only when `accepting_turns` is true; `model_settings.state` shows application state;",
    "  `services` is diagnostic. `reason` priority: startup, LRM, reload, model settings unavailable, applying, agent unavailable.",
    "  `reason` is not a health flag: it can be non-null while `accepting_turns` is true (e.g. `model_settings_applying`: turns are queued).",
    "- `GET /v1/info`: `version` is release SemVer, `agent_version` is the pinned OpenCode commit, `agent_build`",
    "  identifies the OpenCode build (public version plus SuperClaw build-input digest), and",
    "  `pro_version` is the packaged profile version. There is no separate contract version: the `/v1` path and the",
    "  `version` major carry compatibility once `contract` is `stable` (M2); while `provisional`, any release may change",
    "  fields. A changed `boot_id` means restart; discard cached instance state.",
    "- `GET /v1/agent/reload` returns only this boot's latest operation (same as status.agent_reload), or JSON null.",
    "  Old operations cannot be queried after restart; treat their result as unknown and resubmit if needed.",
    "  A future per-ID lookup would be a new `/v1/agent/reloads/{id}` route, not a change to this route.",
    "- `POST /v1/agent/reload`: omitted mode defaults to `when_idle`. After timeout/disconnect, read GET first;",
    "  a repeat with the same mode while `waiting` reuses the ID; otherwise 409 `reload_busy` during an operation.",
    "  `immediate` cancels accepted turns: SSE emits `approval.expired` for pending approvals (if any), then",
    "  `turn.finished` with `turn.status=cancelled` (as with user cancellation).",
    "  A `failed` result is best-effort: Runtime immediately exits with the shared service-fault code 3,",
    "  also used for agent crashes. On disconnection, check boot_id when reachable: if unchanged, query GET;",
    "  if changed, the old result is unknown. Await readiness 200 before resubmitting if needed.",
    "- `GET /v1/events` streams the instance's state changes (this version: schedules, their threads, and the turns and approvals",
    "  of scheduled runs). Subscribe first, then read state (`GET /v1/status`, the schedules), then apply the events received after",
    "  subscribing in order: each carries the complete object, so applying one older than your read is harmless. Resume with",
    "  `Last-Event-ID`, which survives a restart; outside the replay window it is 410 `replay_unavailable`: subscribe again without",
    "  it and read state anew. Ignore event types you do not know; types are only ever added.",
    `- A JSON body whose fields are all optional (${Object.values(RUNTIME_ROUTES).filter(optionalBody)
      .map((route) => `\`${route.method} ${route.path}\``).join(", ")}) may be omitted; it then means \`{}\`.`,
    "- A query parameter may appear at most once; `?` marks an optional one. Unknown query parameters and body fields are refused.",
    "- A path that exists with another method returns 405 `method_not_allowed` with `Allow`.",
    "- Every route can return `invalid_request`, `unauthorized`, `method_not_allowed` and `internal`; a route with a path",
    "  parameter also `not_found` (Phase 1 serves only workspace `default`), and a route not before ready also `not_ready`.",
    "  The table lists each route's other codes.",
    "",
    "## Routes",
    "",
    "| Operation | Method | Path | Summary | Query | Request | Status | Response | Other errors |",
    "|---|---|---|---|---|---|---|---|---|",
  ];
  for (const [id, route] of Object.entries(RUNTIME_ROUTES)) {
    const notes = [route.beforeReady ? "*before ready*" : "", ...route.headers.map((h) => `header \`${h}\``)].filter(Boolean);
    const common = new Set(routeErrors({ ...route, errors: [] }));
    const own = route.errors.filter((code) => !common.has(code)).map((code) => `\`${code}\``);
    const errors = [...own, ...(route.forward === "lrm" ? ["LRM management errors"] : [])].join(", ") || "—";
    lines.push(`| \`${id}\` | ${route.method} | \`${route.path}\` | ${cell([route.summary, ...notes].join(" "))} | ` +
      `${queryLabel(route.query)} | ${bodyLabel(route.request, names)} | ${route.status.join(", ")} | ` +
      `${bodyLabel(route.response, names)} | ${errors} |`);
  }
  lines.push("", "## Error codes", "", "| Code | Status | Meaning |", "|---|---|---|");
  for (const [code, { status, description }] of Object.entries(RUNTIME_PROBLEMS)) {
    lines.push(`| \`${code}\` | ${status} | ${cell(description)} |`);
  }
  lines.push("", "`/v1/lrm/*` routes forward to the instance LRM. Its business errors keep the LRM's code and status",
    "(`RuntimeLrmProblem`), for example `model_probe_failed` or `key_managed_by_deployment`. `invalid_request` is the one",
    "code both use: there it is 422 when the LRM rejects a management body, besides the Runtime's own 400.", "");
  return lines.join("\n");
}
