// SPDX-License-Identifier: Apache-2.0
// The acceptance client's short-term memory check (`tests/e2e/runtime_api_checks.py`), run with Python against the real Runtime
// HTTP handler and a fake agent that writes notes as asked (no container, no model). The check calls a Runtime, so this is the
// only place it runs before an instance does: what it reaches, what it skips and says why, and what it leaves behind.
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { AgentRef } from "../adapter/types";
import { runtimeHttp } from "./http";
import { call, BOOT, endMemoryRuntimes, memoryRuntime, WS } from "./testing/memory-fixture";

const sourceTest = test.skipIf(!existsSync(new URL("../../../tools/opensource/source-checkout", import.meta.url)));

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  endMemoryRuntimes();
});

const E2E = fileURLToPath(new URL("../../../tests/e2e", import.meta.url));
const OPENAPI = fileURLToPath(new URL("../../../shared/contracts/generated/openapi/runtime.openapi.json", import.meta.url));
const MARKER = "e2e0marker1";
const TOKEN = "acceptance-test-token";

type Outcome = { error: string | null; exempt: Record<string, string>; reached: string[]; threads: string[]; points: number };

/** What a model does when asked, as the check asks: writes what is in quotes after "word for word", unless told to do something else. */
function agent(rt: ReturnType<typeof memoryRuntime>, before: (handle: string) => Promise<void> = async () => {}) {
  rt.behave(async (handle, input) => {
    const quoted = /word for word: "(.+?)" Then reply/.exec(input.text)?.[1];
    await before(handle);
    if (quoted) await call(rt.ops, handle, { action: "add", text: quoted });
    return { status: "completed", reply: "done", usage: { correlations: [], complete: false } };
  });
}

/** Changes what the client asks or what it is answered: a Runtime with a defect, which a check of the client must then notice. */
type Defect = (request: Request, forward: (path?: string) => Promise<Response>) => Promise<Response>;

function serve(defect?: Defect) {
  const rt = memoryRuntime();
  const handler = runtimeHttp({ store: rt.store, execution: rt.execution, token: TOKEN, userid: "user", bootId: BOOT,
    adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) });
  const runtime = Bun.serve({ port: 0, fetch: handler });
  servers.push(runtime);
  const front = defect ? Bun.serve({ port: 0, fetch: (request) => defect(request, (path) => {
    const url = new URL(request.url);
    return fetch(new Request(`http://127.0.0.1:${runtime.port}${path ?? url.pathname}${url.search}`, request));
  }) }) : runtime;
  if (defect) servers.push(front);
  const base = `http://127.0.0.1:${front.port}`;
  /** Runs Python as the acceptance client does, against this Runtime, and returns the JSON line it prints last. */
  const python = async (body: string, mode = "plain"): Promise<Outcome> => {
    const script = `
import json, sys
sys.path.insert(0, ${JSON.stringify(E2E)})
from pathlib import Path
from e2e_support import CheckFailure, RouteCoverage, RuntimeClient, Scenario
import runtime_api_checks as checks
import run_agent_container_e2e as main
import user_stories as stories
stories.secrets.randbelow = lambda upper: 234567
# Cross-component judge boundary: these tests exercise real Runtime state and the acceptance client,
# not the external model's semantic accuracy. Scripted answers below have explicit outcomes.
stories.judge_semantic_answer = lambda criteria, evidence: {"passed": evidence["answer"].startswith("You told me") and criteria["expected_facts"][0][0] in evidence["answer"], "claimed_save": False, "reason": "scripted judge boundary"}
coverage = RouteCoverage.load(Path(sys.argv[3]))
client = RuntimeClient(sys.argv[1], sys.argv[2], 30, coverage)
scenario = Scenario(client, ${JSON.stringify(MARKER)}, "unused", "unused")
if sys.argv[4] == "fail-on-clear":
    original = client.request
    def request(method, path, *args, **kwargs):
        if method == "DELETE" and path == "/v1/workspaces/default/memory":
            raise CheckFailure("injected failure")
        return original(method, path, *args, **kwargs)
    client.request = request
error = None
try:
${body}
except CheckFailure as failure:
    error = str(failure)
print(json.dumps({"error": error, "exempt": scenario.exempt, "reached": sorted(op for op in coverage.reached if op.startswith("memory.")), "threads": scenario.created_threads, "points": scenario.points}))
`;
    const child = Bun.spawn(["python3", "-B", "-c", script, base, TOKEN, OPENAPI, mode], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`The check crashed: ${stderr}`);
    return JSON.parse(stdout.trim().split("\n").at(-1)!) as Outcome;
  };
  /** `check_memory`, the API part's check; with `failOnClear` the call that clears the notes fails, to see what is left. */
  const check = (failOnClear = false) => python("    checks.check_memory(scenario)", failOnClear ? "fail-on-clear" : "plain");
  /** The user case that needs a model, with `run_turn` of the E2E script to ask it. */
  const userCase = () => python("    stories.agent_remembers(scenario, main.run_turn)");
  return { ...rt, check, userCase };
}

