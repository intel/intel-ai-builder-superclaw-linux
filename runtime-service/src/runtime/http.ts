// SPDX-License-Identifier: Apache-2.0
// Dispatches by the route registry RUNTIME_ROUTES (contracts/runtime-routes.ts): every route there has
// exactly one handler here, and its query and JSON body are parsed with the registry's schemas first.
import {
  DEFAULT_LIMIT_TABLE, RUNTIME_LRM_PREFIX, RUNTIME_PROBLEMS, RUNTIME_ROUTES, routeErrors, type LimitId, type RuntimeRoute,
  type RuntimeHistoryPage, type RuntimeProblemCode, type RuntimeReadiness, type RuntimeRouteId, type RuntimeStatus,
  type RuntimeTurnEventGroup,
} from "@superclaw/contracts";
import { version } from "../../package.json";
import { version as proVersion } from "../../../agent-assets/agent-config/pro/package.json";
// Bun bundles this pinned text into runtime-main.js; TypeScript does not type non-module text files.
// @ts-expect-error Bun text loader for the OpenCode build identity file
import agentBuild from "../../../agent-assets/PIN" with { type: "text" };
import { commit as agentCommit } from "../../../agent-assets/opencode-source.json";
import type { AdapterReadiness } from "../adapter/types";
import { errorFields, logger } from "../log";
import { ApprovalError, deletionPending, HistoryError, publicTurn, RuntimeExecution } from "./execution";
import { EventReplayUnavailable } from "./events";
import { QuestionError } from "./questions";
import { EventReplayWindowError } from "./event-log";
import { instanceEventStream } from "./instance-events";
import { publicApproval, publicThread, publicTraceApproval } from "./public";
import type { RuntimeScheduler } from "./scheduler";
import { MEMORY_WORKSPACE_ID, MemoryError } from "./memory-store";
import { ScheduleError } from "./schedule-store";
import { FileError, UPLOAD_BYTES, WorkspaceFiles } from "./files";
import { ExtensionError } from "./extension-storage";
import type { RuntimeExtensions } from "./extensions";
import type { LrmFacade } from "./lrm-facade";
import { LrmError } from "./lrm-error";
import { AdmissionError, ReloadAdmissionError } from "./admission";
import { ReloadError, type RuntimeReload } from "./reload";
import type { RuntimeModelSettings } from "./model-settings";
import { createRuntimeAuthenticator, type RequestAuthenticator } from "./auth";
import { matchRoute } from "./routes";
import { serviceStatusProbe, type ServiceStatusProbe } from "./service-status";
import { RuntimeStore, RuntimeStoreError, type Turn } from "./store";
import { BUILD_METADATA, runtimeVersion } from "./build-info";

const log = logger("runtime");
export const RUNTIME_BUILD_INFO = {
  version: runtimeVersion(version, BUILD_METADATA), agent_version: agentCommit, agent_build: agentBuild.trim(), pro_version: proVersion,
};

type AuthOptions =
  | { token: string; authenticate?: undefined }
  | { authenticate: RequestAuthenticator; token?: undefined };

type Options = AuthOptions & {
  store: RuntimeStore;
  execution: RuntimeExecution;
  userid: string;
  bootId: string;
  rateLimitNow?: () => number;
  adapterInitialized: () => boolean;
  /** Present when the entry supervises LRM: false until LRM is healthy and again after it exits. */
  lrmReady?: () => boolean;
  /** The entry's startup stages; until ready, routes not marked `beforeReady` return 503. */
  startup?: { readonly ready: boolean; snapshot(): RuntimeReadiness };
  agentReadiness: () => Promise<AdapterReadiness>;
  /** The Runtime's admission judgement, when the scheduler shares it; otherwise built from the options above. */
  serviceStatus?: ServiceStatusProbe;
  files?: WorkspaceFiles;
  extensions?: RuntimeExtensions;
  lrm?: Pick<LrmFacade, "forward">;
  modelSettings?: RuntimeModelSettings;
  reload?: RuntimeReload;
  scheduler?: RuntimeScheduler;
  /** Seconds between keep-alive lines on `GET /v1/events`, for tests; the contract's by default. */
  eventKeepaliveMs?: number;
};

