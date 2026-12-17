// SPDX-License-Identifier: Apache-2.0
import { RUNTIME_PATH_PARAMS, RUNTIME_ROUTES, type RuntimePathParam, type RuntimeRouteId } from "@superclaw/contracts";

type Segment = { literal: string } | { param: RuntimePathParam };
type CompiledRoute = { id: RuntimeRouteId; method: string; segments: Segment[] };

export type RouteMatch =
  | { kind: "route"; id: RuntimeRouteId; params: Partial<Record<RuntimePathParam, string>> }
  | { kind: "method_not_allowed"; allow: string }
  | { kind: "not_found" };

function compile(id: RuntimeRouteId): CompiledRoute {
  const route = RUNTIME_ROUTES[id];
  const segments = route.path.split("/").slice(1).map((part): Segment => {
    const param = /^\{([a-z_]+)\}$/.exec(part)?.[1];
    if (param === undefined) return { literal: part };
    if (!(param in RUNTIME_PATH_PARAMS)) throw new Error(`${route.path}: unknown path parameter ${param}`);
    return { param: param as RuntimePathParam };
  });
  return { id, method: route.method, segments };
}

const ALL = (Object.keys(RUNTIME_ROUTES) as RuntimeRouteId[]).map(compile);
/** The routes the Runtime forwards to the instance LRM. */
export const LRM_ROUTES = ALL.filter(({ id }) => "forward" in RUNTIME_ROUTES[id]);

function bind(route: CompiledRoute, parts: string[]): Partial<Record<RuntimePathParam, string>> | null {
  if (route.segments.length !== parts.length) return null;
  const params: Partial<Record<RuntimePathParam, string>> = {};
  for (const [index, segment] of route.segments.entries()) {
    const part = parts[index]!; // Same length, checked above.
    if ("literal" in segment) { if (segment.literal !== part) return null; continue; }
    if (!RUNTIME_PATH_PARAMS[segment.param].safeParse(part).success) return null;
    params[segment.param] = part;
  }
  return params;
}

/**
 * The registry route for a request. A path segment is matched as sent, without percent-decoding, so an
 * encoded `/` never splits a parameter. A path known only with other methods is `method_not_allowed`.
 */
export function matchRoute(method: string, path: string, routes: readonly CompiledRoute[] = ALL): RouteMatch {
  const parts = path.split("/").slice(1);
  const allow: string[] = [];
  for (const route of routes) {
    const params = bind(route, parts);
    if (!params) continue;
    if (route.method === method) return { kind: "route", id: route.id, params };
    allow.push(route.method);
  }
  return allow.length ? { kind: "method_not_allowed", allow: allow.join(", ") } : { kind: "not_found" };
}
