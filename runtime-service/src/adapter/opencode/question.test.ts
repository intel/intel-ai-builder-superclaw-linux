// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterEvent, QuestionRef } from "../types";
import { OpenCodeAdapter } from "./adapter";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function setup(environment?: Readonly<Record<string, string>>) {
  const root = await mkdtemp(join(tmpdir(), "sc-question-test-"));
  cleanups.push(() => rm(root, { force: true, recursive: true }));
  const context = { userid: "question-user", home: join(root, "home"), workspace: join(root, "workspace") };
  await mkdir(context.workspace);
  const adapter = new OpenCodeAdapter({ command: [process.execPath, fileURLToPath(new URL("./testing/native-server.ts", import.meta.url))], environment,
    // The fixture ignores provider configuration; without a router prompts short-circuit as provider_unset.
    router: { providerID: "router", baseURL: "http://127.0.0.1:1/v1", dataKey: "fixture-data-key", identityHeaders: (userid) => ({ "x-test-user": userid }) },
    modelConfig: { revision: "question", source: "phase1-simplified", models: [{ id: "auto", context: 65536, output: 8192 }] } });
  cleanups.push(() => adapter.stop());
  await adapter.start(context);
  const state = async (): Promise<{ questionReplies?: { decision: string; answers?: string[][] }[]; questionAttempts?: number }> => JSON.parse(await readFile(join(context.home, "fake-native.json"), "utf8"));
  return { adapter, state, context };
}
const answers = [["Second"], ["A", "B"], ["custom title"]];

test("root and child questions accept single/multiple/custom answers from the sink without an approval or deadlock", async () => {
  const { adapter, state } = await setup();
  for (const child of [false, true]) {
    const events: AdapterEvent[] = [];
    let ref: QuestionRef | undefined;
    const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: child ? "question child" : "question" }, async (event) => {
      events.push(event);
      if (event.type === "question.requested") {
        ref = event.questionRef;
        expect(event.questions).toHaveLength(3);
        const first = adapter.replyQuestion(ref, { decision: "answer", answers });
        await expect(adapter.replyQuestion(ref, { decision: "answer", answers })).rejects.toMatchObject({ code: "question_closed" });
        await first;
      }
    });
    expect(outcome).toMatchObject({ status: "completed", reply: "question answered" });
    const request = events.find((event) => event.type === "question.requested");
    expect(events.filter((event) => event.type === "question.resolved")).toMatchObject([{ questionRef: ref, agentRef: request?.agentRef, resolution: "answered" }]);
    expect(events.some((event) => event.type === "approval.requested")).toBe(false);
    expect(request?.agentRef === events.find((event) => event.type === "assistant.text.completed")?.agentRef).toBe(!child);
    expect(JSON.stringify(events.filter((event) => event.type === "question.resolved"))).not.toContain("custom title");
    if (!ref) throw new Error("Missing question");
    await expect(adapter.replyQuestion(ref, { decision: "reject", rejection: { by: "user" } })).rejects.toMatchObject({ code: "question_closed" });
  }
  expect((await state()).questionReplies).toEqual([{ decision: "answer", answers }, { decision: "answer", answers }]);
});

test("invalid answer cardinality/options and oversized input do not consume the pending question", async () => {
  const { adapter, state } = await setup();
  const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: "question" }, async (event) => {
    if (event.type !== "question.requested") return;
    for (const invalid of [[], [["First", "Second"], ["A"], ["title"]], [["unknown"], ["A"], ["title"]], [["First"], ["A"], ["x".repeat(16385)]]]) {
      await expect(adapter.replyQuestion(event.questionRef, { decision: "answer", answers: invalid })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await adapter.replyQuestion(event.questionRef, { decision: "answer", answers });
  });
  expect(outcome.status).toBe("completed");
  expect((await state()).questionReplies).toEqual([{ decision: "answer", answers }]);
});