/** A Problem a route returned without declaring it in RUNTIME_ROUTES, so the generated API documents miss it. */
export type UndeclaredProblem = { route: string; method: string; code: string };
const undeclaredWatchers = new Set<(problem: UndeclaredProblem) => void>();
/** Observe undeclared Problems, besides the `request.undeclared_problem` log line; returns the unsubscribe. */
export function watchUndeclaredProblems(watcher: (problem: UndeclaredProblem) => void): () => void {
  undeclaredWatchers.add(watcher);
  return () => { undeclaredWatchers.delete(watcher); };
}

/** LRM business codes outside RUNTIME_PROBLEMS pass through `/v1/lrm` routes by contract. */
function declares(route: RuntimeRoute, code: string): boolean {
  if (!(code in RUNTIME_PROBLEMS)) return "forward" in route;
  return routeErrors(route).includes(code as RuntimeProblemCode);
}

const DELETION_RETRY_AFTER_SECONDS = 5;

/** A Runtime Problem; its status is the contract's for the code. */
class HttpError extends Error {
  constructor(readonly code: RuntimeProblemCode, message: string, readonly allow?: string,
    readonly retryAfter?: number, readonly expiredGroups?: RuntimeTurnEventGroup[]) { super(message); }
}

function problem(code: string, status: number, detail: string, requestId: string, expiredGroups?: RuntimeTurnEventGroup[]): Response {
  return Response.json({ type: `urn:superclaw:${code}`, title: code, status, detail, request_id: requestId,
    ...(expiredGroups ? { expired_groups: expiredGroups } : {}) },
    { status, headers: { "content-type": "application/problem+json" } });
}

function failureOf(error: unknown, route?: RuntimeRoute): { code: string; status: number; detail: string } {
  const known = (code: RuntimeProblemCode, detail: string) => ({ code, status: RUNTIME_PROBLEMS[code].status, detail });
  if (error instanceof AdmissionError || error instanceof ReloadAdmissionError || error instanceof ReloadError ||
      error instanceof HttpError || error instanceof ApprovalError || error instanceof QuestionError || error instanceof FileError ||
      error instanceof HistoryError || error instanceof ScheduleError || error instanceof ExtensionError) return known(error.code, error.message);
  if (error instanceof LrmError) return { code: error.code, status: error.status, detail: error.message };
  if (error instanceof RuntimeStoreError) return known(error.code === "thread_deleting" ? "not_found" : error.code, error.message);
  if (route?.path.startsWith("/v1/workspaces/{workspace_id}/files") && error instanceof Error) {
    const errno = (error as NodeJS.ErrnoException).code;
    if (errno === "EACCES" || errno === "EPERM") return known("permission_denied", "Workspace file access denied");
  }
  return known("internal", "Runtime request failed");
}

type Route<K extends RuntimeRouteId> = (typeof RUNTIME_ROUTES)[K];
type Parsed<S> = S extends { parse(value: unknown): infer T } ? T : undefined;
type ParamNames<P extends string> = P extends `${string}{${infer Name}}${infer Rest}` ? Name | ParamNames<Rest> : never;
/** Raises a Problem; the code type is the set a route declares, so an undeclared code fails to compile. */
type Fail<Code extends RuntimeProblemCode> = (code: Code, message: string) => never;
/** The codes `routeErrors` gives a route: every route's, `not_found` with a path parameter, `not_ready` when gated, then its own. */
type RouteCode<K extends RuntimeRouteId> = "invalid_request" | "unauthorized" | "method_not_allowed" | "internal"
  | (Route<K>["path"] extends `${string}{${string}` ? "not_found" : never)
  | (Route<K>["beforeReady"] extends true ? never : "not_ready")
  | Route<K>["errors"][number];
/** What a handler receives: the route's path parameters, its query and JSON body parsed by the registry schemas, and its `fail`. */
type Call<K extends RuntimeRouteId> = {
  req: Request;
  params: Record<ParamNames<Route<K>["path"]>, string>;
  query: Parsed<Route<K>["query"]>;
  body: Parsed<Route<K>["request"]>;
  fail: Fail<RouteCode<K>>;
};
const raise: Fail<RuntimeProblemCode> = (code, message) => { throw new HttpError(code, message); };
type LocalRouteId = { [K in RuntimeRouteId]: Route<K> extends { forward: "lrm" } ? never : K }[RuntimeRouteId];
type Handlers = { [K in LocalRouteId]: (call: Call<K>) => Response | Promise<Response> };

