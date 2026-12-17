// SPDX-License-Identifier: Apache-2.0
// Startup stages of the Runtime entry, reported by GET /v1/readiness. A stage is `pending` until it
// finishes, `overdue` past its budget; finished it is `ok`, `slow` past its budget, or `failed`.
// Budgets are expectations, not limits: the hard limits belong to the services (LRM 120 s, Adapter start).
import type {
  RuntimeReadiness, RuntimeReadinessFailure, RuntimeReadinessStage, RuntimeReadinessStageId,
} from "@superclaw/contracts";

export const STAGE_BUDGETS_MS: Readonly<Record<RuntimeReadinessStageId, number>> = {
  lrm: 30_000,
  model_settings: 10_000,
  agent: 15_000,
};

type Stage = { id: RuntimeReadinessStageId; started: number | null; ended: number | null; failure: RuntimeReadinessFailure | null };

export class StartupStages {
  private readonly stages: Stage[];
  private failedAt: number | null = null;

  constructor(private readonly bootId: string, ids: readonly RuntimeReadinessStageId[],
    private readonly now: () => number = () => performance.now()) {
    this.stages = ids.map((id) => ({ id, started: null, ended: null, failure: null }));
  }

  private get(id: RuntimeReadinessStageId): Stage {
    const stage = this.stages.find((candidate) => candidate.id === id);
    if (!stage) throw new Error(`Unknown startup stage ${id}`);
    return stage;
  }

  begin(id: RuntimeReadinessStageId): void { this.get(id).started ??= this.now(); }

  end(id: RuntimeReadinessStageId): void {
    const stage = this.get(id);
    stage.started ??= this.now();
    stage.ended ??= this.now();
  }

  /**
   * Records the startup failure on `id` (even if it already finished), or else on the running stage.
   * Only the first failure is kept, and the clock of unfinished stages stops with it. Never throws:
   * the entry calls it on its cleanup path.
   */
  fail(reason: RuntimeReadinessFailure, id?: RuntimeReadinessStageId): void {
    if (this.failedAt !== null || this.ready) return;
    const stage = this.stages.find((candidate) => id ? candidate.id === id : candidate.started !== null && candidate.ended === null);
    if (!stage) return;
    this.failedAt = this.now();
    stage.failure = reason;
    stage.started ??= this.failedAt;
    stage.ended ??= this.failedAt;
  }

  get ready(): boolean { return this.stages.every((stage) => stage.ended !== null && stage.failure === null); }

  snapshot(): RuntimeReadiness {
    const at = this.failedAt ?? this.now();
    const stages = this.stages.map((stage): RuntimeReadinessStage => {
      const budget_ms = STAGE_BUDGETS_MS[stage.id];
      const elapsed_ms = stage.started === null ? 0 : Math.round((stage.ended ?? at) - stage.started);
      const base = { stage: stage.id, elapsed_ms, budget_ms };
      if (stage.failure !== null) return { ...base, outcome: "failed", reason: stage.failure };
      if (stage.ended === null) return { ...base, outcome: elapsed_ms > budget_ms ? "overdue" : "pending" };
      return { ...base, outcome: elapsed_ms > budget_ms ? "slow" : "ok" };
    });
    return { ready: this.ready, boot_id: this.bootId, stages };
  }
}
