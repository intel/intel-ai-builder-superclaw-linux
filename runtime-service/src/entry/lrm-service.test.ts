// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LrmService, lrmDataRoot, lrmPort } from "./lrm-service";
import { ManagedServiceError } from "./managed-service";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("LRM port defaults to 18322 and rejects out-of-range values", () => {
  expect(lrmPort({})).toBe(18322);
  expect(lrmPort({ SUPERCLAW_LRM_PORT: "19000" })).toBe(19000);
  for (const value of ["0", "65536", "08", "x"]) expect(() => lrmPort({ SUPERCLAW_LRM_PORT: value })).toThrow("SUPERCLAW_LRM_PORT");
});

test("LRM data root is owner-only under home and never creates a missing home", () => {
  const home = mkdtempSync(join(tmpdir(), "lrm-home-"));
  roots.push(home);
  const dataRoot = lrmDataRoot(home);
  expect(dataRoot).toBe(join(home, "lrm"));
  expect(statSync(dataRoot).mode & 0o777).toBe(0o700);
  expect(lrmDataRoot(home)).toBe(dataRoot);
  expect(() => lrmDataRoot(join(home, "missing"))).toThrow("Cannot create the LRM data directory");
});

function script(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

test("stopping a responsive LRM does not keep the parent alive for the stop timeout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lrm-stop-"));
  roots.push(dir);
  const binary = script(dir, "lrm", "exec sleep 30");
  const health = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ status: "ok" }) });
  const proc = Bun.spawn([process.execPath, "--eval", `
    import { LrmService } from ${JSON.stringify(join(import.meta.dir, "lrm-service.ts"))};
    const lrm = new LrmService({ dataRoot: ${JSON.stringify(dir)}, port: ${health.port}, env: {}, binary: ${JSON.stringify(binary)} });
    lrm.start();
    await lrm.waitReady();
    await lrm.stop();
  `], { env: { PATH: process.env.PATH }, stdout: "ignore", stderr: "pipe" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const code = await Promise.race([proc.exited, new Promise<null>((done) => {
      timer = setTimeout(() => done(null), 2_000);
    })]);
    expect(code).toBe(0);
  } finally {
    clearTimeout(timer);
    proc.kill("SIGKILL");
    await proc.exited;
    health.stop(true);
  }
});

test("LRM receives its secrets but not the Runtime token; the entry drops them before LRM starts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lrm-env-"));
  roots.push(dir);
  const out = join(dir, "env.txt");
  // Stands in for the LRM binary: records its environment and arguments, then exits.
  const binary = script(dir, "lrm", `env > "${out}"\necho "ARGS=$*" >> "${out}"`);
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, SUPERCLAW_CONTAINER_TOKEN: "runtime-token",
    LRM_CLOUD_API_KEY: "cloud-key", LRM_LOCAL_API_KEY: "local-key", LRM_SECRET_KEY_FILE: "/run/secrets/key" };
  const lrm = new LrmService({ dataRoot: join(dir, "data"), port: 18999, env, binary });
  expect(lrm.base).toBe("http://127.0.0.1:18999");
  for (const name of ["LRM_CLOUD_API_KEY", "LRM_LOCAL_API_KEY", "LRM_SECRET_KEY_FILE"]) expect(env).not.toHaveProperty(name);
  expect(env.SUPERCLAW_CONTAINER_TOKEN).toBe("runtime-token");
  expect(() => lrm.exited).toThrow("LRM was not started");
  lrm.start();
  expect(() => lrm.start()).toThrow("already started");
  expect(await lrm.exited).toBe(0);
  const seen = readFileSync(out, "utf8");
  expect(seen).toContain("LRM_CLOUD_API_KEY=cloud-key");
  expect(seen).toContain("LRM_SECRET_KEY_FILE=/run/secrets/key");
  expect(seen).not.toContain("SUPERCLAW_CONTAINER_TOKEN");
  expect(seen).toContain(`ARGS=--data-root ${join(dir, "data")} --port 18999 --parent-pid ${process.pid}`);
  await lrm.stop();
});

test("stopping an unresponsive LRM still kills it after the timeout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lrm-kill-"));
  roots.push(dir);
  const health = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ status: "ok" }) });
  const lrm = new LrmService({ dataRoot: dir, port: health.port ?? 0, env: {},
    binary: script(dir, "lrm", "trap '' TERM\nexec sleep 30") });
  lrm.start();
  try {
    await lrm.waitReady();
    await lrm.stop(200);
    expect(await lrm.exited).toBe(137);
  } finally {
    await lrm.stop(200);
    health.stop(true);
  }
});

test("waitReady distinguishes an LRM exit from a startup timeout, honours abort and reports health", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lrm-ready-"));
  roots.push(dir);
  const exits = new LrmService({ dataRoot: dir, port: 1, env: {}, binary: script(dir, "exits", "exit 7") });
  exits.start();
  expect(await exits.waitReady().catch((error: unknown) => error)).toEqual(new ManagedServiceError("lrm", "exited"));

  const hangs = new LrmService({ dataRoot: dir, port: 1, env: {}, binary: script(dir, "hangs", "exec sleep 30") });
  hangs.start();
  expect(await hangs.waitReady(undefined, 300).catch((error: unknown) => error)).toEqual(new ManagedServiceError("lrm", "timeout"));
  const abort = new AbortController();
  abort.abort(new Error("stopping"));
  await expect(hangs.waitReady(abort.signal)).rejects.toThrow("stopping");
  await hangs.stop(200);
  expect(hangs.ready).toBe(false);

  const health = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ status: "ok" }) });
  try {
    const healthy = new LrmService({ dataRoot: dir, port: health.port ?? 0, env: {}, binary: script(dir, "serves", "exec sleep 30") });
    healthy.start();
    expect(healthy.ready).toBe(false);
    await healthy.waitReady();
    expect(healthy.ready).toBe(true);
    await healthy.stop(200);
    expect(healthy.ready).toBe(false);
  } finally { health.stop(true); }
}, 10_000);
