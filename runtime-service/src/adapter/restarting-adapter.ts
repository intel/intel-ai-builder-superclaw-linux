// SPDX-License-Identifier: Apache-2.0
import { AdapterError } from "./errors";
import { checkModelConfig } from "./model-configuration";
import type { AdapterContext, AdapterFailure, AdapterReadiness, AgentAdapter, AppliedConfig, ModelConfiguration, ProjectExtensionLayout } from "./types";

/** Opt-in configuration replacement, never automatic recovery of a crashed agent. */
export class RestartingAdapter implements AgentAdapter {
  readonly failure: Promise<AdapterFailure>;
  private resolveFailure!: (failure: AdapterFailure) => void;
  private fault?: AdapterFailure;
  private current?: AgentAdapter;
  private retiring?: AgentAdapter;
  private context?: AdapterContext;
  private config?: ModelConfiguration;
  private transition?: Promise<unknown>;
  private closing = false;
  private stopped?: Promise<void>;
  private operations = 0;
  private prompts = 0;
  private drained?: () => void;

  /**
   * `dispose` runs once the Adapter has stopped, for what outlives each native replacement, such as the schedule callback channel.
   * `extensionLayout` is the replacements' layout; Runtime needs it before the first native agent exists.
   */
  constructor(private readonly create: (config: ModelConfiguration | undefined) => AgentAdapter,
    private readonly dispose?: () => void | Promise<void>, readonly extensionLayout?: ProjectExtensionLayout) {
    this.failure = new Promise((resolve) => { this.resolveFailure = resolve; });
  }

  private fail(failure: AdapterFailure): void {
    if (this.closing || this.fault) return;
    this.fault = failure;
    this.resolveFailure(failure);
  }

  private check(): void {
    if (this.closing) throw new AdapterError("execution_interrupted");
    if (this.fault) throw new AdapterError("not_ready");
  }

  private async launch(): Promise<AdapterReadiness> {
    this.check();
    if (!this.context) throw new AdapterError("not_ready");
    const agent = this.current = this.create(this.config ? structuredClone(this.config) : undefined);
    void agent.failure.then((failure) => {
      if (this.current === agent) this.fail(failure);
    }, () => {
      if (this.current === agent) this.fail(new AdapterError("process_exited").safe());
    });
    const ready = await agent.start(this.context);
    this.check();
    if (!ready.ready) throw new AdapterError("startup_failed");
    return ready;
  }

  async start(context: AdapterContext): Promise<AdapterReadiness> {
    this.check();
    if (this.context) throw new AdapterError("invalid_input");
    this.context = { ...context };
    const task = this.launch();
    this.transition = task;
    try { return await task; }
    catch (error) {
      this.fail(error instanceof AdapterError ? error.safe() : new AdapterError("startup_failed").safe());
      await this.stop();
      throw error instanceof AdapterError ? error : new AdapterError("startup_failed");
    } finally { if (this.transition === task) this.transition = undefined; }
  }

  private async use<T>(work: (agent: AgentAdapter) => Promise<T>, prompt = false, interaction = false): Promise<T> {
    while (this.transition) {
      // An in-flight event sink must not wait on the replacement that is draining it.
      if (interaction && this.retiring) throw new AdapterError("execution_interrupted");
      await this.transition;
    }
    this.check();
    if (!this.current) throw new AdapterError("not_ready");
    this.operations++;
    if (prompt) this.prompts++;
    try { return await work(this.current); }
    finally {
      if (prompt) this.prompts--;
      if (--this.operations === 0) { this.drained?.(); this.drained = undefined; }
    }
  }

  async readiness(): Promise<AdapterReadiness> {
    if (this.closing || this.fault || this.transition || !this.current) {
      return { ready: false, reason: this.fault ?? new AdapterError("not_ready").safe() };
    }
    return this.use((agent) => agent.readiness());
  }

