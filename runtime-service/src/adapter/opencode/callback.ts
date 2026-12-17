// SPDX-License-Identifier: Apache-2.0
// How an OpenCode tool or plugin reaches the Runtime's operations: loopback HTTP routes in this Adapter, guarded by a
// token made for this Adapter's lifetime. `/` carries the schedule operations, `/memory` the short-term memory operations
// and `/memory/snapshot` asks for the snapshot of the turn running in a session. It belongs to the OpenCode Adapter and
// is not part of the Runtime API, nor exposed outside the instance. The token tells that the caller is the tool, not who:
// an agent can read it, so it is no security boundary (the agent can also read the service token file).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { RuntimeMemoryOperationSchema, RuntimeScheduleOperationSchema } from "@superclaw/contracts";
import { errorFields, logger } from "../../log";
import type { MemoryOperations, ScheduleOperations, ThreadHandle } from "../types";
import { parseScheduleEvent } from "../../schedule-event-input";

const log = logger("adapter");

/** Environment variables the tools and the plugin read; the names are the contract between this Adapter and the `pro` files. */
export const CALLBACK_URL_ENV = "SC_ADAPTER_CALLBACK_URL";
export const CALLBACK_TOKEN_ENV = "SC_ADAPTER_CALLBACK_TOKEN";

const MAX_BODY_BYTES = 64 * 1024;
const digest = (value: string): Buffer => createHash("sha256").update(value).digest();
const json = (value: unknown, status = 200): Response => Response.json(value, { status });

/** What the channel needs of the OpenCode process it currently serves. */
export interface AgentCallbackTarget {
  /** The thread of the root session an OpenCode session belongs to, and whether it is a delegated one; null if it is none. */
  resolve(session: string): Promise<{ thread: ThreadHandle; delegated: boolean } | null>;
  /** Without them, the route that serves the operation answers 404. */
  readonly schedules?: ScheduleOperations;
  readonly memory?: MemoryOperations;
  /** The snapshot of the turn running in a root session; null for any other session, or when the turn has none. */
  snapshot(session: string): string | null;
}

type Kind = "schedule" | "memory";
/** The operations a route serves, and whether the process being served offers them. */
type Route = {
  readonly kind: Kind;
  readonly available: (target: AgentCallbackTarget) => boolean;
};
const ROUTES: Readonly<Record<string, Route>> = {
  "/": { kind: "schedule", available: (target) => target.schedules !== undefined },
  "/memory": { kind: "memory", available: (target) => target.memory !== undefined },
  "/memory/snapshot": { kind: "memory", available: () => true },
};

export class AgentCallbackChannel {
  private readonly tokenDigest: Buffer;
  readonly token = randomBytes(32).toString("base64url");
  private server?: ReturnType<typeof Bun.serve>;
  private target?: AgentCallbackTarget;
  /** Whether this process replacement has already been logged as unable to serve a snapshot. */
  private unavailableLogged = false;

  constructor() { this.tokenDigest = digest(this.token); }

  /** Listens on a random loopback port. The address stays the same for every OpenCode process the Adapter starts, until `close`. */
  listen(): string {
    this.server ??= Bun.serve({ hostname: "127.0.0.1", port: 0, maxRequestBodySize: MAX_BODY_BYTES, fetch: (req) => this.handle(req) });
    return `http://127.0.0.1:${this.server.port}/`;
  }

  /** Serves one OpenCode process; the returned function ends it. A reload attaches the next process to the same channel. */
  attach(target: AgentCallbackTarget): () => void {
    this.target = target;
    this.unavailableLogged = false;
    return () => { if (this.target === target) this.target = undefined; };
  }

  close(): void {
    this.target = undefined;
    this.server?.stop(true);
    this.server = undefined;
  }

  /** A request refused before it reached an operation; the log names why, never what was sent. */
  private logRejected(path: string, route: Route, reason: string, status?: number): void {
    if (route.kind === "schedule") log.warn("schedule.callback_rejected", { reason, ...(status === undefined ? {} : { status }) });
    else log.warn("memory.callback_rejected", { route: path, reason });
  }

