// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeScheduleCreateRequest } from "@superclaw/contracts";
import { AdapterError } from "../adapter/errors";
import type { AdapterEvent, AgentRef, EventSink, MessageRef, QuestionRef, QuestionReply, TurnOutcome } from "../adapter/types";
import { LOG_LEVEL_ENV, setLogSink } from "../log";
import { RuntimeExecution } from "./execution";
import { runtimeHttp } from "./http";
import { RuntimeStore } from "./store";
import { completed, fakeAdapter, failed, interrupted } from "./testing/fake-adapter";
import { endMemoryRuntimes, memoryRuntime, until } from "./testing/memory-fixture";

type QuestionRequest = Extract<AdapterEvent, { type: "question.requested" }>;
const prompt = { header: "Format", question: "Which format?", options: [{ label: "PDF", description: "Portable" }, { label: "DOCX", description: "Editable" }],
  multiple: false, custom: false };
const asked = (ref = "native-question"): QuestionRequest => ({ type: "question.requested", questionRef: ref as QuestionRef,
  agentRef: "native-agent" as AgentRef, questions: [prompt], callRef: "native-call" });
const nativeResolved = (resolution: "answered" | "rejected" | "canceled", ref = "native-question"): AdapterEvent => ({
  type: "question.resolved", questionRef: ref as QuestionRef, agentRef: "native-agent" as AgentRef, resolution });

const homes: string[] = [];
afterEach(() => {
  for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true });
  endMemoryRuntimes();
});
const tick = async () => { for (let i = 0; i < 10; i++) await Bun.sleep(2); };

/** A turn whose agent asks through `sink` and ends when `finish` is called. */
async function asking(replyQuestion: (ref: QuestionRef, reply: QuestionReply) => Promise<void> = async () => {},
  options: ConstructorParameters<typeof RuntimeExecution>[3] = {}) {
  const path = mkdtempSync(join(tmpdir(), "runtime-questions-"));
  homes.push(path);
  const store = new RuntimeStore(path);
  let sink!: EventSink;
  let finish!: (outcome: TurnOutcome) => void;
  const outcome = new Promise<TurnOutcome>((resolve) => { finish = resolve; });
  const adapter = fakeAdapter({ createThread: async () => "native-session",
    prompt: async (_handle, _input, accept, signal) => {
      sink = accept;
      signal?.addEventListener("abort", () => finish(interrupted()));
      return outcome;
    }, replyQuestion });
  const runtime = new RuntimeExecution(store, adapter, "boot", options);
  const turn = runtime.submit("hi", undefined, "auto", randomUUID());
  await tick();
  const reply = async () => { finish(completed("done")); await runtime.waitForIdle(); };
  const end = async () => { await reply(); store.close(); };
  const stop = async () => { finish(failed("incomplete_reply", "no reply")); await runtime.waitForIdle(); };
  return { store, runtime, turn, sink: (event: AdapterEvent) => sink(event), reply, end, stop };
}

test("an asked question is listed and published, an answer reaches the agent once, and a second reply is closed", async () => {
  const sent: string[] = [];
  const { runtime, turn, sink, store, end } = await asking(async (ref, reply) => { sent.push(`${ref}:${JSON.stringify(reply)}`); });
  await sink(asked());
  const [question] = runtime.pendingQuestions(turn.id);
  expect(question).toMatchObject({ turn_id: turn.id, questions: [prompt], tool_call_id: store.publicRef(turn.id, "call", "native-call") });
  expect(runtime.events.read(turn.id, 0).events.map((event) => event.data)).toEqual([{ type: "question.requested",
    question_id: question!.id, agent_ref: question!.agent_ref!, tool_call_id: question!.tool_call_id, questions: [prompt] }]);

  expect(await runtime.replyQuestion(turn.id, question!.id, { reply: "answer", answers: [["PDF"]] })).toBe("answer");
  expect(sent).toEqual([`native-question:${JSON.stringify({ decision: "answer", answers: [["PDF"]] })}`]);
  expect(runtime.pendingQuestions(turn.id)).toEqual([]);
  expect(runtime.events.read(turn.id, 0).events.at(-1)?.data).toEqual({ type: "question.resolved", question_id: question!.id,
    agent_ref: question!.agent_ref!, reply: "answer" });
  await expect(runtime.replyQuestion(turn.id, question!.id, { reply: "reject" })).rejects.toMatchObject({ code: "question_closed" });
  expect(JSON.stringify(runtime.events.read(turn.id, 0).events)).not.toMatch(/native-(question|agent|call)/);
  await end();
});

