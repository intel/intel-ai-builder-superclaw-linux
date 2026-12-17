// SPDX-License-Identifier: Apache-2.0
// Provisional container startup inputs; coordinate names and transport with deployment.
import { isAbsolute } from "node:path";
import type { RuntimeAuthConfig } from "../runtime/auth";

export type RuntimeInputs = RuntimeAuthConfig & {
  userid: string;
  dataKey: string;
  routerUrl: string;
  home: string;
  workspace: string;
  host: string;
  port: number;
  timezone: string;
};

export function parseRuntimeInputs(env: NodeJS.ProcessEnv): RuntimeInputs {
  const required = (name: string): string => {
    const value = env[name];
    if (!value || !value.trim()) throw new Error(`${name} is required`);
    return value;
  };
  const userid = required("SUPERCLAW_USERID");
  const authMode = env.SUPERCLAW_AUTH_MODE ?? "token";
  if (authMode !== "token" && authMode !== "mock") throw new Error("SUPERCLAW_AUTH_MODE must be token or mock");
  const auth: RuntimeAuthConfig = authMode === "token"
    ? { authMode, containerToken: required("SUPERCLAW_CONTAINER_TOKEN") }
    : { authMode };
  const dataKey = required("SUPERCLAW_DATA_KEY");
  const routerUrl = required("SUPERCLAW_ROUTER_URL");
  const home = required("SUPERCLAW_HOME");
  const workspace = required("SUPERCLAW_WORKSPACE");
  const timezone = required("TZ");
  if (!isAbsolute(home)) throw new Error("SUPERCLAW_HOME must be absolute");
  if (!isAbsolute(workspace)) throw new Error("SUPERCLAW_WORKSPACE must be absolute");
  let url: URL;
  try { url = new URL(routerUrl); } catch { throw new Error("SUPERCLAW_ROUTER_URL must be an HTTP URL"); }
  if (!(["http:", "https:"].includes(url.protocol)) || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error("SUPERCLAW_ROUTER_URL must be an HTTP URL without credentials, query or fragment");
  }
  const host = env.SUPERCLAW_RUNTIME_HOST ?? "0.0.0.0";
  if (host !== "0.0.0.0" && host !== "127.0.0.1") throw new Error("SUPERCLAW_RUNTIME_HOST must be 0.0.0.0 or 127.0.0.1");
  const rawPort = env.SUPERCLAW_RUNTIME_PORT ?? "8080";
  if (!/^(0|[1-9]\d*)$/.test(rawPort) || Number(rawPort) > 65535 || (rawPort === "0" && env.NODE_ENV !== "test")) {
    throw new Error("SUPERCLAW_RUNTIME_PORT must be 1–65535 (0 is test-only)");
  }
  return { ...auth, userid, dataKey, routerUrl: url.toString(), home, workspace, host, port: Number(rawPort), timezone };
}