test("a rejection answers every question with why nobody answered, so the agent goes on, and closes once as rejected", async () => {
  const { adapter, state } = await setup();
  const events: AdapterEvent[] = [];
  const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: "question" }, async (event) => {
    events.push(event);
    if (event.type === "question.requested") {
      await adapter.replyQuestion(event.questionRef, { decision: "reject", rejection: { by: "timeout", waitedMs: 120_000 } });
    }
  });
  expect(outcome).toMatchObject({ status: "completed", reply: "question answered" });
  // Sent even to questions that take no custom answer: it is not the user's answer.
  const sent = "No answer: nobody answered within 2 minutes. Do not assume an answer or ask again with the question tool. " +
    "Do only what does not depend on it, then tell the user in your reply what is still open.";
  expect((await state()).questionReplies).toEqual([{ decision: "answer", answers: [[sent], [sent], [sent]] }]);
  expect(events.filter((event) => event.type === "question.resolved")).toMatchObject([{ resolution: "rejected" }]);
});

test("cancel and running deletion invalidate pending refs without answering them or waiting on the sink", async () => {
  const { adapter, state } = await setup();
  for (const remove of [false, true]) {
    const handle = await adapter.createThread();
    const events: AdapterEvent[] = [];
    let ref: QuestionRef | undefined;
    const outcome = await adapter.prompt(handle, { model: "auto", text: "question child" }, async (event) => {
      events.push(event);
      if (event.type === "question.requested") {
        ref = event.questionRef;
        if (remove) await adapter.deleteThread(handle);
        else await adapter.cancel(handle);
      }
    });
    expect(outcome.status).toBe("interrupted");
    if (!ref) throw new Error("Missing question");
    await expect(adapter.replyQuestion(ref, { decision: "answer", answers })).rejects.toMatchObject({ code: "question_closed" });
    if (!remove) expect(events.filter((event) => event.type === "question.resolved")).toMatchObject([{ resolution: "canceled" }]);
    else await expect(adapter.history(handle)).rejects.toMatchObject({ code: "not_found" });
  }
  expect((await state()).questionReplies ?? []).toEqual([]);
});

test("an ambiguous answer response cannot be retried with the same or a different answer", async () => {
  const { adapter, state } = await setup({ FAKE_LOST_QUESTION_REPLY: "1" });
  const events: AdapterEvent[] = [];
  const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: "question" }, async (event) => {
    events.push(event);
    if (event.type !== "question.requested") return;
    await expect(adapter.replyQuestion(event.questionRef, { decision: "answer", answers })).rejects.toMatchObject({ code: "protocol_error" });
    await expect(adapter.replyQuestion(event.questionRef, { decision: "reject", rejection: { by: "user" } })).rejects.toMatchObject({ code: "question_closed" });
  });
  expect(outcome.status).toBe("completed");
  expect((await state()).questionReplies).toEqual([{ decision: "answer", answers }]);
  expect(events.filter((event) => event.type === "question.resolved")).toHaveLength(1);
});

test("a definitive native reply after a lost HTTP response wins without resending the answer", async () => {
  const { adapter, state, context } = await setup({ FAKE_LOST_QUESTION_REPLY_EARLY: "1" });
  const events: AdapterEvent[] = [];
  const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: "question" }, async (event) => {
    events.push(event);
    if (event.type !== "question.requested") return;
    await expect(adapter.replyQuestion(event.questionRef, { decision: "answer", answers })).rejects.toMatchObject({ code: "protocol_error" });
    await expect(adapter.replyQuestion(event.questionRef, { decision: "answer", answers })).rejects.toMatchObject({ code: "question_closed" });
    await writeFile(join(context.home, "release-question-event"), "go");
  });
  expect(outcome.status).toBe("completed");
  expect((await state()).questionReplies).toEqual([{ decision: "answer", answers }]);
  expect(events.filter((event) => event.type === "question.resolved")).toMatchObject([{ resolution: "answered" }]);
});

test("failed cancellation retains every cleanup ID beyond execution teardown for explicit retry", async () => {
  const { adapter, state } = await setup({ FAKE_RETAIN_QUESTION_ON_ABORT: "1", FAKE_FAIL_QUESTION_REJECT_ONCE: "1", FAKE_TWO_QUESTIONS: "1" });
  const handle = await adapter.createThread();
  const events: AdapterEvent[] = [];
  const pending = adapter.prompt(handle, { model: "auto", text: "question" }, (event) => { events.push(event); });
  const deadline = performance.now() + 2000;
  while (events.filter((event) => event.type === "question.requested").length < 2) {
    if (performance.now() > deadline) throw new Error("Missing concurrent question requests");
    await Bun.sleep(5);
  }
  await expect(adapter.cancel(handle)).rejects.toMatchObject({ code: "transport_failed" });
  expect((await pending).status).toBe("interrupted");
  await expect(adapter.prompt(handle, { model: "auto", text: "must not run before cleanup" }, () => undefined)).rejects.toMatchObject({ code: "busy" });
  await adapter.cancel(handle);
  expect((await state()).questionReplies).toEqual([{ decision: "reject" }, { decision: "reject" }]);
  expect((await adapter.prompt(handle, { model: "auto", text: "after cleanup" }, () => undefined)).status).toBe("completed");
});

