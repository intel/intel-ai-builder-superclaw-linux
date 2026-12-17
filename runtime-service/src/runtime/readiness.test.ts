// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { RuntimeReadinessSchema } from "@superclaw/contracts";
import { STAGE_BUDGETS_MS, StartupStages } from "./readiness";
const bootId = "11111111-1111-4111-8111-111111111111";

test("stages move from pending to ok in order, and readiness follows the last stage", () => {
  let now = 0;
  const stages = new StartupStages(bootId, ["lrm", "model_settings", "agent"], () => now);
  const outcomes = () => stages.snapshot().stages.map((stage) => [stage.stage, stage.outcome, stage.elapsed_ms]);
  expect(outcomes()).toEqual([["lrm", "pending", 0], ["model_settings", "pending", 0], ["agent", "pending", 0]]);
  stages.begin("lrm");
  now = 500;
  stages.end("lrm");
  stages.begin("model_settings");
  now = 700;
  expect(outcomes()).toEqual([["lrm", "ok", 500], ["model_settings", "pending", 200], ["agent", "pending", 0]]);
  stages.end("model_settings");
  stages.begin("agent");
  now = 900;
  stages.end("agent");
  const ready = stages.snapshot();
  expect(ready.ready).toBe(true);
  expect(RuntimeReadinessSchema.parse(ready)).toEqual(ready);
  stages.fail("agent_exited", "agent");
  expect(stages.snapshot()).toEqual(ready);
});

test("past the budget a running stage is overdue and a finished one slow, neither failed", () => {
  let now = 0;
  const stages = new StartupStages(bootId, ["lrm", "agent"], () => now);
  stages.begin("lrm");
  now = STAGE_BUDGETS_MS.lrm + 1;
  expect(stages.snapshot().stages[0]?.outcome).toBe("overdue");
  stages.end("lrm");
  stages.begin("agent");
  stages.end("agent");
  const snapshot = stages.snapshot();
  expect(snapshot.stages.map((stage) => stage.outcome)).toEqual(["slow", "ok"]);
  expect(snapshot.ready).toBe(true);
});

test("only the first failure is recorded, on the named or running stage, and stops the stage clocks", () => {
  let now = 0;
  const stages = new StartupStages(bootId, ["lrm", "model_settings", "agent"], () => now);
  stages.fail("startup_failed");
  stages.begin("lrm");
  now = 40;
  stages.end("lrm");
  stages.begin("model_settings");
  now = 60;
  // LRM exited after it was healthy, while model settings were loading.
  stages.fail("lrm_exited", "lrm");
  stages.fail("model_settings_unavailable");
  now = 5_000;
  const snapshot = stages.snapshot();
  expect(snapshot.ready).toBe(false);
  expect(snapshot.stages[0]).toEqual({ stage: "lrm", elapsed_ms: 40, budget_ms: STAGE_BUDGETS_MS.lrm, outcome: "failed", reason: "lrm_exited" });
  expect(snapshot.stages.slice(1).map((stage) => [stage.outcome, stage.elapsed_ms])).toEqual([["pending", 20], ["pending", 0]]);
  expect(RuntimeReadinessSchema.safeParse(snapshot).success).toBe(true);
});
