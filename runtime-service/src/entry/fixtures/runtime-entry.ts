// SPDX-License-Identifier: Apache-2.0
// Process-level test fixture; never used as the container's production Adapter.
import { runRuntimeEntry } from "../runtime-entry";
import { fakeAdapter } from "../../runtime/testing/fake-adapter";
import type { AdapterFailure } from "../../adapter/types";

let release!: () => void;
const failure = new Promise<AdapterFailure>((resolve) => { release = () => resolve({ code: "process_exited", message: "Agent exited" }); });
if (process.env.RUNTIME_FIXTURE_CRASH === "1") setTimeout(() => { release(); }, 100);
const stopFails = process.env.RUNTIME_FIXTURE_STOP_FAILS === "1";
// Stands in for a native call that never settles, the condition the bounded failure-path cleanup exists for.
const stopHangs = process.env.RUNTIME_FIXTURE_STOP_HANGS === "1";
const cleanupTimeoutMs = process.env.RUNTIME_FIXTURE_CLEANUP_TIMEOUT_MS;
// Stands in for a native service process that only the entry's tree clearing can reap.
const orphanPidFile = process.env.RUNTIME_FIXTURE_ORPHAN_PID_FILE;
const code = await runRuntimeEntry(() => fakeAdapter({ failure,
  ...(orphanPidFile ? { start: async () => {
    await Bun.write(orphanPidFile, String(Bun.spawn(["sleep", "60"], { stdio: ["ignore", "ignore", "ignore"] }).pid));
    return { ready: true, version: null };
  } } : {}),
  stop: async () => {
  release();
  if (stopHangs) await new Promise<never>(() => {});
  if (stopFails) throw new Error("cleanup failed");
} }), process.env, undefined, undefined,
  cleanupTimeoutMs ? { cleanupTimeoutMs: Number(cleanupTimeoutMs) } : {});
process.exit(code);
