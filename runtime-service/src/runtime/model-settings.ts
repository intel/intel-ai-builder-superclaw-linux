// SPDX-License-Identifier: Apache-2.0
import { RuntimeModelSettingsErrorCodeSchema, type LrmReasoningEffort, type RuntimeModelSettingsStatus } from "@superclaw/contracts";
import type { AppliedConfig, ModelConfiguration } from "../adapter/types";
import { errorFields, logger } from "../log";
import { modelConfiguration } from "./model-configuration";
import type { LrmManagement } from "./lrm";
import { LrmError } from "./lrm-error";
import { AdmissionError, type AdmissionGate } from "./admission";

type Client = Pick<LrmManagement, "apply" | "modelInfo">;
const log = logger("runtime");

/** Entering a turn and beginning an apply share this synchronous admission boundary. */
export class RuntimeModelSettings implements AdmissionGate {
  private active = 0;
  private dirty = false;
  private validationRequired = false;
  private task?: Promise<void>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryAttempt = 0;
  private initialized = false;
  private readonly abort = new AbortController();
  private current: RuntimeModelSettingsStatus = {
    state: "initializing", saved_revision: null, effective_revision: null, error: null,
  };
  /** Efforts each alias accepted, from the last model-info this coordinator applied; kept out of ModelConfiguration. */
  private efforts = new Map<string, readonly LrmReasoningEffort[]>();

  constructor(private readonly client: Client,
    private readonly configure: (config: ModelConfiguration) => Promise<AppliedConfig>,
    private readonly retryDelays: readonly number[] = [1_000, 2_000, 4_000]) {}

  status(): RuntimeModelSettingsStatus { return structuredClone(this.current); }
  /** Efforts a turn may request for ``alias``; empty for auto or an alias that is not ready. */
  reasoningEfforts(alias: string): readonly LrmReasoningEffort[] { return this.efforts.get(alias) ?? []; }
  get accepting(): boolean {
    return !this.abort.signal.aborted && !this.validationRequired &&
      this.current.state !== "initializing" && this.current.error === null;
  }

  assertAccepting(): void {
    if (!this.accepting) throw new AdmissionError();
  }

  admissionStatus(): { accepting: boolean; reason: "model_settings_unavailable" | "model_settings_applying" | null } {
    const accepting = this.accepting;
    return { accepting, reason: !accepting ? "model_settings_unavailable" :
      this.current.state === "applying" ? "model_settings_applying" : null };
  }

  async initialize(): Promise<void> {
    this.requestApply();
    while (this.task) await this.task;
    this.assertAccepting();
    this.initialized = true;
  }

  requestApply(metadataChanged = false): void {
    if (this.abort.signal.aborted) return;
    this.cancelRetry();
    this.retryAttempt = 0;
    this.validationRequired ||= metadataChanged;
    this.dirty = true;
    if (!this.task) this.current.state = "pending";
    this.schedule();
  }

  async enter(): Promise<() => void> {
    while (this.task) await this.task;
    this.assertAccepting();
    return this.lease();
  }

  /** Reload may interrupt active turns even while their model metadata needs revalidation. */
  async holdForReload(): Promise<() => void> {
    while (this.task) await this.task;
    if (this.abort.signal.aborted) throw new AdmissionError();
    return this.lease();
  }

  private lease(): () => void {
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      this.schedule();
    };
  }

  private schedule(): void {
    if (!this.dirty || this.active || this.task || this.abort.signal.aborted) return;
    this.current.state = "applying";
    this.task = this.reconcile().then(() => {
      this.task = undefined;
      if (this.abort.signal.aborted) return;
      this.current.error = null;
      this.retryAttempt = 0;
      if (!this.dirty) this.validationRequired = false;
      this.current.state = this.dirty ? "pending" : "idle";
      this.schedule();
    }, (error: unknown) => {
      this.task = undefined;
      if (this.abort.signal.aborted) return;
      const code = error instanceof LrmError ? RuntimeModelSettingsErrorCodeSchema.safeParse(error.code).data : undefined;
      this.current.error = error instanceof LrmError && code && code !== "model_settings_failed"
        ? { code, message: error.message }
        : { code: "model_settings_failed", message: "Model settings synchronization failed" };
      this.current.state = "failed";
      log.error("model_settings.failed", { code: this.current.error.code, ...errorFields(error) });
      if (this.dirty) this.schedule();
      else this.retry(error);
    });
  }

  private retry(error: unknown): void {
    if (!this.initialized || !(error instanceof LrmError) ||
        !["lrm_timeout", "lrm_unavailable", "storage_unavailable", "service_stopping"].includes(error.code)) return;
    const delay = this.retryDelays[this.retryAttempt];
    if (delay === undefined) {
      log.error("model_settings.retry_exhausted", { attempts: this.retryAttempt, code: error.code });
      return;
    }
    this.retryAttempt++;
    log.warn("model_settings.retry_scheduled", { attempt: this.retryAttempt, delay_ms: delay, code: error.code });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.abort.signal.aborted) return;
      this.dirty = true;
      this.schedule();
    }, delay);
  }

  private cancelRetry(): void {
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private async reconcile(): Promise<void> {
    const started = Date.now();
    while (this.dirty && !this.abort.signal.aborted) {
      this.dirty = false;
      const signal = this.abort.signal;
      let settings = await this.client.modelInfo(signal);
      this.current.saved_revision = settings.saved_revision;
      this.current.effective_revision = settings.effective_revision;
      if (settings.pending) {
        settings = await this.client.apply(signal);
        if (settings.pending) throw new LrmError("lrm_invalid_response", 502, "LRM did not apply its saved settings");
        this.current.saved_revision = settings.saved_revision;
        this.current.effective_revision = settings.effective_revision;
      }
      const config = modelConfiguration(settings);
      // A save may finish during apply or metadata reads. Stay fenced until the latest state agrees.
      const latest = await this.client.modelInfo(signal);
      this.current.saved_revision = latest.saved_revision;
      this.current.effective_revision = latest.effective_revision;
      if (latest.pending || settings.saved_revision !== latest.saved_revision ||
          settings.effective_revision !== latest.effective_revision) this.dirty = true;
      if (this.dirty) continue;
      const applied = await this.configure(config);
      if (applied.status !== "applied" || applied.revision !== config.revision) {
        throw new LrmError("model_configuration_not_applied", 503, "The agent did not apply LRM model windows");
      }
      this.efforts = new Map(settings.aliases.flatMap((item) => item.reasoning_efforts ? [[item.alias, item.reasoning_efforts]] : []));
      log.info("model_settings.synced", { revision: config.revision, effective_revision: latest.effective_revision,
        models: config.models.map((model) => model.id).join(",") || "none", duration_ms: Date.now() - started });
    }
  }

  async close(): Promise<void> {
    this.cancelRetry();
    this.abort.abort();
    this.current.state = "stopped";
    await this.task;
  }
}