  private async handle(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    const route = ROUTES[path];
    if (!route) return json({ error: "not_found" }, 404);
    if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    const reject = (reason: string, body: unknown, status: number): Response => {
      this.logRejected(path, route, reason, status);
      return json(body, status);
    };
    const given = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1];
    if (given === undefined || !timingSafeEqual(digest(given), this.tokenDigest)) return reject("unauthorized", { error: "unauthorized" }, 401);
    // The operation of a route the deployment did not offer is not there; with no process attached the answer comes after the body checks.
    if (this.target && !route.available(this.target)) return json({ error: "not_found" }, 404);
    let body: unknown;
    try { body = await req.json(); } catch { return reject("body_not_json", { error: "The body must be JSON" }, 400); }
    if (body === null || typeof body !== "object" || Array.isArray(body)) return reject("body_not_object", { error: "The body must be a JSON object" }, 400);
    const { session_id: session, ...rest } = body as Record<string, unknown>;
    if (typeof session !== "string" || session.length === 0 || session.length > 256) return reject("session_missing", { error: "session_id is required" }, 400);
    if (path === "/memory/snapshot") return this.snapshot(session, rest, reject);

    // Only schedule requests carry the private `event` metadata; the other routes' strict schemas still refuse it.
    const { event, ...scheduleOperation } = rest;
    const operation = route.kind === "schedule" ? scheduleOperation : rest;
    const parsed = (route.kind === "schedule" ? RuntimeScheduleOperationSchema : RuntimeMemoryOperationSchema).safeParse(operation);
    if (!parsed.success && route.kind !== "schedule") {
      const issue = parsed.error.issues[0];
      this.logRejected(path, route, "invalid_request");
      return json({ status: "rejected", code: "invalid_request",
        message: `Invalid request: ${issue?.path.map(String).join(".") || "value"}: ${issue?.message ?? "invalid"}` });
    }
    const request = parsed.success ? parsed.data : operation;
    const details = parseScheduleEvent(event, "adapter");
    if (!details.success) {
      const issue = details.error.issues[0];
      return reject("invalid_event", { status: "rejected", code: "invalid_request",
        message: `Invalid private event metadata: ${issue?.path.map(String).join(".") || "value"}: ${issue?.message ?? "invalid"}. Event duration_minutes must be a whole number from 1 to 1440; do not use point as a fallback.` }, 200);
    }
    if (details.data && request.action !== "create" && request.action !== "update") {
      return reject("invalid_event", { status: "rejected", code: "invalid_request",
        message: "Invalid private event metadata: use point, or event with duration_minutes, on create/update only." }, 200);
    }
    const target = this.target;
    if (!target) return json({ error: "The agent is restarting; try again shortly" }, 503);
    const events = route.kind === "schedule"
      ? { unresolved: "schedule.callback_unresolved", failed: "schedule.callback_failed", failure: "The schedule operation failed" }
      : { unresolved: "memory.callback_unresolved", failed: "memory.callback_failed", failure: "The memory operation failed" };
    try {
      const caller = await target.resolve(session);
      if (!caller) {
        log.warn(events.unresolved, parsed.success ? { action: parsed.data.action } : {});
        return json({ error: "The session does not belong to a conversation" }, 404);
      }
      // `available` held above, so the operation named by the route is there.
      return json(route.kind === "schedule"
        ? await target.schedules!(caller, request, details.data)
        : await target.memory!(caller, request as Parameters<MemoryOperations>[1]));
    } catch (error) {
      log.error(events.failed, { ...(parsed.success ? { action: parsed.data.action } : {}), ...errorFields(error) });
      return json({ error: events.failure }, 500);
    }
  }

  /** The snapshot route takes nothing but the session; an agent that is no root with a running turn has none, which is not an error. */
  private snapshot(session: string, rest: Record<string, unknown>, reject: (reason: string, body: unknown, status: number) => Response): Response {
    if (Object.keys(rest).length > 0) return reject("invalid_request", { error: "Only session_id is accepted" }, 400);
    const target = this.target;
    if (!target) {
      // Every model call of the main agent asks while the process is being replaced: say so once per replacement.
      if (!this.unavailableLogged) {
        this.unavailableLogged = true;
        log.warn("memory.snapshot_unavailable", {});
      }
      return json({ error: "The agent is restarting; try again shortly" }, 503);
    }
    return json({ snapshot: target.snapshot(session) });
  }
}
