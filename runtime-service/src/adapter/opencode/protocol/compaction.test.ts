// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import type { AdapterEvent } from "../../types";
import { attachmentPart } from "./attachments";
import { Execution } from "./execution";
import { References } from "./refs";
import type { NativeObject } from "./values";

const refs = new References({ userid: "user", home: "/fixtures/user-home", workspace: "/workspace" });
const model = { providerID: "fixture", modelID: "auto" };
function setup() {
  const events: AdapterEvent[] = [];
  const execution = new Execution("root", "input", refs, (event) => { events.push(event); }, (value) => value, "/workspace");
  const info = async (id: string, extra: NativeObject = {}, sessionID = "root") => {
    await execution.event({ type: "message.updated", properties: { info: { id, sessionID, role: "user", agent: "agent", model, ...extra } } });
  };
  const part = async (messageID: string, extra: NativeObject, sessionID = "root") => {
    await execution.event({ type: "message.part.updated", properties: { part: { id: `${messageID}_part`, sessionID, messageID, ...extra } } });
  };
  const begin = async (source = "input", suffix = "one", overflow = false, sessionID = "root") => {
    await info(`assistant_${suffix}`, { role: "assistant", parentID: source, time: { completed: 1 } }, sessionID);
    await info(`marker_${suffix}`, {}, sessionID);
    await part(`marker_${suffix}`, { type: "compaction", auto: true, overflow }, sessionID);
    await info(`summary_${suffix}`, { role: "assistant", parentID: `marker_${suffix}`, summary: true, finish: "stop", time: { completed: 2 } }, sessionID);
    await part(`summary_${suffix}`, { type: "text", text: "SUMMARY_NOT_ANSWER", time: { end: 2 } }, sessionID);
  };
  const complete = async (sessionID = "root") => execution.event({ type: "session.compacted", properties: { sessionID } });
  return { execution, events, info, part, begin, complete };
}

test("automatic compaction owns only its streamed continuation and preserves the exact final SSE barrier", async () => {
  const { execution, events, info, part, begin, complete } = setup();
  await info("input"); await part("input", { type: "text", text: "original" });
  await begin();
  await info("continuation");
  await part("continuation", { type: "text", text: "continue", synthetic: true, metadata: { compaction_continue: true } });
  expect(execution.eligibleMessage("root", "continuation")).toBe(false);
  await complete();
  expect(execution.eligibleMessage("root", "continuation")).toBe(true);
  let observed = false;
  const waiting = execution.finalObserved("final", new AbortController().signal).then(() => { observed = true; });
  await execution.info({ id: "final", sessionID: "root", role: "assistant", parentID: "continuation", time: { completed: 3 } });
  expect(observed).toBe(false);
  await info("final", { role: "assistant", parentID: "continuation", time: { completed: 3 } });
  await waiting;
  await execution.delivered(new AbortController().signal);
  expect(events.flatMap((event) => event.type === "context.compaction" ? [event.phase] : [])).toEqual(["started", "completed"]);
  expect(JSON.stringify(events)).not.toContain("SUMMARY_NOT_ANSWER");
  expect(execution.usage.correlations.some((item) => item.id === "continuation")).toBe(true);
  execution.close();
});

test("overflow replay must match the streamed source fields and parts inside its completed summary window", async () => {
  for (const altered of [false, true]) {
    const { execution, info, part, begin, complete } = setup();
    await info("input"); await part("input", { type: "text", text: "original", time: { start: 1, end: 1 } });
    await begin("input", "overflow", true);
    await info("replay"); await part("replay", { type: "text", text: altered ? "unrelated" : "original", time: { start: 1, end: 1 } });
    await complete();
    expect(execution.eligibleMessage("root", "replay")).toBe(!altered);
    execution.close();
  }
});

test("overflow replay of a message with an attachment part must match both parts in order", async () => {
  for (const altered of [false, true]) {
    const { execution, info, begin, complete } = setup();
    const add = (messageID: string, n: number, extra: NativeObject) => execution.event({ type: "message.part.updated",
      properties: { part: { id: `${messageID}_${n}`, sessionID: "root", messageID, ...extra } } });
    // attachmentPart returns null only for an empty path list.
    const attached = (paths: string[]) => attachmentPart("/workspace", paths)!;
    await info("input"); await add("input", 1, { type: "text", text: "original" }); await add("input", 2, attached(["a.md"]));
    await begin("input", "attachment", true);
    await info("replay"); await add("replay", 1, { type: "text", text: "original" }); await add("replay", 2, attached([altered ? "b.md" : "a.md"]));
    await complete();
    expect(execution.eligibleMessage("root", "replay")).toBe(!altered);
    execution.close();
  }
});

test("overflow replay applies only the pin's exact media transformation and cloned input fields", async () => {
  for (const mime of ["image/png", "application/pdf", "text/plain"]) for (const altered of [false, true]) {
    const { execution, info, part, begin, complete } = setup();
    const file = { type: "file", mime, filename: "fixture", url: "data:fixture" };
    await info("input", { system: "fixture rules" }); await part("input", file);
    await begin("input", "media", true);
    await info("replay", { system: altered ? "different rules" : "fixture rules" });
    await part("replay", mime === "text/plain" ? file : { type: "text", text: `[Attached ${mime}: fixture]` });
    await complete();
    expect(execution.eligibleMessage("root", "replay")).toBe(!altered);
    execution.close();
  }
});

