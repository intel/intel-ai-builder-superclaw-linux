// SPDX-License-Identifier: Apache-2.0
// Runs the production entry (runtime-main.ts) with a fake Adapter and a fake LRM child. Module mocks
// stay in this child process: the production entry runs at import time.
import { mock } from "bun:test";
import { dlopen } from "bun:ffi";
import { LrmFixture } from "../../runtime/testing/lrm-fixture";
import { fakeAdapter } from "../../runtime/testing/fake-adapter";

const scenario = process.env.ENTRY_TEST_SCENARIO;

/** prctl(PR_GET_DUMPABLE) of this process: 1 when dumpable, 0 when not. */
function dumpable(): number {
  const libc = dlopen("libc.so.6", { prctl: { args: ["i32", "u64", "u64", "u64", "u64"], returns: "i32" } });
  try { return libc.symbols.prctl(3, 0n, 0n, 0n, 0n); } finally { libc.close(); }
}

if (process.argv.includes("--lrm")) {
  if (scenario === "startup-failure") process.exit(17);
  // Health plus the model-settings routes Runtime reads during startup.
  const settings = new LrmFixture();
  Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.SUPERCLAW_LRM_PORT), fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/llm-router/v1/health") return Response.json({ status: "ok" });
    return fetch(new Request(`http://127.0.0.1:${settings.server.port}${url.pathname}${url.search}`, req));
  } });
} else {
  const spawn = Bun.spawn.bind(Bun);
  let lrm: ReturnType<typeof spawn> | undefined;
  // Exercise a real child and health endpoint without installing the image's fixed binary path.
  Bun.spawn = ((...args: Parameters<typeof spawn>) => {
    lrm = spawn([process.execPath, import.meta.path, "--lrm"], args[1]);
    return lrm;
  }) as typeof Bun.spawn;

  const agentStarted = () => {
    // Let the entry finish startup before the scenario acts on it.
    setTimeout(() => {
      if (scenario === "lrm-crash") lrm?.kill("SIGKILL");
      if (scenario === "normal") {
        console.log("entry.dumpable", dumpable());
        process.kill(process.pid, "SIGTERM");
      }
    }, 100);
  };
  mock.module("../mount", () => ({ assertHomeMounted() {} }));
  // A short failed-readiness window keeps the startup-failure scenario fast; its length is the contract's.
  const contracts = await import("@superclaw/contracts");
  mock.module("@superclaw/contracts", () => ({ ...contracts, RUNTIME_STARTUP_FAILURE_HOLD_MS: 200 }));
  mock.module("../opencode-agent", () => ({
    IMAGE_PATHS: {},
    openCodeAgentFactory: () => () => fakeAdapter({ start: async () => { agentStarted(); return { ready: true, version: null }; } }),
  }));

  try {
    await import("../runtime-main");
    console.log("lrm.stopped", lrm !== undefined && (lrm.exitCode !== null || lrm.signalCode !== null));
  } finally {
    lrm?.kill("SIGKILL");
    if (lrm) await lrm.exited;
  }
  process.exit(process.exitCode ?? 0);
}