test("a rejected question tells the agent the user declined, publishes the rejection, and the turn ends with the agent's reply", async () => {
  const sent: QuestionReply[] = [];
  const { runtime, turn, sink, store, reply } = await asking(async (_ref, sentReply) => { sent.push(sentReply); });
  await sink(asked());
  const id = runtime.pendingQuestions(turn.id)[0]!.id;
  await runtime.replyQuestion(turn.id, id, { reply: "reject" });
  expect(sent).toEqual([{ decision: "reject", rejection: { by: "user" } }]);
  expect(runtime.events.read(turn.id, 0).events.at(-1)?.data).toMatchObject({ type: "question.resolved", reply: "reject" });
  await reply();
  expect(store.getTurn(turn.id)).toMatchObject({ status: "completed", finalReply: "done" });
  store.close();
});

test("an agent that still stops without a reply after a rejection fails the turn like any incomplete reply", async () => {
  const { runtime, turn, sink, store, stop } = await asking();
  await sink(asked());
  await runtime.replyQuestion(turn.id, runtime.pendingQuestions(turn.id)[0]!.id, { reply: "reject" });
  await stop();
  expect(store.getTurn(turn.id)).toMatchObject({ status: "failed", errorCode: "incomplete_reply" });
  store.close();
});

test("answers the agent refuses leave the question open for another answer", async () => {
  let calls = 0;
  const { runtime, turn, sink, end } = await asking(async () => { if (++calls === 1) throw new AdapterError("invalid_input"); });
  await sink(asked());
  const id = runtime.pendingQuestions(turn.id)[0]!.id;
  await expect(runtime.replyQuestion(turn.id, id, { reply: "answer", answers: [["PDF", "DOCX"]] }))
    .rejects.toMatchObject({ code: "question_answer_invalid" });
  expect(runtime.pendingQuestions(turn.id)).toHaveLength(1);
  await runtime.replyQuestion(turn.id, id, { reply: "answer", answers: [["PDF"]] });
  expect(calls).toBe(2);
  await end();
});

test("a second reply while one is being sent is busy", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { runtime, turn, sink, end } = await asking(() => gate);
  await sink(asked());
  const id = runtime.pendingQuestions(turn.id)[0]!.id;
  const first = runtime.replyQuestion(turn.id, id, { reply: "answer", answers: [["PDF"]] });
  await expect(runtime.replyQuestion(turn.id, id, { reply: "reject" })).rejects.toMatchObject({ code: "question_busy" });
  release();
  await first;
  await end();
});

test("an unanswered question is rejected as unanswered when it expires, a later reply is closed, and the agent replies", async () => {
  const sent: QuestionReply[] = [];
  const { runtime, turn, sink, store, reply } = await asking(async (_ref, sentReply) => { sent.push(sentReply); }, { questionTimeoutMs: 30 });
  await sink(asked());
  const id = runtime.pendingQuestions(turn.id)[0]!.id;
  await Bun.sleep(80);
  expect(sent).toEqual([{ decision: "reject", rejection: { by: "timeout", waitedMs: 30 } }]);
  expect(runtime.events.read(turn.id, 0).events.at(-1)?.data).toEqual({ type: "question.expired", question_id: id,
    agent_ref: expect.any(String) });
  expect(runtime.pendingQuestions(turn.id)).toEqual([]);
  await expect(runtime.replyQuestion(turn.id, id, { reply: "answer", answers: [["PDF"]] })).rejects.toMatchObject({ code: "question_closed" });
  await reply();
  expect(store.getTurn(turn.id)?.status).toBe("completed");
  store.close();
});

test("an expiry the agent reports as already closed is not retried", async () => {
  let calls = 0;
  const { runtime, turn, sink, end } = await asking(async () => { calls++; throw new AdapterError("question_closed"); }, { questionTimeoutMs: 20 });
  await sink(asked());
  await Bun.sleep(1200);
  expect(calls).toBe(1);
  expect(runtime.pendingQuestions(turn.id)).toEqual([]);
  expect(runtime.events.read(turn.id, 0).events.map((event) => event.type)).toEqual(["question.requested"]);
  await end();
});