  createThread: AgentAdapter["createThread"] = (input) => this.use((agent) => agent.createThread(input));
  loadedSkills: NonNullable<AgentAdapter["loadedSkills"]> = () => this.use((agent) => {
    if (!agent.loadedSkills) throw new AdapterError("unsupported_config");
    return agent.loadedSkills();
  });
  readonly projectMcp: NonNullable<AgentAdapter["projectMcp"]> = {
    list: (files) => this.use((agent) => {
      if (!agent.projectMcp) throw new AdapterError("unsupported_config");
      return agent.projectMcp.list(files);
    }),
    put: (files, name, input) => this.use((agent) => {
      if (!agent.projectMcp) throw new AdapterError("unsupported_config");
      return agent.projectMcp.put(files, name, input);
    }),
    remove: (files, name) => this.use((agent) => {
      if (!agent.projectMcp) throw new AdapterError("unsupported_config");
      return agent.projectMcp.remove(files, name);
    }),
  };
  history: AgentAdapter["history"] = (handle, options) => this.use((agent) => agent.history(handle, options));
  traceMessage: AgentAdapter["traceMessage"] = (handle, agentRef, messageRef) =>
    this.use((agent) => agent.traceMessage(handle, agentRef, messageRef));
  childOutcome: AgentAdapter["childOutcome"] = (handle, childRef, start, otherStarts, maxMessages) =>
    this.use((agent) => agent.childOutcome(handle, childRef, start, otherStarts, maxMessages));
  prompt: AgentAdapter["prompt"] = (handle, input, sink, signal) =>
    this.use((agent) => agent.prompt(handle, input, sink, signal), true);
  cancel: AgentAdapter["cancel"] = (handle) => this.use((agent) => agent.cancel(handle), false, true);
  /** A retiring Adapter still owns the executions it is draining. */
  queueOwners: AgentAdapter["queueOwners"] = (calls) =>
    new Map([...this.retiring?.queueOwners(calls) ?? [], ...this.current?.queueOwners(calls) ?? []]);
  replyApproval: AgentAdapter["replyApproval"] = (ref, decision, denial) => this.use((agent) => agent.replyApproval(ref, decision, denial), false, true);
  replyQuestion: AgentAdapter["replyQuestion"] = (ref, reply) => this.use((agent) => agent.replyQuestion(ref, reply), false, true);
  threadTitle: AgentAdapter["threadTitle"] = (handle) => this.use((agent) => agent.threadTitle(handle));
  deleteThread: AgentAdapter["deleteThread"] = (handle) => this.use((agent) => agent.deleteThread(handle));
  trimThread: NonNullable<AgentAdapter["trimThread"]> = (handle, before) =>
    this.use((agent) => agent.trimThread ? agent.trimThread(handle, before) : Promise.resolve(false));

  private async replaceNative(config = this.config, interrupt = false): Promise<void> {
    // Detach before stopping: expected exit/SSE termination must not kill Runtime.
    this.retiring = this.current;
    this.current = undefined;
    await this.retiring?.stop();
    if (interrupt && this.operations) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          this.drained = resolve;
          timer = setTimeout(() => reject(new AdapterError("shutdown_failed")), 5000);
        });
      } finally { clearTimeout(timer); this.drained = undefined; }
    }
    this.retiring = undefined;
    this.check();
    this.config = config;
    await this.launch();
  }

  async reload(options?: { readonly interrupt?: boolean }): Promise<void> {
    while (this.transition) await this.transition;
    this.check();
    if (!this.context || !this.current) throw new AdapterError("not_ready");
    if (this.prompts && !options?.interrupt) throw new AdapterError("busy");
    const replace = async () => {
      if (this.operations && !options?.interrupt) await new Promise<void>((resolve) => { this.drained = resolve; });
      this.check();
      await this.replaceNative(this.config, options?.interrupt);
    };
    const task = replace();
    this.transition = task;
    try { await task; }
    catch (error) {
      if (!this.closing) {
        this.fail(error instanceof AdapterError ? error.safe() : new AdapterError("startup_failed").safe());
        await this.current?.stop();
      }
      throw error instanceof AdapterError ? error : new AdapterError("startup_failed");
    } finally { if (this.transition === task) this.transition = undefined; }
  }

  async applyModelConfig(config: ModelConfiguration): Promise<AppliedConfig> {
    checkModelConfig(config);
    const next = structuredClone(config);
    while (this.transition) await this.transition;
    this.check();
    if (!this.context) {
      this.config = next;
      return { status: "applied", revision: next.revision };
    }
    if (this.prompts) throw new AdapterError("busy");
    let replacing = false;
    const replace = async () => {
      if (this.operations) await new Promise<void>((resolve) => { this.drained = resolve; });
      this.check();
      if (!this.current) throw new AdapterError("not_ready");
      const applied = await this.current.applyModelConfig(next);
      this.check();
      if (applied.status === "applied") {
        this.config = next;
        return applied;
      }
      if (applied.reason !== "non_disruptive_reload_unavailable") return applied;
      replacing = true;
      await this.replaceNative(next);
      return { status: "applied", revision: next.revision } as const;
    };
    const task = replace();
    this.transition = task;
    try {
      return await task;
    } catch (error) {
      if (!replacing) throw error;
      if (!this.closing) {
        this.fail(error instanceof AdapterError ? error.safe() : new AdapterError("startup_failed").safe());
        await this.current?.stop();
      }
      throw error instanceof AdapterError ? error : new AdapterError("startup_failed");
    } finally { if (this.transition === task) this.transition = undefined; }
  }

  stop(): Promise<void> {
    if (this.stopped) return this.stopped;
    this.closing = true;
    return this.stopped = (async () => {
      const [current, retiring, transition] = await Promise.allSettled([
        this.current?.stop(), this.retiring?.stop(), this.transition,
      ]);
      await this.dispose?.();
      if (current.status === "rejected" || retiring.status === "rejected") throw new AdapterError("shutdown_failed");
      if (transition.status === "rejected" && !this.fault &&
          !(transition.reason instanceof AdapterError && transition.reason.code === "execution_interrupted")) {
        throw new AdapterError("shutdown_failed");
      }
    })();
  }
}
