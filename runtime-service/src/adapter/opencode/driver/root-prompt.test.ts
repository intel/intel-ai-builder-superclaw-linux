// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { rootPromptHead } from "./root-prompt";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

/** A configuration directory holding this `opencode.jsonc` and these files. */
async function configDir(jsonc: string, files: Record<string, string> = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sc-root-prompt-"));
  dirs.push(dir);
  await writeFile(join(dir, "opencode.jsonc"), jsonc);
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(dir, name, ".."), { recursive: true });
    await writeFile(join(dir, name), text);
  }
  return dir;
}
const agents = (prompt: string): string => `{ // the profile
  "default_agent": "main",
  "agent": { "main": { "mode": "primary", "prompt": ${JSON.stringify(prompt)} }, "helper": { "mode": "subagent", "prompt": "{file:./prompts/helper.txt}" } } }`;

test("the head is the first non-empty line of the default agent's prompt file, trimmed", async () => {
  const dir = await configDir(agents("{file:./prompts/main.txt}"), { "prompts/main.txt": "\n  \r\n   You are Main, a helper.  \r\nSecond line.\n", "prompts/helper.txt": "Helper line" });
  expect(await rootPromptHead(dir)).toEqual({ head: "You are Main, a helper." });
});

test("it is the default agent that counts, not the first or a primary one", async () => {
  const dir = await configDir(`{ "default_agent": "second", "agent": {
    "first": { "mode": "primary", "prompt": "{file:./a.txt}" }, "second": { "mode": "primary", "prompt": "{file:./b.txt}" } } }`,
  { "a.txt": "From first", "b.txt": "From second" });
  expect(await rootPromptHead(dir)).toEqual({ head: "From second" });
});

test("each way the line cannot be found has its own reason", async () => {
  const files = { "prompts/main.txt": "Main", "empty.txt": " \n\r\n \t\n" };
  expect(await rootPromptHead(await configDir(agents("{file:./missing.txt}"), files))).toEqual({ reason: "no_prompt_file" });
  expect(await rootPromptHead(await configDir(agents("You are Main, inline.")))).toEqual({ reason: "no_prompt_file" });
  expect(await rootPromptHead(await configDir(agents("{file:../outside.txt}"), files))).toEqual({ reason: "no_prompt_file" });
  expect(await rootPromptHead(await configDir(agents("{file:/etc/hostname}"), files))).toEqual({ reason: "no_prompt_file" });
  expect(await rootPromptHead(await configDir(agents("{file:./empty.txt}"), files))).toEqual({ reason: "empty_prompt" });
  expect(await rootPromptHead(await configDir(`{ "default_agent": "main", "agent": { "main": { "mode": "primary" } } }`))).toEqual({ reason: "no_prompt_file" });
  expect(await rootPromptHead(await configDir(`{ "agent": { "main": { "prompt": "{file:./a.txt}" } } }`, { "a.txt": "x" }))).toEqual({ reason: "no_root_agent" });
  expect(await rootPromptHead(await configDir(`{ "default_agent": "gone", "agent": { "main": { "prompt": "{file:./a.txt}" } } }`, { "a.txt": "x" }))).toEqual({ reason: "no_root_agent" });
  expect(await rootPromptHead(await configDir(`{ "default_agent": "main" }`))).toEqual({ reason: "no_root_agent" });
  expect(await rootPromptHead(await configDir("{ not json"))).toEqual({ reason: "no_root_agent" });
  const empty = await mkdtemp(join(tmpdir(), "sc-root-prompt-"));
  dirs.push(empty);
  expect(await rootPromptHead(empty)).toEqual({ reason: "no_root_agent" });
});

test("a prompt file that is reached through the configuration directory but lies outside it is not read", async () => {
  const parent = await mkdtemp(join(tmpdir(), "sc-root-prompt-"));
  dirs.push(parent);
  await mkdir(join(parent, "config"));
  await writeFile(join(parent, "outside.txt"), "Outside the configuration");
  await writeFile(join(parent, "config", "opencode.jsonc"), agents("{file:./../outside.txt}"));
  expect(await rootPromptHead(join(parent, "config"))).toEqual({ reason: "no_prompt_file" });
  await writeFile(join(parent, "config", "opencode.jsonc"), agents("{file:./inside/../../outside.txt}"));
  expect(await rootPromptHead(join(parent, "config"))).toEqual({ reason: "no_prompt_file" });
});

test("the shipped pro profile gives the first line of its main prompt", async () => {
  const pro = fileURLToPath(new URL("../../../../../agent-assets/agent-config/pro", import.meta.url));
  const prompt = await readFile(join(pro, "prompts", "superclaw.txt"), "utf8");
  expect(await rootPromptHead(pro)).toEqual({ head: prompt.trimStart().split("\n", 1)[0]?.trim() });
});
