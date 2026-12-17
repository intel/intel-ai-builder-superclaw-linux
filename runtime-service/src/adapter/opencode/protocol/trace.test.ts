// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { spanOutcome } from "./trace";

const redact = (text: string) => text;
const tokens = { input: 10, output: 2, reasoning: 1, cache: { read: 30, write: 0 } };
const user = { info: { role: "user" }, parts: [] };
const answer = (info: Record<string, unknown>) =>
  ({ info: { role: "assistant", time: { created: 1, completed: 2 }, finish: "stop", tokens, ...info }, parts: [] });

describe("a child's span outcome", () => {
  test("a compaction summary counts for tokens but does not decide the outcome", () => {
    expect(spanOutcome([user, answer({ finish: "tool-calls" }), answer({ summary: true })], redact))
      .toEqual({ outcome: "unfinished", error: null, tokens: { input: 20, output: 4, reasoning: 2, cacheRead: 60, cacheWrite: 0, complete: false } });
  });
  test("a call without token counts leaves the sums incomplete, and none at all leaves them null", () => {
    expect(spanOutcome([user, answer({ tokens: undefined }), answer({})], redact))
      .toEqual({ outcome: "completed", error: null, tokens: { input: 10, output: 2, reasoning: 1, cacheRead: 30, cacheWrite: 0, complete: false } });
    expect(spanOutcome([user, answer({ tokens: undefined })], redact)).toEqual({ outcome: "completed", error: null, tokens: null });
  });
  test("an aborted last call is cancelled", () => {
    expect(spanOutcome([user, answer({ error: { name: "MessageAbortedError" } })], redact))
      .toMatchObject({ outcome: "cancelled", error: { code: "execution_interrupted" } });
  });
});