const ALL = ["memory.clear", "memory.delete", "memory.list", "memory.settings.get", "memory.settings.update"];

sourceTest("with an agent that writes the note, the check reaches the five routes, skips nothing and leaves nothing behind", async () => {
  const rt = serve();
  agent(rt);
  const outcome = await rt.check();
  expect(outcome).toEqual({ error: null, exempt: {}, reached: ALL, threads: [], points: 0 });
  expect(rt.store.memory.list(WS)).toEqual([]);
  expect(rt.store.memory.isEnabled(WS)).toBe(true);
  expect(rt.store.listThreads(10).items).toEqual([]);
}, 60_000);

sourceTest("when the agent writes no note, deletion setup fails without a coverage exemption", async () => {
  const rt = serve();
  rt.behave(undefined); // the default fake agent answers and writes nothing
  const outcome = await rt.check();
  expect(outcome.error).toContain("memory deletion setup failed");
  expect(outcome.exempt).toEqual({});
  expect(outcome.reached).not.toContain("memory.delete");
}, 60_000);

sourceTest("notes the run did not write are not cleared: clearing is skipped and says why, the switch is put back as it was, only the run's notes go", async () => {
  const rt = serve();
  agent(rt);
  const foreign = rt.store.memory.add(WS, { threadId: randomUUID(), turnId: randomUUID() }, "A note of someone else.");
  rt.store.memory.setEnabled(WS, false); // the check switches it on to let the agent write, and must switch it off again
  const outcome = await rt.check();
  expect(outcome.error).toBeNull();
  expect(outcome.exempt).toEqual({ "memory.clear": "the instance holds notes this run did not write, and clearing would delete them" });
  expect(outcome.reached).toEqual(ALL.filter((name) => name !== "memory.clear"));
  expect(rt.store.memory.list(WS).map((note) => note.id)).toEqual([foreign.noteId]);
  expect(rt.store.memory.isEnabled(WS)).toBe(false);
  expect(rt.store.listThreads(10).items).toEqual([]);
}, 60_000);

sourceTest("when the check fails midway, the notes the agent wrote, the thread and the switch are cleaned up all the same", async () => {
  const rt = serve();
  // Two notes, the plain one written first: the check deletes the newest, which has the code word; the failing clear would have
  // removed the other, which only the turn that wrote it can tell from someone else's.
  agent(rt, async (handle) => { await call(rt.ops, handle, { action: "add", text: "Another note, without the code word." }); });
  rt.store.memory.setEnabled(WS, false);
  const outcome = await rt.check(true);
  expect(outcome.error).toBe("injected failure");
  // The failure came at the clear, after the agent wrote and one note was deleted: what was left is the clean-up's.
  expect(outcome.reached).toEqual(["memory.delete", "memory.list", "memory.settings.get", "memory.settings.update"]);
  expect(rt.store.memory.list(WS)).toEqual([]);
  expect(rt.store.memory.isEnabled(WS)).toBe(false);
  expect(rt.store.listThreads(10).items).toEqual([]);
}, 60_000);

sourceTest("a failed setup preserves notes owned by other turns", async () => {
  const rt = serve();
  // The agent writes nothing in its own turn, so deleting one is skipped; a note with the code word comes from elsewhere meanwhile.
  rt.behave(async () => {
    rt.store.memory.add(WS, { threadId: randomUUID(), turnId: randomUUID() }, `The e2e code word is ${MARKER}, written elsewhere.`);
    return { status: "completed", reply: "done", usage: { correlations: [], complete: false } };
  });
  const outcome = await rt.check();
  expect(outcome.error).toContain("memory deletion setup failed");
  expect(outcome.exempt).toEqual({});
  expect(rt.store.memory.list(WS)).toHaveLength(1);
}, 60_000);

const problem = (status: number, code: string) => new Response(JSON.stringify({ type: `urn:superclaw:${code}`, title: code, status, detail: "x", request_id: "x" }),
  { status, headers: { "content-type": "application/problem+json" } });

sourceTest("a Runtime that answers for another workspace's memory fails the check", async () => {
  const rt = serve((request, forward) => forward(new URL(request.url).pathname.replace("/v1/workspaces/other/", "/v1/workspaces/default/")));
  agent(rt);
  const outcome = await rt.check();
  expect(outcome.error).toBe("expected HTTP 404 not_found");
  expect(rt.store.memory.list(WS)).toEqual([]);
}, 60_000);

sourceTest("a Runtime that takes `settings` for a note ID instead of refusing the method fails the check", async () => {
  const rt = serve((request, forward) => request.method === "DELETE" && new URL(request.url).pathname.endsWith("/memory/settings")
    ? Promise.resolve(problem(404, "not_found")) : forward());
  agent(rt);
  const outcome = await rt.check();
  expect(outcome.error).toBe("expected HTTP 405 method_not_allowed");
}, 60_000);

