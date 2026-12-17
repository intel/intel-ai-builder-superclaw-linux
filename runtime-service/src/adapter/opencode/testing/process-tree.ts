// SPDX-License-Identifier: Apache-2.0
// Process lifecycle fixture only: not an OpenCode protocol implementation.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.env.FIXTURE_ROOT;
if (!root) throw new Error("missing fixture root");
const mode = process.argv[2];
if (mode === "worker") {
  process.on("SIGTERM", () => undefined);
  writeFileSync(join(root, process.argv[3]), String(process.pid));
  setInterval(() => undefined, 1000);
} else if (mode === "unannounced") {
  writeFileSync(join(root, "starting"), String(process.pid));
  setInterval(() => undefined, 1000);
} else {
  Bun.spawn([process.execPath, import.meta.filename, "worker", "group-worker"], { env: process.env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  Bun.spawn(["setsid", process.execPath, import.meta.filename, "worker", "escaped-worker"], { env: process.env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  while (!["group-worker", "escaped-worker"].every((file) => existsSync(join(root, file)))) await Bun.sleep(5);
  process.on("SIGUSR1", () => process.exit(17));
  console.log("opencode server listening on http://127.0.0.1:1");
  setInterval(() => undefined, 1000);
}