test("a reply that may not have reached the agent is no longer listed; its late confirmation is published", async () => {
  const { runtime, turn, sink, end } = await asking(async () => { throw new AdapterError("transport_failed"); });
  await sink(asked());
  const id = runtime.pendingQuestions(turn.id)[0]!.id;
  await expect(runtime.replyQuestion(turn.id, id, { reply: "answer", answers: [["PDF"]] })).rejects.toMatchObject({ code: "upstream_failed" });
  expect(runtime.pendingQuestions(turn.id)).toEqual([]);
  await expect(runtime.replyQuestion(turn.id, id, { reply: "reject" })).rejects.toMatchObject({ code: "question_closed" });
  await sink(nativeResolved("answered"));
  expect(runtime.events.read(turn.id, 0).events.at(-1)?.data).toMatchObject({ type: "question.resolved", question_id: id, reply: "answer" });
  await end();
});

test("after a reply of unknown delivery, the agent going on confirms it and the turn is not cancelled at expiry", async () => {
  const { runtime, turn, sink, store, end } = await asking(async () => { throw new AdapterError("transport_failed"); }, { questionTimeoutMs: 40 });
  await sink(asked());
  const id = runtime.pendingQuestions(turn.id)[0]!.id;
  await expect(runtime.replyQuestion(turn.id, id, { reply: "answer", answers: [["PDF"]] })).rejects.toMatchObject({ code: "upstream_failed" });
  await sink({ type: "assistant.text.delta", agentRef: "native-agent" as AgentRef, messageRef: "native-message" as MessageRef,
    partRef: "native-part", text: "Converting" });
  expect(runtime.events.read(turn.id, 0).events.map((event) => event.data)).toContainEqual(expect.objectContaining({ type: "question.resolved", question_id: id, reply: "answer" }));
  await Bun.sleep(80);
  expect(store.getTurn(turn.id)?.status).toBe("running");
  await end();
});

test("after a reply of unknown delivery, a delegated agent going on does not confirm it", async () => {
  const { runtime, turn, sink, store } = await asking(async () => { throw new AdapterError("transport_failed"); }, { questionTimeoutMs: 40 });
  await sink(asked());
  const id = runtime.pendingQuestions(turn.id)[0]!.id;
  await expect(runtime.replyQuestion(turn.id, id, { reply: "answer", answers: [["PDF"]] })).rejects.toMatchObject({ code: "upstream_failed" });
  await sink({ type: "tool.call.started", agentRef: "native-child" as AgentRef, callRef: "native-search", tool: "sc_search_web" });
  expect(runtime.events.read(turn.id, 0).events.map((event) => event.type)).not.toContain("question.resolved");
  await runtime.waitForIdle();
  expect(store.getTurn(turn.id)?.status).toBe("cancelled");
  store.close();
});

test("a reply that is never confirmed cancels its turn when the question expires", async () => {
  const { runtime, turn, sink, store } = await asking(async () => { throw new AdapterError("transport_failed"); }, { questionTimeoutMs: 40 });
  await sink(asked());
  const id = runtime.pendingQuestions(turn.id)[0]!.id;
  await expect(runtime.replyQuestion(turn.id, id, { reply: "reject" })).rejects.toMatchObject({ code: "upstream_failed" });
  await runtime.waitForIdle();
  expect(store.getTurn(turn.id)?.status).toBe("cancelled");
  store.close();
});

test("the end of a turn and the deletion of its thread close its questions without an event", async () => {
  const sent: QuestionReply[] = [];
  const { runtime, turn, sink, store } = await asking(async (_ref, reply) => { sent.push(reply); }, { questionTimeoutMs: 30 });
  await sink(asked());
  const id = runtime.pendingQuestions(turn.id)[0]!.id;
  await sink(nativeResolved("canceled"));
  expect(runtime.pendingQuestions(turn.id)).toEqual([]);
  await sink(asked("second"));
  const second = runtime.pendingQuestions(turn.id)[0]!.id;
  runtime.cancelTurn(turn.id);
  await runtime.waitForIdle();
  await Bun.sleep(60);
  expect(sent).toEqual([]);
  expect(runtime.events.read(turn.id, 0).events.map((event) => event.type)).toEqual(["question.requested", "question.requested", "turn.finished"]);
  for (const question of [id, second]) {
    await expect(runtime.replyQuestion(turn.id, question, { reply: "reject" })).rejects.toMatchObject({ code: "question_closed" });
  }
  await runtime.deleteThread(turn.threadId);
  await expect(runtime.replyQuestion(turn.id, id, { reply: "reject" })).rejects.toMatchObject({ code: "not_found" });
  store.close();
});

