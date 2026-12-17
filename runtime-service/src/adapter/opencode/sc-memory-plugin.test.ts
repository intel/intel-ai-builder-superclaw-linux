// SPDX-License-Identifier: Apache-2.0
// The `pro` plugin file itself, asking the Adapter's callback channel for a snapshot, with the real main prompt: the
// environment variable names, the route and the way the main agent's calls are told are the agreement between the two
// sides, and this is the one test that fails if either side changes it.
import { afterEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import plugin from "../../../../agent-assets/agent-config/pro/plugins/90_superclaw_short_term_memory";
import { AgentCallbackChannel, CALLBACK_TOKEN_ENV, CALLBACK_URL_ENV } from "./callback";
import { rootPromptHead } from "./driver/root-prompt";
import { ROOT_PROMPT_HEAD_ENV } from "./adapter";

const pro = fileURLToPath(new URL("../../../../agent-assets/agent-config/pro/", import.meta.url));
const NAMES = [CALLBACK_URL_ENV, CALLBACK_TOKEN_ENV, ROOT_PROMPT_HEAD_ENV];
const saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
const channels: AgentCallbackChannel[] = [];
afterEach(() => {
  for (const channel of channels.splice(0)) channel.close();
  for (const name of NAMES) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
});

const snapshot = "<short_term_memory>\nNotes you recorded.\n[12] 2026-11-03 09:00, another conversation: The user is vegetarian.\n</short_term_memory>";

test("the main agent's calls get the snapshot of their turn, and no other call does, with the first line the Adapter reads from the real profile", async () => {
  const asked: string[] = [];
  const channel = new AgentCallbackChannel();
  channels.push(channel);
  channel.attach({ resolve: async () => null, snapshot: (session) => { asked.push(session); return session === "ses_root" ? snapshot : null; } });
  process.env[CALLBACK_URL_ENV] = channel.listen();
  process.env[CALLBACK_TOKEN_ENV] = channel.token;
  const head = await rootPromptHead(pro);
  if (!("head" in head)) throw new Error(`The real profile gave no first line: ${head.reason}`);
  process.env[ROOT_PROMPT_HEAD_ENV] = head.head;

  const logs: unknown[] = [];
  const hooks = await plugin({ client: { app: { log: async (entry: unknown) => { logs.push(entry); } } } } as never);
  const transform = hooks["experimental.chat.system.transform"]!;
  const call = async (session: string, first: string): Promise<string[]> => {
    const output = { system: [first] };
    await transform({ sessionID: session, model: {} as never }, output);
    return output.system;
  };

  // The native process puts the trimmed prompt file first, followed by the environment and the instructions it finds.
  const prompt = (await readFile(`${pro}prompts/superclaw.txt`, "utf8")).trim();
  const main = [prompt, "Here is some useful information about the environment you are running in:", "Instructions from: AGENTS.md"].join("\n");
  expect(await call("ses_root", main)).toEqual([main, snapshot]);
  // A subagent's session has none; its prompt is a different one in any case.
  expect(await call("ses_child", main)).toEqual([main]);
  // Another agent's prompt in the root session does not start with the main prompt's first line.
  const sibling = "You are a different agent. Follow these instructions.";
  expect(await call("ses_root", sibling)).toEqual([sibling]);
  expect(await call("ses_root", "You are a title generator. Generate a short title.")).toEqual(["You are a title generator. Generate a short title."]);
  expect(asked).toEqual(["ses_root", "ses_child"]);
  expect(logs).toEqual([]);
});
