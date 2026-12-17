// SPDX-License-Identifier: Apache-2.0
// The short-term memory plugin identifies the main agent's model calls by the first line of its prompt.
// Read the line from the materialized `pro` configuration so it matches the prompt in use.
import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parse, type ParseError } from "jsonc-parser";
import { object } from "../protocol/values";

/** Why the first line could not be read: there is no profile, the main agent is not found, its prompt file is not, or the file is empty. */
export type RootPromptReason = "no_profile" | "no_root_agent" | "no_prompt_file" | "empty_prompt";
export type RootPrompt = { readonly head: string } | { readonly reason: Exclude<RootPromptReason, "no_profile"> };

const FILE_REFERENCE = /^\{file:(\.\/[^}]+)\}$/;

/**
 * The main agent is the one the native process answers with when an input names none: `default_agent`. Its prompt is a
 * `{file:./...}` reference, resolved from the configuration directory as the native process does. The first non-empty
 * line, trimmed, is what the native process puts at the start of the first system content (it trims the file as a whole).
 */
export async function rootPromptHead(configDir: string): Promise<RootPrompt> {
  let config: unknown;
  try {
    const errors: ParseError[] = [];
    config = parse(await readFile(join(configDir, "opencode.jsonc"), "utf8"), errors, { allowTrailingComma: true });
    if (errors.length) return { reason: "no_root_agent" };
  } catch { return { reason: "no_root_agent" }; }
  const settings = object(config);
  const name = settings?.default_agent;
  const agent = typeof name === "string" ? object(object(settings?.agent)?.[name]) : undefined;
  if (!agent) return { reason: "no_root_agent" };
  const reference = typeof agent.prompt === "string" ? FILE_REFERENCE.exec(agent.prompt)?.[1] : undefined;
  if (!reference) return { reason: "no_prompt_file" };
  const path = resolve(configDir, reference);
  const inside = relative(configDir, path);
  if (inside === "" || isAbsolute(inside) || inside === ".." || inside.startsWith("../")) return { reason: "no_prompt_file" };
  let text: string;
  try { text = await readFile(path, "utf8"); } catch { return { reason: "no_prompt_file" }; }
  const head = text.split("\n").map((line) => line.trim()).find((line) => line !== "");
  return head === undefined ? { reason: "empty_prompt" } : { head };
}
