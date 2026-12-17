// SPDX-License-Identifier: Apache-2.0
import { LRM_ALIASES, LrmInstanceModelSettingsUpdateSchema, type LrmInstanceModelSettingsView,
  type LrmInstanceInternalModelInfo, type LrmReasoningEffort } from "@superclaw/contracts";
import { LrmManagement } from "../lrm";

type Settings = LrmInstanceModelSettingsView["saved"];

/** HTTP contract fixture; never a substitute for native-Linux LRM persistence acceptance. */
export class LrmFixture {
  saved: Settings = { local: null, cloud: null, routing_balance: 0 };
  effective: Settings = structuredClone(this.saved);
  savedRevision = 0;
  effectiveRevision = 0;
  context = 196608;
  output = 8192;
  /** Efforts the local model accepted, reported for local-model and cloud-model once ready; auto reports none. */
  efforts: LrmReasoningEffort[] = ["model_default"];
  patchCalls = 0;
  applyCalls = 0;
  failApply = false;
  losePatchResponse = false;
  beforeApply?: () => Promise<void>;
  beforeInfoResponse?: (info: LrmInstanceInternalModelInfo) => Promise<void>;
  readonly server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => this.fetch(req) });
  readonly client = new LrmManagement(`http://127.0.0.1:${this.server.port}`);

  save(model: string | null): void {
    this.saved = { ...this.saved, local: model === null ? null : { model_id: model, reasoning_effort: "model_default" } };
    this.savedRevision++;
  }

  view(): LrmInstanceModelSettingsView {
    return { saved: structuredClone(this.saved), effective: structuredClone(this.effective),
      pending: JSON.stringify(this.saved) !== JSON.stringify(this.effective),
      aliases: this.info().aliases.map(({ alias, status, window, reasoning_effort, reasoning_efforts }) =>
        ({ alias, status, context: window?.context ?? null, reasoning_effort, reasoning_efforts })) };
  }

  info(): LrmInstanceInternalModelInfo {
    return {
      contract_version: 1, saved_revision: this.savedRevision, effective_revision: this.effectiveRevision,
      pending: JSON.stringify(this.saved) !== JSON.stringify(this.effective),
      aliases: LRM_ALIASES.map((alias) => ({
        alias, status: this.effective.local ? "ready" : "model_not_configured",
        model: this.effective.local ? { upstream_id: "local", model_id: this.effective.local.model_id } : null,
        window: this.effective.local ? {
          upstream_id: "local", model_id: this.effective.local.model_id, tokenizer: "unknown",
          context: this.context, output_reserve: this.output, safety: 1024, usable: this.context - this.output - 1024,
          max_output: Math.min(32768, this.context - 1024), source: "deployment",
        } : null,
        vision: null,
        reasoning_effort: this.effective.local && alias !== "auto" ? this.effective.local.reasoning_effort : null,
        reasoning_efforts: this.effective.local && alias !== "auto" ? [...this.efforts] : null,
      })),
    };
  }

  private async fetch(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (path === "/llm-router/v1/model-settings" && req.method === "GET") return Response.json(this.view());
    if (path === "/llm-router/v1/model-settings" && req.method === "PATCH") {
      this.patchCalls++;
      const update = LrmInstanceModelSettingsUpdateSchema.safeParse(await req.json());
      if (!update.success) return Response.json({ error: { code: "invalid_request", message: "Invalid settings" } }, { status: 422 });
      if ("local" in update.data && update.data.local !== undefined) {
        this.saved.local = update.data.local && { ...update.data.local, reasoning_effort: update.data.local.reasoning_effort ?? "model_default" };
      }
      if ("cloud" in update.data && update.data.cloud !== undefined) {
        this.saved.cloud = update.data.cloud && { ...update.data.cloud, reasoning_effort: update.data.cloud.reasoning_effort ?? "model_default" };
      }
      if ("routing_balance" in update.data && update.data.routing_balance !== undefined) this.saved.routing_balance = update.data.routing_balance;
      this.savedRevision++;
      return this.losePatchResponse ? new Response("Lost response", { status: 500 }) : Response.json(this.view());
    }
    if (path === "/llm-router/v1/model-settings/apply" && req.method === "POST") {
      this.applyCalls++;
      await this.beforeApply?.();
      if (this.failApply) return Response.json({ error: { code: "storage_unavailable", message: "Settings unavailable" } }, { status: 503 });
      this.effective = structuredClone(this.saved);
      this.effectiveRevision = this.savedRevision;
      return this.infoResponse();
    }
    if (path === "/llm-router/v1/model-info" && req.method === "GET") return this.infoResponse();
    return Response.json({ error: { code: "upstream_not_found", message: "Unknown fixture route" } }, { status: 404 });
  }

  private async infoResponse(): Promise<Response> {
    const info = this.info();
    await this.beforeInfoResponse?.(info);
    return Response.json(info);
  }

  close(): void { this.server.stop(true); }
}