/** Zod's first issue, by field path; never the rejected value. */
function issue(error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }): string {
  const first = error.issues[0];
  return first ? `${first.path.map(String).join(".") || "value"}: ${first.message}` : "invalid";
}

type Schema = { safeParse(value: unknown): { success: true; data: unknown } | { success: false; error: Parameters<typeof issue>[0] } };

function parseQuery(schema: Schema | null, url: URL): unknown {
  if (schema === null) {
    if (url.search) throw new HttpError("invalid_request", "Unexpected query parameters");
    return undefined;
  }
  const keys = [...url.searchParams.keys()];
  if (new Set(keys).size !== keys.length) throw new HttpError("invalid_request", "Duplicate query parameter");
  const parsed = schema.safeParse(Object.fromEntries(url.searchParams));
  if (!parsed.success) throw new HttpError("invalid_request", `Invalid query: ${issue(parsed.error)}`);
  return parsed.data;
}

async function parseBody(schema: Schema, req: Request): Promise<unknown> {
  const text = await req.text();
  // A body whose fields are all optional may be left out: no body is `{}`.
  if (text === "") {
    const omitted = schema.safeParse({});
    if (omitted.success) return omitted.data;
  }
  if (!req.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    throw new HttpError("invalid_request", "Content-Type must be application/json");
  }
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new HttpError("invalid_request", "Invalid JSON body"); }
  if (data === null || typeof data !== "object" || Array.isArray(data)) throw new HttpError("invalid_request", "Expected a JSON object");
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new HttpError("invalid_request", `Invalid body: ${issue(parsed.error)}`);
  return parsed.data;
}

function limit(id: LimitId): number {
  const row = DEFAULT_LIMIT_TABLE.limits.find((entry) => entry.id === id);
  if (!row) throw new Error(`The limit table has no ${id}`);
  return row.value;
}
const ATTACHMENT_BYTES = limit("turns.attachment_bytes");

/** Submission-time check only; the agent may still find a file changed or gone when it reads it. */
async function checkAttachments(files: WorkspaceFiles | undefined, paths: readonly string[],
  fail: Fail<"not_ready" | "path_reserved" | "attachment_not_found" | "attachment_invalid" | "attachment_too_large">): Promise<void> {
  if (!paths.length) return;
  if (!files) return fail("not_ready", "Workspace files are not mounted");
  for (const [index, path] of paths.entries()) {
    const label = `attachments[${index}]`;
    let size: number;
    try { size = (await files.attachment(path)).size; }
    catch (error) {
      if (!(error instanceof FileError)) throw error;
      if (error.code === "path_reserved") fail("path_reserved", "Extension paths cannot be attached");
      if (error.code === "not_found") fail("attachment_not_found", `${label}: file not found`);
      fail("attachment_invalid", `${label}: ${error.message}`);
    }
    if (size > ATTACHMENT_BYTES) fail("attachment_too_large", `${label}: larger than ${ATTACHMENT_BYTES} bytes`);
  }
}

function requiredTurn(store: RuntimeStore, id: string, fail: Fail<"not_found">): Turn {
  const turn = store.getTurn(id);
  if (!turn) return fail("not_found", "Turn not found");
  return turn;
}

/** The `Idempotency-Key` header, which the routes that create something require. */
function idempotencyKey(req: Request, fail: Fail<"invalid_request">): string {
  const key = req.headers.get("idempotency-key");
  if (!key || !key.trim() || key.length > 256) return fail("invalid_request", "Idempotency-Key is required (max 256 characters)");
  return key;
}

