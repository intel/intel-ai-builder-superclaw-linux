// SPDX-License-Identifier: Apache-2.0
// Contract-shaped Runtime test double; never used as a production Adapter.
import type { AdapterFailure, AgentAdapter, ThreadHandle, TurnOutcome } from "../../adapter/types";

const usage = { correlations: [], complete: false } as const;
export const completed = (reply: string): TurnOutcome => ({ status: "completed", reply, usage });
export const failed = (code: AdapterFailure["code"], message: string): TurnOutcome => ({ status: "failed", error: { code, message }, reply: "", usage });
export const interrupted = (code: AdapterFailure["code"] = "execution_interrupted"): TurnOutcome => ({ status: "interrupted", error: { code, message: "Native execution was interrupted" }, reply: "", usage });

type Overrides = Partial<Omit<AgentAdapter, "createThread">> & { createThread?: () => Promise<string> };
export function fakeAdapter(overrides: Overrides = {}): AgentAdapter {
  const { createThread, ...methods } = overrides;
  return {
    failure: new Promise(() => {}),
    start: async () => ({ ready: true, version: null }),
    readiness: async () => ({ ready: true, version: null }),
    createThread: async () => (createThread ? await createThread() : "fixture") as ThreadHandle,
    history: async () => ({ items: [], nextCursor: null }),
    threadTitle: async () => null,
    traceMessage: async () => ({ role: "assistant", createdAt: 0, model: null, tokens: null, finishReason: null, callError: null,
      reasoningEffort: null, firstOutputMs: null, parts: [] }),
    childOutcome: async () => ({ outcome: "unfinished", error: null, tokens: null }),
    prompt: async () => completed("fixture"),
    cancel: async () => ({ requested: true, stopped: false, reason: "native_ack_only" }),
    queueOwners: () => new Map(),
    replyApproval: async () => {},
    replyQuestion: async () => {},
    deleteThread: async () => ({ deleted: true, executionStopped: "unconfirmed" }),
    applyModelConfig: async (config) => ({ status: "applied", revision: config.revision }),
    stop: async () => {},
    ...methods,
  };
}