test("partial or failed summaries cannot authorize a continuation, and a known user's input fields cannot mutate", async () => {
  for (const summary of [{ finish: "stop" }, { finish: "length", time: { completed: 2 } }, { finish: "stop", time: { completed: 2 }, error: { name: "APIError" } }]) {
    const { execution, info, part, complete } = setup();
    await info("input"); await part("input", { type: "text", text: "original" });
    await info("marker"); await part("marker", { type: "compaction", auto: true });
    await info("summary", { role: "assistant", parentID: "marker", summary: true, ...summary });
    await info("continuation");
    await part("continuation", { type: "text", text: "continue", synthetic: true, metadata: { compaction_continue: true } });
    await complete();
    expect(execution.eligibleMessage("root", "continuation")).toBe(false);
    execution.close();
  }
  const { execution, info } = setup();
  await info("input");
  await expect(info("input", { system: "mutated input", summary: { diffs: [] } })).rejects.toMatchObject({ code: "protocol_error" });
  execution.close();
});

test("two compactions and a task child's compaction remain scoped to their current input chains", async () => {
  const { execution, events, info, part, begin, complete } = setup();
  await info("input"); await part("input", { type: "text", text: "original" });
  let source = "input";
  for (const suffix of ["one", "two"]) {
    await begin(source, suffix);
    source = `continue_${suffix}`;
    await info(source); await part(source, { type: "text", text: "continue", synthetic: true, metadata: { compaction_continue: true } });
    await complete();
    expect(execution.eligibleMessage("root", source)).toBe(true);
  }
  await execution.register("child", "root", "task", false, refs.message("root", "task_message"));
  await info("child_input", {}, "child"); await part("child_input", { type: "text", text: "child" }, "child");
  await begin("child_input", "child", false, "child");
  await info("child_continue", {}, "child");
  await part("child_continue", { type: "text", text: "continue", synthetic: true, metadata: { compaction_continue: true } }, "child");
  await complete("child");
  await info("child_final", { role: "assistant", parentID: "child_continue", time: { completed: 3 } }, "child");
  await part("child_final", { type: "text", text: "child reply", time: { end: 3 } }, "child");
  await execution.delivered(new AbortController().signal);
  expect(events.filter((event) => event.type === "context.compaction")).toHaveLength(6);
  // Two compactions of the root, then one of the task child: only the child's are delegated.
  expect(events.flatMap((event) => event.type === "context.compaction" ? [event.delegated] : [])).toEqual([false, false, false, false, true, true]);
  expect(events.filter((event) => event.type === "subagent.text.completed")).toMatchObject([{ text: "child reply", agentRef: refs.agent("child") }]);
  expect(events.some((event) => event.type === "assistant.text.completed")).toBe(false);
  execution.close();
});

test("old user metadata updates cannot rewind ownership or invalidate a later compaction candidate", async () => {
  const { execution, events, info, part, begin, complete } = setup();
  await info("input"); await part("input", { type: "text", text: "original" });
  await begin();
  await part("marker_one", { type: "compaction", auto: true, tail_start_id: "input" });
  await info("continue_one");
  await part("continue_one", { type: "text", text: "continue", synthetic: true, metadata: { compaction_continue: true } });
  await complete();
  await begin("continue_one", "two");
  // The native file-diff summarizer asynchronously republishes existing user info.
  await info("marker_one", { summary: { diffs: [] } });
  await info("continue_two");
  await part("continue_two", { type: "text", text: "continue", synthetic: true, metadata: { compaction_continue: true } });
  await complete();
  await info("input", { summary: { diffs: [] } });
  await info("continue_one", { summary: { diffs: [] } });
  const final = { id: "final", sessionID: "root", role: "assistant", parentID: "continue_two", time: { completed: 4 } };
  await info("final", final);
  expect(execution.matchesFinal(final)).toBe(true);
  await execution.delivered(new AbortController().signal);
  expect(events.flatMap((event) => event.type === "context.compaction" ? [event.phase] : [])).toEqual(["started", "completed", "started", "completed"]);
  execution.close();
});

test("a previously unseen historical file-diff update is not a newly created chain input", async () => {
  const { execution, info, part, begin, complete } = setup();
  await info("input"); await part("input", { type: "text", text: "original" });
  await info("previous_turn_user", { summary: { diffs: [] } });
  await begin();
  await info("older_compaction_marker", { summary: { diffs: [] } });
  await info("continuation");
  await part("continuation", { type: "text", text: "continue", synthetic: true, metadata: { compaction_continue: true } });
  await complete();
  expect(execution.eligibleMessage("root", "previous_turn_user")).toBe(false);
  expect(execution.eligibleMessage("root", "continuation")).toBe(true);
  execution.close();
});

test("manual, stale, ambiguous, canceled and snapshot-only compaction chains never grant input ownership", async () => {
  for (const variant of ["manual", "snapshot", "wrong-summary", "extra-user", "cancel", "unmarked"]) {
    const { execution, info, part, begin, complete } = setup();
    await info("input"); await part("input", { type: "text", text: "original" });
    if (variant === "manual") {
      await info("marker_one"); await part("marker_one", { type: "compaction", auto: false });
    } else if (variant === "snapshot") {
      await execution.ingest({ info: { id: "marker_one", sessionID: "root", role: "user", agent: "agent", model },
        parts: [{ id: "marker_part", sessionID: "root", messageID: "marker_one", type: "compaction", auto: true }] });
    } else if (variant === "wrong-summary") {
      await info("marker_one"); await part("marker_one", { type: "compaction", auto: true });
      await info("summary_one", { role: "assistant", parentID: "unrelated", summary: true, time: { completed: 2 } });
    } else await begin();
    if (variant === "extra-user") await info("foreign");
    await info("continuation");
    await part("continuation", { type: "text", text: "continue", synthetic: true,
      ...(variant === "unmarked" ? {} : { metadata: { compaction_continue: true } }) });
    if (variant === "cancel") execution.cancelRequested = true;
    await complete(); await complete();
    expect(execution.eligibleMessage("root", "continuation")).toBe(false);
    execution.close();
  }
});