/** In-memory bounded replay; durable turn/result queries remain authoritative. `include`: the optional categories the connection asked for. */
function turnEvents(store: RuntimeStore, execution: RuntimeExecution, id: string, include: ReadonlySet<RuntimeTurnEventGroup>, req: Request,
  fail: Fail<"not_found" | "replay_unavailable">): Response {
  const turn = requiredTurn(store, id, fail);
  const last = req.headers.get("last-event-id");
  if (last !== null && !/^(0|[1-9]\d*)$/.test(last)) fail("replay_unavailable", "Event cursor is unavailable");
  const cursor = last === null ? 0 : Number(last);
  if (!Number.isSafeInteger(cursor)) fail("replay_unavailable", "Event cursor is unavailable");
  if (!execution.events.has(id) && turn.status !== "accepted" && turn.status !== "running") {
    fail("replay_unavailable", "Event cursor is unavailable; query the durable turn and result");
  }
  try { execution.events.read(id, cursor, include); }
  catch (error) {
    if (error instanceof EventReplayUnavailable)
      throw new HttpError("replay_unavailable", "Event cursor is unavailable", undefined, undefined, error.expiredGroups);
    throw error;
  }
  const encoder = new TextEncoder();
  let unsubscribe: (() => void) | undefined;
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const close = () => {
        if (closed) return;
        closed = true;
        unsubscribe?.();
        req.signal.removeEventListener("abort", abort);
        controller.close();
      };
      const abort = () => {
        closed = true;
        unsubscribe?.();
        req.signal.removeEventListener("abort", abort);
      };
      req.signal.addEventListener("abort", abort, { once: true });
      // A turn may emit nothing until it finishes, and Bun's fetch, as used by the demo proxy, resolves only with the
      // first body bytes: a comment line, which SSE parsers ignore, gets the response to such clients at once.
      controller.enqueue(encoder.encode(": subscribed\n\n"));
      let position = cursor;
      const check = () => {
        if (closed) return;
        if (!store.getTurn(id)) { close(); return; }
        let batch;
        try { batch = execution.events.read(id, position, include); }
        catch (error) { controller.error(error); abort(); return; }
        for (const event of batch.events) {
          controller.enqueue(encoder.encode(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`));
          position = event.id;
        }
        if (batch.finished) { close(); return; }
        // After a process restart the in-memory terminal event is gone.
        const current = store.getTurn(id) ?? turn;
        if (current.status !== "accepted" && current.status !== "running") close();
      };
      unsubscribe = execution.events.subscribe(id, check);
      check();
    },
    cancel() {
      closed = true;
      unsubscribe?.();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}

const RATE_LIMIT_BURST = limit("api.request_burst");
const RATE_LIMIT_REFILL = limit("api.requests_per_second");

function rateLimit(bucket: "business" | "readiness", now: () => number): () => void {
  // Integer millitokens keep refill and admission exact at millisecond resolution.
  const capacity = RATE_LIMIT_BURST * 1_000;
  let balance = capacity;
  let last = Math.floor(now());
  let throttling: { started: number; lastRejected: number; rejected: number } | undefined;
  return () => {
    const current = Math.floor(now());
    balance = Math.min(capacity, balance + (current - last) * RATE_LIMIT_REFILL);
    last = current;
    if (balance < 1_000) {
      if (!throttling) {
        throttling = { started: current, lastRejected: current, rejected: 0 };
        log.warn("rate_limit.started", { bucket });
      }
      throttling.lastRejected = current;
      throttling.rejected++;
      throw new HttpError("rate_limited", "Runtime request rate exceeded", undefined,
        Math.ceil((1_000 - balance) / (RATE_LIMIT_REFILL * 1_000)));
    }
    balance -= 1_000;
    // A quiet interval avoids flapping when admits and rejects alternate under load.
    if (throttling && current - throttling.lastRejected >= 1_000) {
      log.warn("rate_limit.recovered", { bucket, rejected: throttling.rejected, duration_ms: current - throttling.started });
      throttling = undefined;
    }
  };
}

/** Transport-independent handler: mount as Bun.serve({fetch: handler}) or call directly. */
export function runtimeHttp(options: Options): (req: Request) => Promise<Response> {
  if (!options.userid) throw new Error("Trusted userid is required");
  const now = options.rateLimitNow ?? (() => performance.now());
  const admitBusiness = rateLimit("business", now);
  const admitReadiness = rateLimit("readiness", now);
  const authenticate = options.authenticate ??
    createRuntimeAuthenticator({ authMode: "token", containerToken: options.token ?? "" });
  const serviceStatus = options.serviceStatus ?? serviceStatusProbe(options);
  const files = (fail: Fail<"not_ready">): WorkspaceFiles =>
    options.files ?? fail("not_ready", "Workspace files are not mounted");
  const extensions = (fail: Fail<"not_ready">): RuntimeExtensions =>
    options.extensions ?? fail("not_ready", "Workspace extensions are not configured");
  const writeFile = async (req: Request, path: string,
    fail: Fail<"invalid_request" | "payload_too_large" | "not_ready">): Promise<Response> => {
    const length = req.headers.get("content-length");
    if (length !== null && !/^\d+$/.test(length)) return fail("invalid_request", "Invalid Content-Length");
    if (length !== null && Number(length) > UPLOAD_BYTES) {
      return fail("payload_too_large", `Upload exceeds ${UPLOAD_BYTES} bytes`);
    }
    await files(fail).upload(path, req.body,
      { ...(length === null ? {} : { expectedBytes: Number(length) }), signal: req.signal });
    return new Response(null, { status: 204 });
  };
  const turn = (id: string, fail: Fail<"not_found">) => requiredTurn(options.store, id, fail);
  const scheduler = (fail: Fail<"not_ready">): RuntimeScheduler => options.scheduler ?? fail("not_ready", "Scheduler is not running");
  const reload = (fail: Fail<"reload_unavailable">): RuntimeReload =>
    options.reload ?? fail("reload_unavailable", "Agent reload is not configured");

  const handlers: Handlers = {
    // Without startup stages (an embedded handler), the Runtime is ready once it answers.
    "readiness.get": () => {
      const snapshot = options.startup?.snapshot() ?? { ready: true, boot_id: options.bootId, stages: [] };
      return Response.json(snapshot, { status: snapshot.ready ? 200 : 503 });
    },
    "status.get": async () => {
      const status = await serviceStatus();
      const body: RuntimeStatus = { services: { lrm: status.lrm, agent: status.agent }, boot_id: options.bootId,
        startup: status.startup,
        accepting_turns: status.accepting, reason: status.reason,
        agent_reload: options.reload?.status() ?? null, model_settings: options.modelSettings?.status() ?? null };
      return Response.json(body);
    },
    "agent.reload.get": ({ fail }) => Response.json(reload(fail).status()),
    "agent.reload.request": ({ body, fail }) => {
      const operation = reload(fail);
      if (!options.adapterInitialized()) return fail("not_ready", "Agent service is not initialized");
      return Response.json(operation.request(body), { status: 202 });
    },
    "info.get": () => Response.json({ ...RUNTIME_BUILD_INFO, contract: "provisional", boot_id: options.bootId }),

    "events.stream": ({ req, fail }) => {
      try { return instanceEventStream(options.store.events, req, options.eventKeepaliveMs); }
      catch (error) {
        if (error instanceof EventReplayWindowError) return fail("replay_unavailable", "Event cursor is outside the replay window; subscribe again without Last-Event-ID");
        throw error;
      }
    },

    "workspaces.list": () => Response.json({ items: [{ id: "default" }], next_cursor: null }),
    "workspaces.get": () => Response.json({ id: "default" }),

    "threads.list": async ({ query }) => {
      const result = options.store.listThreads(query.limit, query.cursor);
      return Response.json({ items: (await options.execution.withTitles(result.items)).map(publicThread), next_cursor: result.nextCursor });
    },
    "threads.create": ({ body }) => Response.json(publicThread(options.store.createThread(body.title ?? null)), { status: 201 }),
    "threads.get": async ({ params, fail }) => {
      const thread = options.store.getThread(params.thread_id);
      if (!thread) return fail("not_found", "Thread not found");
      const current = (await options.execution.withTitles([thread]))[0];
      if (!current) return fail("not_found", "Thread not found");
      return Response.json(publicThread(current));
    },
    "threads.update": ({ params, body }) => Response.json(publicThread(options.store.renameThread(params.thread_id, body.title))),
    "threads.delete": async ({ params }) => {
      try { await options.execution.deleteThread(params.thread_id); }
      catch (error) {
        // Only an unconfirmed native deletion is retryable; the intent and handle are kept for the retry.
        if (deletionPending(error)) {
          throw new HttpError("thread_deletion_pending", "Thread deletion is unconfirmed; retry this DELETE", undefined,
            DELETION_RETRY_AFTER_SECONDS);
        }
        throw error;
      }
      return new Response(null, { status: 204 });
    },
    "threads.history": async ({ params, query, fail }) => {
      const id = params.thread_id;
      if (!options.store.getThread(id)) return fail("not_found", "Thread not found");
      try {
        const result = await options.execution.history(id, query.cursor, query.limit, new Set(query.include));
        const response: RuntimeHistoryPage = { items: result.items, next_cursor: result.nextCursor,
          ...(result.turnArtifacts ? { turn_artifacts: result.turnArtifacts } : {}) };
        return Response.json(response);
      } catch (error) {
        if (error instanceof HistoryError) throw error;
        log.error("history.read_failed", { thread_id: id, ...errorFields(error) });
        return fail("upstream_failed", "Agent history is unavailable");
      }
    },

    "turns.create": async ({ req, body, fail }) => {
      const attachments = (body.attachments ?? []).map((attachment) => attachment.path);
      if (new Set(attachments).size !== attachments.length) return fail("invalid_request", "Attachment paths must be distinct");
      const key = idempotencyKey(req, fail);
      // The contract admits exactly one text item until multi-item input is defined.
      const text = body.input[0]!.text;
      // A replay returns the accepted turn even if an attachment has since changed or gone.
      const effort = body.reasoning_effort;
      const replay = options.store.replay(text, body.thread_id, body.model, "turns.create", key, attachments, effort);
      if (replay) return Response.json(publicTurn(replay), { status: 202 });
      const status = await serviceStatus();
      await checkAttachments(options.files, attachments, fail);
      if (!options.execution.accepting) throw new ReloadAdmissionError();
      options.modelSettings?.assertAccepting();
      if (!status.accepting) return fail("not_ready", "Agent service is not ready");
      // After the readiness checks: before the first coordination no alias lists efforts, and a client should
      // get a retryable readiness error then, not a 400.
      if (effort !== undefined) {
        if (body.model === "auto") return fail("invalid_request", "reasoning_effort cannot be set for auto");
        if (!options.modelSettings?.reasoningEfforts(body.model).includes(effort)) {
          return fail("invalid_request", `reasoning_effort ${effort} is not available for ${body.model}`);
        }
      }
      return Response.json(publicTurn(options.execution.submit(text, body.thread_id, body.model, key, attachments, effort)), { status: 202 });
    },
    "turns.get": ({ params, fail }) => Response.json(publicTurn(turn(params.turn_id, fail))),
    "turns.result": ({ params, query, fail }) => {
      const current = turn(params.turn_id, fail);
      if (current.status !== "completed") return fail(
        current.status === "accepted" || current.status === "running" ? "result_not_ready" : "result_unavailable",
        `Turn status: ${current.status}`);
      return Response.json({ turn_id: current.id, thread_id: current.threadId, text: current.finalReply,
        ...(query.include?.includes("artifacts") ? options.execution.turnArtifacts(current.id) : {}) });
    },
    "turns.cancel": async ({ params, fail }) => {
      turn(params.turn_id, fail);
      return Response.json(publicTurn(await options.execution.cancelTurn(params.turn_id)), { status: 202 });
    },
    "turns.events": ({ req, params, query, fail }) => turnEvents(options.store, options.execution, params.turn_id,
      new Set(query.include ?? []), req, fail),
    "turns.trace": async ({ params, query, fail }) => {
      const id = params.turn_id;
      const current = turn(id, fail);
      try {
        const result = await options.execution.trace(id, query.delegation_id ?? null, query.limit, query.cursor);
        if (!result) return fail("not_found", "Delegation not found");
        return Response.json({ items: result.items, next_cursor: result.nextCursor,
          ...(query.include?.includes("artifacts") ? options.execution.turnArtifacts(id) : {}),
          ...(query.include?.includes("turn") ? { turn: publicTurn(current) } : {}),
          ...(query.include?.includes("approvals") ? { approvals: options.store.turnApprovals(id).map(publicTraceApproval) } : {}),
          ...(query.include?.includes("queue") ? { queue_waits: options.store.queueWaits.forTurn(id) } : {}) });
      } catch (error) {
        if (error instanceof HttpError || (error instanceof RuntimeStoreError && error.code === "trace_cursor_unavailable")) throw error;
        if (error instanceof HistoryError && error.code === "not_found") return fail("not_found", "Turn not found");
        if (error instanceof HistoryError && error.code === "trace_unavailable") return fail("trace_unavailable", error.message);
        log.error("trace.read_failed", { turn_id: id, ...errorFields(error) });
        return fail("upstream_failed", "Agent trace history is unavailable");
      }
    },

    "schedules.list": ({ fail }) => Response.json({ items: scheduler(fail).list(), next_cursor: null }),
    "schedules.create": ({ req, body, fail }) => {
      const key = idempotencyKey(req, fail);
      return Response.json(scheduler(fail).create(body, { source: "api", key }), { status: 201 });
    },
    "schedules.get": ({ params, fail }) => Response.json(scheduler(fail).get(params.schedule_id)),
    "schedules.update": ({ params, body, fail }) => Response.json(scheduler(fail).update(params.schedule_id, body)),
    "schedules.delete": async ({ params, fail }) => {
      try { await scheduler(fail).delete(params.schedule_id); }
      catch (error) {
        // Only an unconfirmed native deletion is retryable; the schedule is already gone to readers and the retry continues it.
        if (deletionPending(error)) {
          throw new HttpError("thread_deletion_pending", "Schedule deletion is unconfirmed; retry this DELETE", undefined, DELETION_RETRY_AFTER_SECONDS);
        }
        throw error;
      }
      return new Response(null, { status: 204 });
    },
    "schedules.run": ({ req, params, fail }) => Response.json(scheduler(fail).run(params.schedule_id, idempotencyKey(req, fail)), { status: 202 }),
    "schedules.runs": ({ params, fail }) => Response.json({ items: scheduler(fail).runs(params.schedule_id), next_cursor: null }),

    // The route's workspace is `default`, checked for every route before dispatch.
    "memory.list": () => Response.json({ items: options.store.memory.list(MEMORY_WORKSPACE_ID), next_cursor: null }),
    "memory.delete": ({ params, fail }) => {
      try { options.store.memory.remove(MEMORY_WORKSPACE_ID, params.note_id, { source: "api" }); }
      catch (error) {
        if (error instanceof MemoryError && error.code === "not_found") return fail("not_found", "Note not found");
        throw error;
      }
      return new Response(null, { status: 204 });
    },
    "memory.clear": () => {
      options.store.memory.clear(MEMORY_WORKSPACE_ID);
      return new Response(null, { status: 204 });
    },
    "memory.settings.get": () => Response.json({ enabled: options.store.memory.isEnabled(MEMORY_WORKSPACE_ID) }),
    "memory.settings.update": ({ body }) => {
      options.store.memory.setEnabled(MEMORY_WORKSPACE_ID, body.enabled);
      return Response.json({ enabled: options.store.memory.isEnabled(MEMORY_WORKSPACE_ID) });
    },

    "approvals.list": ({ params }) =>
      Response.json({ items: options.execution.pendingApprovals(params.turn_id).map(publicApproval), next_cursor: null }),
    "approvals.reply": async ({ params, body }) => {
      const approval = await options.execution.replyApproval(params.turn_id, params.approval_id, body.reply);
      return Response.json({ approval_id: approval.id, reply: approval.decision });
    },
    "questions.list": ({ params }) =>
      Response.json({ items: options.execution.pendingQuestions(params.turn_id), next_cursor: null }),
    "questions.reply": async ({ params, body }) =>
      Response.json({ question_id: params.question_id, reply: await options.execution.replyQuestion(params.turn_id, params.question_id, body) }),

    "extensions.skills.list": async ({ fail }) => Response.json(await extensions(fail).list()),
    "extensions.skills.get": async ({ params, fail }) => Response.json(await extensions(fail).get(params.extension_name)),
    "extensions.skills.put": async ({ req, params, fail }) => {
      await extensions(fail).put(params.extension_name, req);
      return Response.json({ reload_required: true });
    },
    "extensions.skills.delete": async ({ params, fail }) => {
      await extensions(fail).remove(params.extension_name);
      return Response.json({ reload_required: true });
    },
    "extensions.mcp.list": async ({ fail }) => Response.json(await extensions(fail).mcpList()),
    "extensions.mcp.put": async ({ params, body, fail }) => {
      await extensions(fail).mcpPut(params.mcp_name, body);
      return Response.json({ reload_required: true });
    },
    "extensions.mcp.delete": async ({ params, fail }) => {
      await extensions(fail).mcpRemove(params.mcp_name);
      return Response.json({ reload_required: true });
    },

    "files.list": async ({ query, fail }) => Response.json(await files(fail).list(query.path, query.limit, query.cursor)),
    "files.delete": async ({ query, fail }) => {
      await files(fail).remove(query.path);
      return new Response(null, { status: 204 });
    },
    "files.content.get": ({ query, fail }) => files(fail).content(query.path),
    "files.content.put": ({ req, query, fail }) => writeFile(req, query.path, fail),
    "files.upload": ({ req, query, fail }) => writeFile(req, query.path, fail),
    "files.download": ({ query, fail }) => files(fail).download(query.path),
    "files.metadata": async ({ query, fail }) => Response.json(await files(fail).metadata(query.path)),
    "files.archive": ({ query, fail }) => files(fail).archive(query.path),
    "files.directories.create": async ({ body, fail }) => {
      await files(fail).createDirectory(body.path);
      return new Response(null, { status: 201 });
    },
    "files.move": async ({ body, fail }) => {
      await files(fail).move(body.from, body.to);
      return new Response(null, { status: 204 });
    },
  };
  const local = handlers as Record<string, (call: { req: Request; params: object; query: unknown; body: unknown; fail: Fail<RuntimeProblemCode> }) => Response | Promise<Response>>;

  return async (req) => {
    const requestId = crypto.randomUUID();
    const startedAt = performance.now();
    const url = new URL(req.url);
    const path = url.pathname;
    // Logs name the registry route, never the request path: it may carry file names and IDs.
    let label = "unmatched";
    let matched: RuntimeRoute | undefined;
    try {
      if (!authenticate(req)) throw new HttpError("unauthorized", "Invalid container token");
      // The trusted userid is fixed at startup; requests cannot override it.
      if (req.headers.has("x-user-id") || req.headers.has("x-userid")) {
        throw new HttpError("invalid_request", "Caller identity headers are not accepted");
      }
      const match = matchRoute(req.method, path);
      if (match.kind === "not_found") throw new HttpError("not_found", "Route not found");
      if (match.kind === "method_not_allowed") throw new HttpError("method_not_allowed", "Method not allowed", match.allow);
      const route = RUNTIME_ROUTES[match.id];
      matched = route;
      label = route.path;
      if (options.startup && !options.startup.ready && !route.beforeReady) {
        throw new HttpError("not_ready", "Runtime is starting; /v1/readiness reports its stages");
      }
      if (match.params.workspace_id !== undefined && match.params.workspace_id !== "default") {
        throw new HttpError("not_found", "Workspace not found");
      }
      if (match.id === "readiness.get") admitReadiness();
      else admitBusiness();
      if ("forward" in route) {
        if (!options.lrm) throw new HttpError("lrm_unavailable", "LRM management is not configured");
        return await options.lrm.forward(req);
      }
      const query = parseQuery(route.query, url);
      const body = route.request === null || typeof route.request === "string" ? undefined : await parseBody(route.request, req);
      const handle = local[match.id];
      if (!handle) throw new Error(`No handler for ${match.id}`);
      return await handle({ req, params: match.params, query, body, fail: raise });
    } catch (error) {
      const failure = failureOf(error, matched);
      // The request_id returned in the problem body is the key for finding this line.
      const fields = { request_id: requestId, method: req.method, route: label, status: failure.status,
        code: failure.code, duration_ms: Math.round(performance.now() - startedAt) };
      if (failure.status >= 500 && failure.status !== 503) log.error("request.failed", { ...fields, ...errorFields(error) });
      // 503 is the not-ready gate, an expected answer while the agent starts.
      else if (failure.status === 401 || failure.status === 403 || failure.status === 503) log.warn("request.rejected", fields);
      else if (failure.code === "rate_limited") log.debug("request.rejected", fields);
      else log.info("request.rejected", fields);
      if (matched && !declares(matched, failure.code)) {
        const undeclared = { route: label, method: req.method, code: failure.code };
        log.error("request.undeclared_problem", { request_id: requestId, ...undeclared });
        for (const watcher of undeclaredWatchers) watcher(undeclared);
      }
      const response = problem(failure.code, failure.status, failure.detail, requestId, error instanceof HttpError ? error.expiredGroups : undefined);
      const allow = error instanceof LrmError || error instanceof HttpError ? error.allow : undefined;
      if (allow) response.headers.set("allow", allow);
      if (error instanceof HttpError && error.retryAfter !== undefined) response.headers.set("retry-after", String(error.retryAfter));
      if (error instanceof LrmError || path.startsWith(`${RUNTIME_LRM_PREFIX}/`)) response.headers.set("cache-control", "no-store");
      return response;
    }
  };
}