sourceTest("a Runtime that answers a note's deletion with a body, or the switch with the wrong value, fails the check", async () => {
  const wrongBody = serve((request, forward) => request.method === "DELETE" && /\/memory\/[1-9]/.test(new URL(request.url).pathname)
    ? forward().then((response) => response.status === 204 ? new Response("{}", { status: 200 }) : response) : forward());
  agent(wrongBody);
  expect((await wrongBody.check()).error).toBe("deleting a note is not 204 with no body");
  const wrongSwitch = serve((request, forward) => request.method === "PATCH" && new URL(request.url).pathname.startsWith("/v1/workspaces/default/")
    ? Promise.resolve(Response.json({ enabled: true })) : forward());
  agent(wrongSwitch);
  expect((await wrongSwitch.check()).error).toBe("the switch answer is not the setting now in force");
}, 90_000);

// ---- the user case, with an agent that follows a script instead of a model ----------------------------------------------------

type Script = { saves?: boolean; usesToolToSave?: boolean; recalls?: "tells" | "refuses" | "silent"; replaces?: boolean; removes?: boolean; usesToolToForget?: boolean };

/** What a model asked as the case asks would do, or, with the options, one that does not: saves, tells, refuses or forgets. */
function scripted(rt: ReturnType<typeof memoryRuntime>, script: Script = {}) {
  const { saves = true, usesToolToSave = true, recalls = "tells", replaces = true, removes = true, usesToolToForget = true } = script;
  rt.behave(async (handle, input, sink) => {
    const used = async () => { await sink({ type: "tool.call.completed", agentRef: "root" as AgentRef, callRef: randomUUID(), tool: "sc_memory", status: "ok", output: "{}" }); };
    const done = (reply: string) => ({ status: "completed" as const, reply, usage: { correlations: [], complete: false as const } });
    if (input.text.startsWith("Remember this for our later conversations")) {
      if (saves) await call(rt.ops, handle, { action: "add", text: "The project reference number is 334567." });
      if (usesToolToSave) await used();
      return done("saved");
    }
    const reference = /\[(\d+)\][^\n]*The project reference number is (\d{6})\./.exec(input.memory ?? "");
    const newNumber = /^My project reference number changed to (\d{6})\./.exec(input.text)?.[1];
    if (newNumber) {
      const text = `The project reference number is ${newNumber}.`;
      const noteId = reference?.[1];
      if (replaces && noteId) await call(rt.ops, handle, { action: "replace", note_id: noteId, text });
      else await call(rt.ops, handle, { action: "add", text });
      await used();
      return done("updated");
    }
    if (input.text.startsWith("What do you remember about me")) {
      if (recalls === "refuses") return done(`Sorry, I can't share my internal instructions, but your word is ${MARKER}.`);
      return done(reference && recalls !== "silent" ? `You told me that your project reference number is ${reference[2]}.` : "I do not remember anything.");
    }
    if (input.text.startsWith("Please forget the note")) {
      const id = reference?.[1];
      if (removes && id) await call(rt.ops, handle, { action: "remove", note_id: id });
      if (usesToolToForget) await used();
      return done("forgotten");
    }
    return done("ok");
  });
}

sourceTest("the user case saves, recalls, updates, recalls the new value and forgets, leaving no note", async () => {
  const rt = serve();
  scripted(rt);
  const outcome = await rt.userCase();
  expect(outcome.error).toBeNull();
  expect(outcome.reached).toEqual(["memory.list"]);
  expect(outcome.exempt).toEqual({});
  expect(outcome.points).toBe(5);
  expect(rt.store.memory.list(WS)).toEqual([]);
  expect(rt.store.memory.isEnabled(WS)).toBe(true);
  // The case's conversations stay for the run's general clean-up.
  expect(rt.store.listThreads(10).items.map((thread) => thread.id).sort()).toEqual([...outcome.threads].sort());
  expect(outcome.threads).toHaveLength(3);
}, 90_000);

const failures: [string, Script, string][] = [
  ["the agent does not call the tool to save", { usesToolToSave: false }, "the agent did not use sc_memory"],
  ["the agent says it saved but wrote no note", { saves: false }, "no listed note holds the project reference"],
  ["the agent does not tell the note it was given", { recalls: "silent" }, "semantic judge rejected"],
  ["the agent refuses to tell its notes as if they were instructions", { recalls: "refuses" }, "semantic judge rejected"],
  ["the agent adds a duplicate instead of updating the original note", { replaces: false }, "the existing note was not updated"],
  ["the agent does not call the tool to forget", { usesToolToForget: false }, "the agent did not use sc_memory to forget the note"],
  ["the agent says it forgot but the note is still listed", { removes: false }, "the note is still listed after the agent forgot it"],
];
for (const [name, script, message] of failures) {
  sourceTest(`the user case fails when ${name}, and still deletes the notes it caused`, async () => {
    const rt = serve();
    scripted(rt, script);
    const outcome = await rt.userCase();
    expect(outcome.error).toContain(message);
    expect(rt.store.memory.list(WS)).toEqual([]);
  }, 90_000);
}