test("a scheduled run's question is rejected at once as unattended, never published, and the run goes on", async () => {
  const sent: QuestionReply[] = [];
  const rt = memoryRuntime({ adapter: { replyQuestion: async (_ref, reply) => { sent.push(reply); } },
    behave: async (_handle, _input, sink) => { await sink(asked()); return completed("done without an answer"); } });
  const schedule: RuntimeScheduleCreateRequest = { name: "Standup", prompt: "Summarise", schedule: { kind: "every", minutes: 60 }, model: "auto" };
  const created = rt.scheduler.create(schedule, { source: "api", key: "k" });
  const run = rt.scheduler.run(created.id, randomUUID());
  const ended = await until(() => rt.scheduler.runs(created.id).find((entry) => entry.id === run.id && entry.status === "completed"));
  await rt.execution.waitForIdle();
  expect(sent).toEqual([{ decision: "reject", rejection: { by: "unattended" } }]);
  expect(rt.execution.pendingQuestions(ended.turn_id!)).toEqual([]);
  expect(rt.execution.events.read(ended.turn_id!, 0).events.map((event) => event.type)).toEqual(["turn.finished"]);
  expect(rt.lines.some((line) => line.includes("question.unattended_rejected"))).toBe(true);
});

test("question and answer text never reach the log", async () => {
  const lines: string[] = [];
  const previous = setLogSink((line) => { lines.push(line); });
  process.env[LOG_LEVEL_ENV] = "DEBUG";
  try {
    const { runtime, turn, sink, end } = await asking();
    await sink({ ...asked(), questions: [{ ...prompt, question: "Private question", custom: true }] });
    const id = runtime.pendingQuestions(turn.id)[0]!.id;
    await runtime.replyQuestion(turn.id, id, { reply: "answer", answers: [["Private answer"]] });
    await end();
    expect(lines.some((line) => line.includes("question.answered"))).toBe(true);
    expect(lines.join("\n")).not.toMatch(/Private|Portable|PDF/);
  } finally {
    setLogSink(previous);
    delete process.env[LOG_LEVEL_ENV];
  }
});

test("HTTP questions validate the body, scope by turn and map closed and invalid replies", async () => {
  let calls = 0;
  const { runtime, turn, sink, store, end } = await asking(async (_ref, reply) => {
    if (++calls === 1) throw new AdapterError("invalid_input");
    expect(reply).toEqual({ decision: "answer", answers: [["DOCX"]] });
  });
  const server = Bun.serve({ port: 0, fetch: runtimeHttp({ store, execution: runtime,
    token: "secret", userid: "fixed", bootId: "boot", adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) }) });
  const send = (path: string, body?: object) => fetch(`http://127.0.0.1:${server.port}${path}`, {
    method: body ? "POST" : "GET", headers: { authorization: "Bearer secret", "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}) });
  try {
    await sink(asked());
    const path = `/v1/workspaces/default/turns/${turn.id}/questions`;
    const list = await (await send(path)).json() as { items: { id: string }[]; next_cursor: null };
    expect(list.items).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain("native");
    const id = list.items[0]!.id;
    expect((await send(`${path}/${id}`, { reply: "answer" })).status).toBe(400);
    expect((await send(`${path}/${randomUUID()}`, { reply: "reject" })).status).toBe(404);
    expect((await send(`/v1/workspaces/default/turns/${randomUUID()}/questions`)).status).toBe(404);
    expect((await send(`${path}/${id}`, { reply: "answer", answers: [["TXT"]] })).status).toBe(422);
    const answered = await send(`${path}/${id}`, { reply: "answer", answers: [["DOCX"]] });
    expect(answered.status).toBe(200);
    expect(await answered.json()).toEqual({ question_id: id, reply: "answer" });
    const closed = await send(`${path}/${id}`, { reply: "reject" });
    expect(closed.status).toBe(409);
    expect(await closed.json()).toMatchObject({ type: "urn:superclaw:question_closed" });
  } finally {
    server.stop(true);
    await end();
  }
});
