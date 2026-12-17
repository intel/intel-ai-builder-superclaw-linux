// SPDX-License-Identifier: Apache-2.0
// Executable Runtime entry of the deployment image. The entry listens first, then starts the instance LRM
// on loopback and waits for it, then the OpenCode Adapter; /v1/status reports each layer. Runtime reads
// model windows from LRM; the Adapter replaces OpenCode when they change. Exit codes: managed-service.ts.
import { readFileSync } from "node:fs";
import { IMAGE_PATHS, openCodeAgentFactory } from "./opencode-agent";
import { LrmService, lrmDataRoot, lrmPort } from "./lrm-service";
import { EXIT_CODES } from "./managed-service";
import { assertHomeMounted } from "./mount";
import { runRuntimeEntry } from "./runtime-entry";
import { LrmManagement } from "../runtime/lrm";
import { RUNTIME_BUILD_INFO } from "../runtime/http";
import { errorFields, logger } from "../log";

const log = logger("entry");

// The single-user LRM has no data key or identity. A fixed non-secret value satisfies the
// Runtime and Adapter interfaces that take a data key.
const NO_DATA_KEY = "single-user-lrm-has-no-data-key";

// Bun must not send native health/SSE or router requests through an ambient HTTP proxy.
for (const name of ["NO_PROXY", "no_proxy"]) {
  process.env[name] = [process.env[name], "127.0.0.1", "localhost"].filter(Boolean).join(",");
}

if (process.argv[2] === "--build-info") {
  // biome-ignore lint/suspicious/noConsole: --build-info prints to stdout for callers; this is not a log line
  console.log(JSON.stringify(RUNTIME_BUILD_INFO));
} else {
  try {
    const port = lrmPort(process.env);
    const home = process.env.SUPERCLAW_HOME;
    if (!home) throw new Error("SUPERCLAW_HOME is required");
    assertHomeMounted(home, readFileSync("/proc/self/mountinfo", "utf8"));
    // Captures LRM's environment and drops its secrets from this process before anything else starts.
    const lrm = new LrmService({ dataRoot: lrmDataRoot(home), port, env: process.env });
    process.env.SUPERCLAW_ROUTER_URL = `${lrm.base}/v1`;
    process.env.SUPERCLAW_DATA_KEY = NO_DATA_KEY;
    // Approvals follow the pro profile's own rules (bash deletion commands ask).
    process.exitCode = await runRuntimeEntry(openCodeAgentFactory(IMAGE_PATHS), process.env, new LrmManagement(lrm.base), lrm);
  } catch (error) {
    log.error("runtime.entry_failed", { ...errorFields(error), detail: error instanceof Error ? error.message : String(error) });
    process.exitCode = EXIT_CODES.failure;
  }
}
