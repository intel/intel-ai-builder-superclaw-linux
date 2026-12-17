// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import type { AdapterEvent } from "../../types";
import { Execution } from "./execution";
import { References } from "./refs";

test("only the owned running question tool can request interaction, and published labels are safely redacted", async () => {
  const refs = new References({ userid: "user", home: "/fixtures/user-home", workspace: "/workspace" });
  const events: AdapterEvent[] = [];
  const execution = new Execution("root", "input", refs, (event) => { events.push(event); }, (value) => value.replaceAll("fixture-secret", "[REDACTED]"), "/workspace");
  await execution.info({ id: "assistant", sessionID: "root", role: "assistant", parentID: "input" });
  const request = { id: "que_one", sessionID: "root", tool: { messageID: "assistant", callID: "call" },
    questions: [{ header: "fixture-secret", question: "Select fixture-secret", options: [
      { label: "fixture-secret", description: "description" }, { label: "[REDACTED]", description: "literal placeholder" },
    ], custom: false }] };
  await execution.event({ type: "question.asked", properties: request });
  await execution.event({ type: "message.part.updated", properties: { part: { id: "part", sessionID: "root", messageID: "assistant", type: "tool", tool: "question", callID: "call", state: { status: "running" } } } });
  await execution.event({ type: "question.asked", properties: { ...request, id: "wrong", tool: { messageID: "assistant", callID: "wrong" } } });
  await execution.event({ type: "question.asked", properties: { ...request, sessionID: "other" } });
  await execution.event({ type: "question.asked", properties: request });
  await execution.event({ type: "question.asked", properties: request });
  await execution.delivered(new AbortController().signal);
  const requested = events.filter((event) => event.type === "question.requested");
  expect(requested).toHaveLength(1);
  expect(JSON.stringify(events)).not.toContain("fixture-secret");
  expect(requested[0].questions[0].options.map((option) => option.label)).toEqual(["1. [REDACTED]", "2. [REDACTED]"]);
  expect(execution.questions.claim(requested[0].questionRef, { decision: "answer", answers: [["1. [REDACTED]"]] })).toEqual({ id: "que_one", answers: [["fixture-secret"]] });
  const other = new References({ userid: "other", home: "/fixtures/user-home", workspace: "/workspace" });
  expect(() => other.questionTarget(requested[0].questionRef)).toThrow();
  execution.questions.close(requested[0].questionRef, "answered");
  await execution.event({ type: "question.replied", properties: { sessionID: "root", requestID: "que_one", answers: [["fixture-secret"]] } });
  await execution.delivered(new AbortController().signal);
  expect(events.filter((event) => event.type === "question.resolved")).toHaveLength(1);
  execution.close();
});

test("an owned question arriving after cancellation is cleaned once without reopening interaction", async () => {
  const refs = new References({ userid: "user", home: "/fixtures/user-home", workspace: "/workspace" });
  const events: AdapterEvent[] = [];
  const execution = new Execution("root", "input", refs, (event) => { events.push(event); }, (value) => value, "/workspace");
  await execution.info({ id: "assistant", sessionID: "root", role: "assistant", parentID: "input" });
  await execution.event({ type: "message.part.updated", properties: { part: { id: "part", sessionID: "root", messageID: "assistant", type: "tool", tool: "question", callID: "call", state: { status: "running" } } } });
  execution.cancelRequested = true;
  const properties = { id: "que_late", sessionID: "root", tool: { messageID: "assistant", callID: "call" },
    questions: [{ header: "Late", question: "Late fixture?", options: [] }] };
  await execution.event({ type: "question.asked", properties });
  expect(execution.questions.takeCancellations()).toEqual(["que_late"]);
  await execution.event({ type: "question.asked", properties });
  expect(execution.questions.takeCancellations()).toEqual([]);
  await execution.delivered(new AbortController().signal);
  expect(events.some((event) => event.type === "question.requested" || event.type === "question.resolved")).toBe(false);
  execution.close();
});
