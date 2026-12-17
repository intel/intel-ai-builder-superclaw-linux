// SPDX-License-Identifier: Apache-2.0
import { timingSafeEqual } from "node:crypto";
import { logger } from "../log";

export type RuntimeAuthConfig =
  | { authMode: "token"; containerToken: string }
  | { authMode: "mock"; containerToken?: undefined };
export type RuntimeAuthMode = RuntimeAuthConfig["authMode"];
export type RequestAuthenticator = (request: Request) => boolean;

export function createRuntimeAuthenticator(config: RuntimeAuthConfig): RequestAuthenticator {
  if (config.authMode === "mock") {
    // Temporary trusted integration only. Replace with service-token file verification before production.
    logger("auth").warn("auth.mock_enabled", { mode: config.authMode, temporary: true });
    return () => true;
  }
  if (config.authMode !== "token") throw new Error("Unsupported Runtime authentication mode");
  if (!config.containerToken?.trim()) throw new Error("SUPERCLAW_CONTAINER_TOKEN is required in token authentication mode");
  const expected = Buffer.from(config.containerToken);
  return (request) => {
    const header = request.headers.get("authorization");
    const supplied = header?.startsWith("Bearer ") ? Buffer.from(header.slice(7)) : Buffer.alloc(0);
    return supplied.length === expected.length &&
      timingSafeEqual(new Uint8Array(supplied), new Uint8Array(expected));
  };
}