test("finalization while a reply is still in flight remains unconfirmed and retains cancellation cleanup", async () => {
  const { adapter, state, context } = await setup({ FAKE_RETAIN_QUESTION_ON_ABORT: "1", FAKE_DELAY_QUESTION_REQUEST: "1", FAKE_HOLD_QUESTION_FINAL: "1" });
  const handle = await adapter.createThread();
  const events: AdapterEvent[] = [];
  let response: Promise<unknown> | undefined;
  const pending = adapter.prompt(handle, { model: "auto", text: "question" }, (event) => {
    events.push(event);
    if (event.type === "question.requested") response = adapter.replyQuestion(event.questionRef, { decision: "answer", answers }).catch((error: unknown) => error);
  });
  const deadline = performance.now() + 2000;
  while (!(await state()).questionAttempts) {
    if (performance.now() > deadline) throw new Error("Reply request did not reach the fixture");
    await Bun.sleep(5);
  }
  await adapter.cancel(handle);
  expect(events.some((event) => event.type === "question.resolved")).toBe(false);
  await writeFile(join(context.home, "release-question-final"), "go");
  expect((await pending).status).toBe("interrupted");
  expect(events.filter((event) => event.type === "question.resolved")).toMatchObject([{ resolution: "unconfirmed" }]);
  await expect(adapter.prompt(handle, { model: "auto", text: "before late cleanup" }, () => undefined)).rejects.toMatchObject({ code: "busy" });
  await adapter.cancel(handle);
  await writeFile(join(context.home, "release-question-request"), "go");
  expect(await response).toMatchObject({ code: "question_closed" });
  expect((await state()).questionReplies).toEqual([{ decision: "reject" }]);
  expect((await adapter.prompt(handle, { model: "auto", text: "after late cleanup" }, () => undefined)).status).toBe("completed");
});

test("cancel dismisses an owned native question left registered after abort without fabricating an answer", async () => {
  const { adapter, state } = await setup({ FAKE_RETAIN_QUESTION_ON_ABORT: "1" });
  const handle = await adapter.createThread();
  const events: AdapterEvent[] = [];
  const outcome = await adapter.prompt(handle, { model: "auto", text: "question child" }, async (event) => {
    events.push(event);
    if (event.type === "question.requested") await adapter.cancel(handle);
  });
  expect(outcome.status).toBe("interrupted");
  expect((await state()).questionReplies).toEqual([{ decision: "reject" }]);
  expect(events.filter((event) => event.type === "question.resolved")).toMatchObject([{ resolution: "canceled" }]);
});

test("cancellation cannot declare an in-flight accepted answer canceled before the native resolution arrives", async () => {
  const { adapter, state, context } = await setup({ FAKE_HOLD_QUESTION_REPLY: "1" });
  const handle = await adapter.createThread();
  const events: AdapterEvent[] = [];
  const pending = adapter.prompt(handle, { model: "auto", text: "question" }, async (event) => {
    events.push(event);
    if (event.type === "question.requested") await adapter.replyQuestion(event.questionRef, { decision: "answer", answers });
  });
  const deadline = performance.now() + 2000;
  while (!(await state()).questionReplies?.length) {
    if (performance.now() > deadline) throw new Error("Question reply fixture did not accept the answer");
    await Bun.sleep(5);
  }
  await adapter.cancel(handle);
  expect(events.some((event) => event.type === "question.resolved")).toBe(false);
  await writeFile(join(context.home, "release-question-reply"), "go");
  expect((await pending).status).toBe("completed");
  expect(events.filter((event) => event.type === "question.resolved")).toMatchObject([{ resolution: "answered" }]);
});