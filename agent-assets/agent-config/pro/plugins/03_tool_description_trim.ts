// SPDX-License-Identifier: Apache-2.0
/**
 * tool_description_trim - replace verbose built-in tool descriptions with short ones that keep the
 * behaviour the model needs (parameter semantics, failure modes). Prompt cost is paid on every request.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "@opencode-ai/plugin";

// OpenCode pre-approves its scratch directory under the process temp dir, which follows TMPDIR.
const SCRATCH_DIR = join(tmpdir(), "opencode");

const DESCRIPTIONS: Record<string, string> = {
  bash: [
    "Run a shell command in a persistent bash session (Linux) for terminal operations, scripts and deterministic computations. To view, create, edit or search files, use read, write, edit, glob and grep rather than shell equivalents (cat, head, echo >, sed -i, find, grep).",
    "Quote paths that contain spaces. Use the `workdir` parameter instead of `cd <dir> && <cmd>`. Optional `timeout` in ms (default 120000). Output beyond 2000 lines or 51200 bytes is truncated and the full output saved to a file you can read or grep.",
    `Chain dependent commands with \`&&\`; issue independent commands as parallel calls. Use \`${SCRATCH_DIR}\` for scratch work outside the workspace.`,
    "Only commit, push or create PRs when explicitly asked; never commit secrets, skip hooks, force-push or change git config unless asked.",
  ].join("\n"),
  task: [
    "Launch a subagent for a multistep task. Set `subagent_type` to an available agent and give a self-contained `prompt` stating exactly what to return; the agent starts with no context and its result is not shown to the user, so summarise it for the user.",
    "Launch independent subagents in parallel in one response. Do not use it for work a direct tool call can do. `task_id` resumes an earlier subagent session; omit it for a new one. Do not duplicate work you delegated.",
  ].join("\n"),
  todowrite: [
    "Create and update a task list for multistep work (3+ distinct steps or several user tasks). Skip it for single, simple or purely conversational requests.",
    "States: pending, in_progress (exactly one at a time while work remains), completed, cancelled. Update in real time; mark completed only after the work, including verification, is done. If blocked, keep it in_progress and add a todo for the blocker. Keep items specific and actionable.",
  ].join("\n"),
  edit: [
    "Replace exact text in a file. Read the file first. `oldString` must match the file exactly (indentation after the `<line>: ` prefix of Read output; never include the prefix) and be unique, otherwise the edit fails; add surrounding lines to make it unique, or set `replaceAll` to change every occurrence.",
  ].join("\n"),
  write: "Write a file, overwriting any existing file at that path; read an existing file first. Prefer edit for changing existing files.",
  read: [
    "Read a file or directory by absolute `filePath`. Returns up to 2000 lines from the start, each prefixed `<line>: `; use `offset` (1-indexed) to read later sections and a large window rather than tiny slices. Lines over 2000 characters are truncated. Directories list one entry per line. Images are returned as attachments.",
    "Use grep to find content in large files and glob to find paths. Read several files in parallel when needed.",
  ].join("\n"),
  grep: "Search file contents with a regular expression (e.g. \"log.*Error\"). Filter files with `include` (e.g. \"*.{ts,tsx}\"). Returns file paths and matching lines with line numbers.",
  glob: "Find files by glob pattern (e.g. \"**/*.js\"). Returns matching paths. Batch several searches in one response when useful.",
  skill: "Load a skill listed in the system prompt by exact name when the task matches its description; returns its workflow instructions and resources.",
};

const ToolDescriptionTrim: Plugin = async () => ({
  "tool.definition": async (input, output) => {
    const text = DESCRIPTIONS[input.toolID];
    if (text) output.description = text;
  },
});

export default ToolDescriptionTrim;
