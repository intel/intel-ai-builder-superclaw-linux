// SPDX-License-Identifier: Apache-2.0
// The `pro` workspace change plugin cannot import the contracts package, so it holds the number of files one call
// declares as a constant. This test fails when that constant and `artifacts.per_turn` drift apart.
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LIMIT_TABLE } from "@superclaw/contracts";
import plugin from "../../../../agent-assets/agent-config/pro/plugins/96_superclaw_workspace_artifacts";
import { producedArtifacts } from "./protocol/references";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

test("a call that changes one file more than artifacts.per_turn declares exactly that many and marks the rest for the Adapter", async () => {
  const perTurn = DEFAULT_LIMIT_TABLE.limits.find((limit) => limit.id === "artifacts.per_turn")!.value; // The limit table defines it.
  const workspace = await mkdtemp(join(tmpdir(), "sc-artifact-parity-"));
  cleanups.push(() => rm(workspace, { recursive: true, force: true }));
  const hooks = await plugin({ directory: workspace, client: { app: { log: async () => undefined } } } as never);
  const call = async (files: number) => {
    const input = { tool: "bash", sessionID: "ses_root", callID: `call_${files}` };
    await hooks["tool.execute.before"]!(input, { args: {} });
    for (let n = 0; n < files; n++) await writeFile(join(workspace, `${files}-${n}.txt`), "data");
    const result = { title: "", output: "", metadata: {} };
    await hooks["tool.execute.after"]!({ ...input, args: {} }, result);
    return producedArtifacts({ type: "tool", tool: "bash", state: { status: "completed", metadata: result.metadata } }, workspace);
  };
  const atLimit = await call(perTurn);
  expect({ paths: atLimit.paths.length, truncated: atLimit.truncated }).toEqual({ paths: perTurn, truncated: false });
  const over = await call(perTurn + 1);
  expect({ paths: over.paths.length, truncated: over.truncated }).toEqual({ paths: perTurn, truncated: true });
});
