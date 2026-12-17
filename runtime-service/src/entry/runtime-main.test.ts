// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function entry(scenario: string, env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const home = mkdtempSync(join(tmpdir(), "runtime-main-"));
  const workspace = join(home, "workspace");
  mkdirSync(workspace);
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = reservation.port;
  reservation.stop(true);
  // No ambient provider credentials or deployment inputs belong in these subprocesses.
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures/runtime-main.ts")], {
    env: { PATH: process.env.PATH, NODE_ENV: "test", TZ: "UTC", SUPERCLAW_USERID: "customer-1", SUPERCLAW_AUTH_MODE: "mock",
      SUPERCLAW_HOME: home, SUPERCLAW_WORKSPACE: workspace, SUPERCLAW_RUNTIME_HOST: "127.0.0.1", SUPERCLAW_RUNTIME_PORT: "0",
      SUPERCLAW_LRM_PORT: String(port), ENTRY_TEST_SCENARIO: scenario, ...env },
    stdout: "pipe", stderr: "pipe",
  });
  const stdout = new Response(proc.stdout).text();
  const stderr = new Response(proc.stderr).text();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const code = await Promise.race([proc.exited, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Runtime entry did not stop: ${scenario}`)), 8_000);
    })]);
    return { code, stdout: await stdout, stderr: await stderr };
  } finally {
    clearTimeout(timer);
    proc.kill("SIGTERM");
    await proc.exited;
    rmSync(home, { recursive: true, force: true });
  }
}

test("an LRM that exits during startup fails the entry with the service-exit code", async () => {
  const result = await entry("startup-failure");
  expect(result.code).toBe(3);
  expect(result.stdout + result.stderr).toContain("runtime.listening");
  expect(result.stdout + result.stderr).toContain("runtime.startup_failed");
  expect(result.stdout + result.stderr).toContain("failed_stage=lrm reason=lrm_exited");
  expect(result.stdout + result.stderr).not.toContain("agent.started");
  expect(result.stderr).not.toContain("ReferenceError");
});

test("an LRM crash after startup stops Runtime with the service-exit code", async () => {
  const result = await entry("lrm-crash");
  expect(result.code).toBe(3);
  expect(result.stdout + result.stderr).toContain("lrm.failed");
  expect(result.stdout).toContain("lrm.stopped true");
  expect(result.stderr).not.toContain("ReferenceError");
}, 10_000);

test("a requested stop exits 0 and stops LRM without reporting a failure", async () => {
  const result = await entry("normal");
  expect(result.code).toBe(0);
  expect(result.stdout + result.stderr).toContain("lrm.started");
  expect(result.stdout + result.stderr).not.toContain("lrm.failed");
  expect(result.stdout).toContain("lrm.stopped true");
  expect(result.stderr).not.toContain("ReferenceError");
}, 10_000);

test("the started entry stays dumpable, so a sandbox can inspect its socket calls", async () => {
  // OpenShell reads workload memory to mediate bind/connect; a non-dumpable entry gets EACCES.
  const result = await entry("normal");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("entry.dumpable 1");
});

test("invalid entry inputs fail with the entry-failure code before LRM starts", async () => {
  const result = await entry("normal", { SUPERCLAW_LRM_PORT: "70000" });
  expect(result.code).toBe(1);
  expect(result.stdout + result.stderr).toContain("runtime.entry_failed");
  expect(result.stdout + result.stderr).not.toContain("runtime.listening");
  expect(result.stdout).toContain("lrm.stopped false");
});
