// SPDX-License-Identifier: Apache-2.0
import { RUNTIME_LRM_PREFIX, RUNTIME_ROUTES } from "@superclaw/contracts";
import { boundedLrmBody, LrmManagement } from "./lrm";
import { LrmError } from "./lrm-error";
import { LRM_ROUTES, matchRoute } from "./routes";

/** Explicit management allowlist (the `lrm.*` routes of `RUNTIME_ROUTES`), never a generic proxy or an inference endpoint. */
export class LrmFacade {
  constructor(private readonly client: LrmManagement,
    private readonly onConfigurationWrite: (metadataChanged: boolean) => void) {}

  async forward(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.slice(RUNTIME_LRM_PREFIX.length);
    if (!url.pathname.startsWith(`${RUNTIME_LRM_PREFIX}/`) || url.search) {
      throw new LrmError("invalid_request", 400, "LRM management does not accept query parameters");
    }
    const match = matchRoute(req.method, url.pathname, LRM_ROUTES);
    if (match.kind === "not_found") throw new LrmError("not_found", 404, "Route not found");
    if (match.kind === "method_not_allowed") throw new LrmError("method_not_allowed", 405, "Method not allowed", match.allow);
    const route = RUNTIME_ROUTES[match.id];
    if (typeof route.response === "string") throw new Error(`${match.id}: an LRM route answers JSON or nothing`);
    const writesBody = route.method === "PUT" || route.method === "PATCH";
    if (writesBody && !/^application\/json(?:\s*;|$)/i.test(req.headers.get("content-type") ?? "")) {
      throw new LrmError("invalid_request", 400, "Content-Type must be application/json");
    }
    const body = await boundedLrmBody(req.body, 64 * 1024);
    if (!writesBody && body) throw new LrmError("invalid_request", 400, "Unexpected request body");
    try {
      const options = { method: route.method, path, body: writesBody ? body : undefined, statuses: route.status };
      const response = route.response === null
        ? await this.client.exchange({ ...options, schema: null })
        : await this.client.exchange<unknown>({ ...options, schema: route.response });
      return new Response(response.body, { status: response.status, headers: {
        "cache-control": "no-store", ...(response.body === null ? {} : { "content-type": "application/json" }),
      } });
    } finally {
      // Even a lost response may have committed. Re-read state; never retry the write.
      const metadataChanged = (route.method === "PUT" || route.method === "DELETE") &&
        (path === "/local" || path.startsWith("/cloud/providers/"));
      if (metadataChanged || (route.method === "PATCH" && path === "/model-settings")) {
        this.onConfigurationWrite(metadataChanged);
      }
    }
  }
}
