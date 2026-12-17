// SPDX-License-Identifier: Apache-2.0
// HTTP protocol fixture, deliberately NOT evidence of real OpenCode side effects.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { object, record, string, text, type NativeMessage, type NativeObject } from "../protocol/values";

const stateFile = join(process.env.HOME ?? "", "fake-native.json");
interface State {
  sessions: NativeObject[];
  messages: Record<string, NativeMessage[]>;
  prompts: number;
  /** The `model` of each prompt body, as sent. */
  promptModels?: unknown[];
  /** The `variant` of each prompt body, null when absent. */
  promptVariants?: unknown[];
  aborts: string[];
  deleted: string[];
  replies: string[];
  questionReplies?: { decision: string; answers?: string[][] }[];
  questionAttempts?: number;
  pid: number;
  preparations?: number;
  abortPending?: number;
  /** Message deletions that reached the fixture while it was told to hold them. */
  deletesHeld?: number;
  /** The callback the Adapter gave this process, as its tools and plugin would read it. */
  callback?: { url?: string; token?: string; rootPromptHead?: string };
}
const state: State = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) as State : {
  sessions: [], messages: {}, prompts: 0, aborts: [], deleted: [], replies: [], pid: process.pid,
};
state.pid = process.pid;
state.callback = { url: process.env.SC_ADAPTER_CALLBACK_URL, token: process.env.SC_ADAPTER_CALLBACK_TOKEN, rootPromptHead: process.env.SC_MEMORY_ROOT_PROMPT_HEAD };
const save = (): void => {
  const temporary = `${stateFile}.tmp`;
  writeFileSync(temporary, JSON.stringify(state));
  renameSync(temporary, stateFile);
};
async function released(name: string): Promise<void> {
  while (!existsSync(join(process.env.HOME ?? "", name))) await Bun.sleep(5);
}
let heldPreparation = false;
let deletedMessages = 0;
const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
const waits = new Map<string, () => NativeMessage>();
const permissions = new Map<string, { session: string; resolve: () => void }>();
interface QuestionResult { answers?: string[][]; rejected?: boolean; canceled?: boolean }
const questions = new Map<string, { session: string; resolve: (result: QuestionResult) => void }>();
let rejectedCleanupOnce = false;
const encode = new TextEncoder();
const event = (type: string, properties: NativeObject): void => {
  for (const stream of streams) stream.enqueue(encode.encode(`event: message\ndata: ${JSON.stringify({ type, properties })}\n\n`));
};
const id = (prefix: string): string => `${prefix}_${crypto.randomUUID()}`;
// Every assistant message is one model call; OpenCode stores missing upstream usage as zeros.
const usage = (): NativeObject => ({ total: 435, input: 100, output: 20, reasoning: 5, cache: { read: 300, write: 10 } });
const noUsage = (): NativeObject => ({ total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
let reported = true;
function session(parentID?: string): string {
  const sessionID = id("ses");
  const info = { id: sessionID, ...(parentID ? { parentID } : {}), time: { created: Date.now() } };
  state.sessions.push(info);
  state.messages[sessionID] = [];
  save();
  event("session.created", { info });
  return sessionID;
}
// Like OpenCode, assistant messages report the model the prompt requested.
let requested = { providerID: "router", modelID: "auto" };
function nativeMessage(sessionID: string, messageID: string, role: "user" | "assistant", parentID?: string, summary = false): NativeMessage {
  const item = { info: { id: messageID, sessionID, role, time: { created: Date.now() },
    ...(parentID ? { parentID, finish: "stop", ...requested, tokens: reported ? usage() : noUsage() } : {}),
    ...(summary ? { summary: true } : {}) }, parts: [] };
  state.messages[sessionID].push(item);
  event("message.updated", { info: item.info });
  return item;
}
function part(item: NativeMessage, value: NativeObject): NativeObject {
  const valueWithIDs = { ...value, id: id("prt"), sessionID: item.info.sessionID, messageID: item.info.id };
  item.parts.push(valueWithIDs);
  event("message.part.updated", { part: valueWithIDs });
  return valueWithIDs;
}
/** Like the pin: an empty reasoning part, `field: "text"` deltas, then the full text with `time.end` unless left open. */
function reasoning(item: NativeMessage, chunks: readonly string[], open = false): NativeObject {
  const p = part(item, { type: "reasoning", text: "", time: { start: Date.now() } });
  for (const delta of chunks) event("message.part.delta", { sessionID: item.info.sessionID, messageID: item.info.id, partID: p.id, field: "text", delta });
  p.text = chunks.join("");
  if (!open) {
    p.time = { start: object(p.time)?.start, end: Date.now() };
    event("message.part.updated", { part: p });
  }
  return p;
}
/** Close an open reasoning part as the pin's cleanup does when the step ends. */
function closeReasoning(p: NativeObject): void {
  p.time = { start: object(p.time)?.start, end: Date.now() };
  event("message.part.updated", { part: p });
}
function answer(sessionID: string, parentID: string, value: string, error?: NativeObject, think?: (item: NativeMessage) => void): NativeMessage {
  const item = nativeMessage(sessionID, id("msg"), "assistant", parentID);
  if (error) item.info.error = error;
  think?.(item);
  const p = part(item, { type: "text", text: "", time: { start: Date.now() } });
  for (const delta of value) event("message.part.delta", { sessionID, messageID: item.info.id, partID: p.id, field: "text", delta });
  p.text = value;
  p.time = { start: object(p.time)?.start, end: Date.now() };
  event("message.part.updated", { part: p });
  event("message.part.updated", { part: p });
  item.info.time = { ...object(item.info.time), completed: Date.now() };
  event("message.updated", { info: item.info });
  save();
  return item;
}
function referenceTools(sessionID: string, inputID: string, input: string): void {
  const toolMessage = nativeMessage(sessionID, id("msg"), "assistant", inputID);
  const filepath = join(process.cwd(), "out", "report.md");
  mkdirSync(dirname(filepath), { recursive: true });
  writeFileSync(filepath, `# ${input}\n`);
  const write = part(toolMessage, { type: "tool", callID: id("call"), tool: "write", state: { status: "running", input: { filePath: filepath } } });
  // As with the `pro` workspace change plugin, a call's metadata declares the files it changed.
  write.state = { status: "completed", input: { filePath: filepath }, output: "Wrote file",
    metadata: { filepath, exists: false, artifacts: [{ path: filepath }] } };
  const browserAcceptance = input.includes("external artifact browser acceptance");
  if (!browserAcceptance) event("message.part.updated", { part: write });
  const search = part(toolMessage, { type: "tool", callID: id("call"), tool: "sc_search_web", state: { status: "running", input: { query: "page" } } });
  search.state = { status: "completed", input: { query: "page" }, output: "URL: https://example.com/page",
    metadata: { sources: ["HTTPS://example.com/page"], source_pages: [{ url: "HTTPS://example.com/page", title: "Example page" }], images: [],
      artifacts: [
        { source: "vlog", external_file_id: "123e4567-e89b-42d3-a456-426614174000", name: "demo.mp4", media_type: "video/mp4" },
        ...Array.from({ length: browserAcceptance ? 100 : 0 }, (_, i) => ({
          source: "files", external_file_id: `fixture-file-${i}`, name: `fixture-${i}.txt`, media_type: "text/plain",
        })),
      ] } };
  event("message.part.updated", { part: search });
  if (browserAcceptance) {
    // Fill the external quota first, then overflow workspace publications independently.
    event("message.part.updated", { part: write });
    const files = Array.from({ length: 100 }, (_, i) => {
      const filePath = join(dirname(filepath), `extra-${i}.md`);
      writeFileSync(filePath, `# Extra ${i}\n`);
      return { type: "add", filePath };
    });
    const patch = part(toolMessage, { type: "tool", callID: id("call"), tool: "apply_patch", state: {
      status: "completed", input: {}, output: "Wrote extra files",
      metadata: { files, artifacts: files.map((file) => ({ path: file.filePath })) },
    } });
    event("message.part.updated", { part: patch });
  }
}
/** `resume` continues that earlier child, as the pin's `task_id` does; `error` ends the child's answer with it. */
function childTask(parent: string, inputID: string, nested: boolean, think = false, artifacts = false, resume?: string, error?: NativeObject): string {
  const owner = nativeMessage(parent, id("msg"), "assistant", inputID);
  const child = resume ?? session(parent);
  const metadata = { sessionId: child, parentSessionId: parent };
  const taskInput = { prompt: "child input", subagent_type: "explore", options: { depth: 2, flags: ["a", "b"] } };
  const tool = part(owner, { type: "tool", callID: id("call"), tool: "task", state: { status: "running", input: taskInput,
    metadata, time: { start: Date.now() } } });
  const cid = id("msg");
  const user = nativeMessage(child, cid, "user");
  part(user, { type: "text", text: "child input" });
  const deepest = nested ? childTask(child, cid, false, false, artifacts) : child;
  if (artifacts && !nested) referenceTools(child, cid, "child artifact");
  answer(child, cid, "child result, not root answer", error, think ? (item) => reasoning(item, ["CHILD_", "REASONING"]) : undefined);
  tool.state = { status: "completed", input: taskInput, output: "task result", metadata,
    time: { start: object(object(tool.state)?.time)?.start, end: Date.now() } };
  event("message.part.updated", { part: tool });
  owner.info.time = { ...object(owner.info.time), completed: Date.now() };
  event("message.updated", { info: owner.info });
  return deepest;
}
async function prompt(sessionID: string, body: NativeObject): Promise<Response> {
  if (streams.size === 0) return new Response("missing event handshake", { status: 409 });
  state.prompts++;
  (state.promptModels ??= []).push(body.model);
  (state.promptVariants ??= []).push(body.variant ?? null);
  const model = object(body.model);
  if (model && typeof model.providerID === "string" && typeof model.modelID === "string") requested = { providerID: model.providerID, modelID: model.modelID };
  const inputID = string(body.messageID);
  const sent = Array.isArray(body.parts) ? body.parts : [];
  const firstPart = object(sent[0]);
  const input = text(firstPart?.text);
  reported = !input.includes("no-usage");
  const user = nativeMessage(sessionID, inputID, "user");
  part(user, { type: "text", text: input, ...(firstPart?.metadata ? { metadata: firstPart.metadata } : {}) });
  // Later input parts (Runtime attachments) are stored as sent, as OpenCode does.
  for (const extra of sent.slice(1)) part(user, record(extra));
  if (input === "extra-native-event") {
    event("fixture.plugin.notice", { sessionID, message: "NOT_A_PUBLIC_EVENT", plugin: "mock-pro" });
  }
  if (input === "http-error") { save(); return Response.json({ name: "APIError", data: { message: "secret-native-body" } }, { status: 500 }); }
  if (input === "lost-response") {
    waits.set(sessionID, () => answer(sessionID, inputID, "still running until abort"));
    save();
    return new Response("{", { headers: { "content-type": "application/json" } });
  }
  if (input === "crash") { process.exit(17); }
  let child = sessionID;
  const think = input.includes("reasoning");
  if (input.includes("child")) {
    const resume = input.includes("resume") ? string(state.sessions.find((item) => item.parentID === sessionID)?.id) : undefined;
    child = childTask(sessionID, inputID, input.includes("nested"), think, input.includes("artifact"), resume,
      input.includes("fails") ? { name: "APIError", data: { message: "secret-child-error" } } : undefined);
  }
  if (input.includes("question")) {
    const parent = state.messages[child].findLast((item) => item.info.role === "user");
    const owner = nativeMessage(child, id("msg"), "assistant", string(parent?.info.id));
    const tools: NativeObject[] = [];
    const waiting: Promise<QuestionResult>[] = [];
    for (let n = 0; n < (process.env.FAKE_TWO_QUESTIONS ? 2 : 1); n++) {
      const tool = part(owner, { type: "tool", callID: id("call"), tool: "question", state: { status: "running" } });
      tools.push(tool);
      const requestID = id("que");
      waiting.push(new Promise<QuestionResult>((resolve) => questions.set(requestID, { session: child, resolve })));
      event("question.asked", { id: requestID, sessionID: child, tool: { messageID: owner.info.id, callID: tool.callID }, questions: [
        { header: "Format", question: "Choose a format", options: [{ label: "First", description: "First option" }, { label: "Second", description: "Second option" }], custom: false },
        { header: "Columns", question: "Choose columns", options: [{ label: "A", description: "A column" }, { label: "B", description: "B column" }], multiple: true, custom: false },
        { header: "Title", question: "Enter a title", options: [] },
      ] });
    }
    save();
    const results = await Promise.all(waiting);
    for (const [index, result] of results.entries()) {
      tools[index].state = { status: result.rejected || result.canceled ? "error" : "completed", output: JSON.stringify(result.answers ?? []), error: "Question dismissed" };
      event("message.part.updated", { part: tools[index] });
    }
    const result = results[0];
    if (process.env.FAKE_HOLD_QUESTION_FINAL) await released("release-question-final");
    owner.info.time = { ...object(owner.info.time), completed: Date.now() };
    event("message.updated", { info: owner.info });
    return Response.json(answer(sessionID, inputID, result.rejected ? "question rejected" : "question answered",
      result.canceled ? { name: "MessageAbortedError" } : undefined));
  }
  if (input === "old-task-noise") {
    const previous = state.sessions.find((item) => item.parentID === sessionID);
    if (previous) {
      const oldInput = id("msg");
      nativeMessage(string(previous.id), oldInput, "user");
      answer(string(previous.id), oldInput, "OLD_TASK_NOT_CURRENT");
      event("permission.asked", { id: id("per"), sessionID: previous.id, permission: "bash", patterns: ["old *"] });
    }
    event("session.error", { sessionID, error: { name: "APIError" } });
  }
  if (input.includes("tool")) {
    const toolMessage = nativeMessage(sessionID, id("msg"), "assistant", inputID);
    if (input.includes("partial-usage")) toolMessage.info.tokens = noUsage();
    if (input.includes("bad-usage")) toolMessage.info.tokens = { ...usage(), input: -1 };
    const command = input.includes("echo-key") ? "echo fake-data-key" : "echo hello";
    const tool = part(toolMessage, { type: "tool", callID: "call_1", tool: "bash", state: { status: "running", input: { command } } });
    tool.state = { status: "completed", input: { command }, output: "tool output" };
    event("message.part.updated", { part: tool });
    event("message.part.updated", { part: tool });
    if (input.includes("facts")) {
      // The pin's requested effort, a first reasoning output 250 ms after creation, and failed or shortened tools as it stores them.
      const created = object(toolMessage.info.time)?.created as number;
      toolMessage.info.variant = input.includes("inherit") ? "inherit" : "high";
      event("message.updated", { info: toolMessage.info });
      part(toolMessage, { type: "reasoning", text: "thinking", time: { start: created + 250, end: created + 260 } });
      part(toolMessage, { type: "text", text: "calling", time: { start: created + 400, end: created + 410 } });
      for (const [tool, state] of [
        ["bash", { status: "error", input: {}, error: "Tool execution aborted", metadata: { interrupted: true } }],
        ["read", { status: "error", input: {}, error: "The read tool was called with invalid arguments: missing filePath" }],
        ["bash", { status: "error", input: {}, error: "The read tool was called with invalid arguments: not this tool" }],
        ["grep", { status: "completed", input: {}, output: "many lines", metadata: { truncated: true } }],
        ["grep", { status: "completed", input: {}, output: "few lines", metadata: { truncated: false } }],
      ] as const) part(toolMessage, { type: "tool", callID: id("call"), tool, state: { ...state, time: { start: created, end: created + 1 } } });
    }
  }
  if (input.includes("artifact") && !input.includes("child")) {
    // A write of a real workspace file and a search with one source page, as the pin's tools report them.
    referenceTools(sessionID, inputID, input);
  }
  if (input === "failed-summary" || input === "failed-summary-wrong-parent") {
    // The pin ends the prompt on the errored summary when compaction cannot fit the window.
    part(user, { type: "compaction", auto: true, overflow: true });
    const summary = nativeMessage(sessionID, id("msg"), "assistant", input === "failed-summary-wrong-parent" ? "msg_unrelated" : inputID, true);
    summary.info.error = { name: "ContextOverflowError", data: { message: "secret-native-error" } };
    summary.info.finish = "error";
    // A compaction that fails before its model call leaves the summary without a completion time.
    event("message.updated", { info: summary.info });
    save();
    return Response.json(summary);
  }
  if (input.includes("summary")) {
    part(user, { type: "compaction", auto: true });
    const summary = nativeMessage(sessionID, id("msg"), "assistant", inputID, true);
    if (think) reasoning(summary, ["SUMMARY_REASONING"]);
    part(summary, { type: "text", text: "SUMMARY_NOT_ANSWER", time: { end: Date.now() } });
    summary.info.time = { ...object(summary.info.time), completed: Date.now() };
    event("message.updated", { info: summary.info });
    event("session.compacted", { sessionID });
  }
  if (input.includes("permission")) {
    const requestID = id("per");
    const gate = new Promise<void>((resolve) => permissions.set(requestID, { session: child, resolve }));
    event("permission.asked", { id: requestID, sessionID: child, permission: "bash", patterns: ["echo *"], metadata: {} });
    await gate;
  }
  if (input.includes("wait")) {
    save();
    return new Promise<Response>((resolve) => {
      // A reasoning part still open when the turn is cancelled; the pin closes it during cleanup.
      const thinking = think ? nativeMessage(sessionID, id("msg"), "assistant", inputID) : undefined;
      const open = thinking ? reasoning(thinking, ["PARTIAL_", "THOUGHT"], true) : undefined;
      if (open) save();
      waits.set(sessionID, () => {
        if (open) closeReasoning(open);
        const item = answer(sessionID, inputID, "partial", { name: "MessageAbortedError", data: { message: "secret" } });
        resolve(Response.json(item));
        return item;
      });
      event("session.status", { sessionID, status: { type: "busy" } });
      if (input.includes("disconnect")) for (const stream of streams) stream.close();
      if (input.includes("disconnect")) streams.clear();
    });
  }
  const item = answer(sessionID, inputID, input === "length-empty" || input === "empty-stop" ? "" :
    input.includes("echo-key") ? "before fake-data-key after" : input.includes("echo-callback-token") ? `before ${process.env.SC_ADAPTER_CALLBACK_TOKEN} after`
      : `reply: ${input}`,
    input === "length-context-error" ? { name: "ContextOverflowError", data: { message: "secret-native-error" } } :
      input === "length-native-error" ? { name: "APIError", data: { message: "secret-native-error" } } :
      input === "lrm-error-key" ? { name: "APIError", data: { statusCode: 502, responseBody: JSON.stringify({
        error: { code: "upstream_auth", message: "Rejected fake-data-key" },
      }) } } :
    input === "native-error" ? { name: "APIError", data: { message: "secret-native-error" } } :
      input === "provider-no-providers" ? { name: "ProviderNoProvidersError", data: { message: "secret-native-error" } } :
      input === "router-424" ? { name: "APIError", data: { message: "secret-native-error", statusCode: 424, isRetryable: false, responseBody: "secret-native-body" } } :
      input === "router-504" ? { name: "APIError", data: { message: "secret-native-error", statusCode: 504, isRetryable: false, responseBody: "secret-native-body" } } :
      input === "router-400" ? { name: "APIError", data: { message: "secret-native-error", statusCode: 400, isRetryable: false, responseBody: "secret-native-body" } } : undefined,
    // Root reasoning: one with deltas, one empty, one quoting the data key (redacted like reply text).
    think ? (thinking) => {
      if (input.includes("rewrite")) {
        // A part whose stored text stops extending the streamed text: the Adapter drops it, not the turn.
        const p = reasoning(thinking, ["DRAFT_", "THOUGHT"], true);
        p.text = "REWRITTEN_THOUGHT";
        closeReasoning(p);
      }
      reasoning(thinking, ["ROOT_", "REASONING_", "TEXT"]);
      reasoning(thinking, []);
      if (input.includes("echo-key")) reasoning(thinking, ["saw fake-", "data-key here"]);
    } : undefined);
  if (input === "wrong-parent" || input === "length-wrong-parent") item.info.parentID = "msg_wrong";
  if (["length", "length-empty", "tool length", "length-context-error", "length-native-error", "length-wrong-parent"].includes(input)) {
    item.info.finish = "length";
  }
  if (input === "unknown-finish") item.info.finish = "unknown";
  return Response.json(item);
}

save();
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(request) {
  if (request.headers.get("authorization") !== `Basic ${Buffer.from(`${process.env.OPENCODE_SERVER_USERNAME}:${process.env.OPENCODE_SERVER_PASSWORD}`).toString("base64")}`) return new Response(null, { status: 401 });
  const url = new URL(request.url);
  if (url.searchParams.get("directory") !== process.cwd()) return new Response(null, { status: 400 });
  if (url.pathname === "/global/health") return process.env.FAKE_NO_HEALTH ? new Response(null, { status: 503 }) : Response.json({ healthy: true, version: "fixture" });
  if (url.pathname === "/event") {
    let controller: ReadableStreamDefaultController<Uint8Array>;
    return new Response(new ReadableStream<Uint8Array>({
      start(value) { controller = value; streams.add(value); value.enqueue(encode.encode('data: {"type":"server.connected","properties":{}}\n\n')); },
      cancel() { streams.delete(controller); },
    }), { headers: { "content-type": "text/event-stream" } });
  }
  if (url.pathname === "/session" && request.method === "POST") {
    const created = session();
    return Response.json(state.sessions.find((info) => info.id === created));
  }
  const question = /^\/question\/([^/]+)\/(reply|reject)$/.exec(url.pathname);
  if (question && request.method === "POST") {
    if (question[2] === "reply" && process.env.FAKE_DELAY_QUESTION_REQUEST) {
      state.questionAttempts = (state.questionAttempts ?? 0) + 1; save();
      await released("release-question-request");
    }
    const pending = questions.get(question[1]);
    if (!pending) return new Response(null, { status: 404 });
    if (question[2] === "reject" && process.env.FAKE_FAIL_QUESTION_REJECT_ONCE && !rejectedCleanupOnce) {
      rejectedCleanupOnce = true;
      return new Response(null, { status: 503 }); // Deliberately fail before accepting cleanup.
    }
    questions.delete(question[1]);
    if (question[2] === "reply") {
      const body = record(await request.json());
      const answers = body.answers as string[][]; // Protocol fixture receives the Adapter's validated reply.
      (state.questionReplies ??= []).push({ decision: "answer", answers });
      if (process.env.FAKE_HOLD_QUESTION_REPLY) { save(); await released("release-question-reply"); }
      const accepted = (): void => {
        event("question.replied", { sessionID: pending.session, requestID: question[1], answers });
        pending.resolve({ answers });
      };
      if (process.env.FAKE_LOST_QUESTION_REPLY_EARLY) {
        save();
        void released("release-question-event").then(accepted);
        return new Response("{", { headers: { "content-type": "application/json" } });
      }
      accepted();
    } else {
      (state.questionReplies ??= []).push({ decision: "reject" });
      event("question.rejected", { sessionID: pending.session, requestID: question[1] });
      pending.resolve({ rejected: true });
    }
    save();
    return process.env.FAKE_LOST_QUESTION_REPLY ? new Response("{", { headers: { "content-type": "application/json" } }) : Response.json(true);
  }
  const permission = /^\/permission\/([^/]+)\/reply$/.exec(url.pathname);
  if (permission) {
    const pending = permissions.get(permission[1]);
    if (!pending) return new Response(null, { status: 404 });
    const reply = string(record(await request.json()).reply);
    state.replies.push(reply); save();
    permissions.delete(permission[1]);
    event("permission.replied", { sessionID: pending.session, requestID: permission[1], reply });
    pending.resolve();
    return Response.json(true);
  }
  const match = /^\/session\/([^/]+)(?:\/(children|message|abort)(?:\/([^/]+))?)?$/.exec(url.pathname);
  if (!match) return new Response(null, { status: 404 });
  const [, sid, action, mid] = match;
  const info = state.sessions.find((value) => value.id === sid);
  if (!info) return new Response(null, { status: 404 });
  if (request.method === "DELETE" && action === "message" && mid) {
    if (waits.has(sid)) return Response.json({ name: "SessionBusyError" }, { status: 409 });
    if (process.env.FAKE_HOLD_MESSAGE_DELETE) { state.deletesHeld = (state.deletesHeld ?? 0) + 1; save(); await released("release-message-delete"); }
    if (process.env.FAKE_FAIL_MESSAGE_DELETE_AFTER && deletedMessages >= Number(process.env.FAKE_FAIL_MESSAGE_DELETE_AFTER)) {
      return new Response(null, { status: 503 }); // Deliberately fail midway through a trim.
    }
    const kept = state.messages[sid].filter((item) => item.info.id !== mid);
    if (kept.length === state.messages[sid].length) return new Response(null, { status: 404 });
    deletedMessages++;
    state.messages[sid] = kept; save();
    return Response.json(true);
  }
  if (request.method === "DELETE") {
    state.deleted.push(sid);
    state.sessions = state.sessions.filter((value) => value.id !== sid); delete state.messages[sid]; save();
    return Response.json(true); // Deliberately not recursive: Adapter must walk the tree.
  }
  if (action === "children") return Response.json(state.sessions.filter((value) => value.parentID === sid));
  if (action === "abort") {
    state.aborts.push(sid);
    for (const [id, pending] of questions) if (pending.session === sid) {
      if (!process.env.FAKE_RETAIN_QUESTION_ON_ABORT) questions.delete(id);
      pending.resolve({ canceled: true });
    }
    const complete = waits.get(sid);
    waits.delete(sid); complete?.();
    event("session.status", { sessionID: sid, status: { type: "idle" } });
    if (process.env.FAKE_DELAY_ABORT) {
      state.abortPending = (state.abortPending ?? 0) + 1;
      save(); await released("release-abort");
    }
    save();
    return Response.json(true);
  }
  if (action === "message" && request.method === "POST") return prompt(sid, record(await request.json()));
  if (action === "message" && mid) return Response.json(state.messages[sid].find((item) => item.info.id === mid));
  if (action === "message") {
    const all = state.messages[sid];
    const before = url.searchParams.get("before");
    const end = before ? Number(Buffer.from(before, "base64url").toString()) : all.length;
    // FAKE_MESSAGE_PAGE returns shorter pages than asked for, as a server may.
    const limit = Math.min(Number(url.searchParams.get("limit") ?? all.length), Number(process.env.FAKE_MESSAGE_PAGE ?? Infinity));
    const start = Math.max(0, end - limit);
    // Once the test writes `repeat-cursor`, the list returns the cursor it was given, as a broken server might.
    const repeat = before && existsSync(join(process.env.HOME ?? "", "repeat-cursor"));
    const cursor = repeat ? before : Buffer.from(String(start)).toString("base64url");
    return Response.json(all.slice(start, end), { headers: start ? { "x-next-cursor": cursor } : {} });
  }
  if (process.env.FAKE_HOLD_PREPARATION && !heldPreparation) {
    heldPreparation = true;
    state.preparations = (state.preparations ?? 0) + 1;
    save(); await released("release-preparation");
  }
  return Response.json(info);
} });
if (process.env.FAKE_HOLD_ANNOUNCEMENT) await released("release-announcement");
console.log(`opencode server listening on http://127.0.0.1:${server.port}`);
