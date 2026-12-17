// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdapterError } from "../../errors";
import { setLogSink } from "../../../log";
import type { JsonResponse } from "../protocol/client";
import { loadedWorkspaceSkills, reportSkills } from "./skills";

const dirs: string[] = [];
const restores: (() => void)[] = [];
const locked: string[] = [];
afterEach(async () => {
  for (const restore of restores.splice(0)) restore();
  for (const path of locked.splice(0)) await chmod(path, 0o755);
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A workspace whose `.opencode` holds these files. */
async function workspace(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sc-skills-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(dir, ".opencode", name, ".."), { recursive: true });
    await writeFile(join(dir, ".opencode", name), text);
  }
  return dir;
}
/** The native process answering `GET /skill` with these locations. */
function native(locations: readonly string[]): { json: () => Promise<JsonResponse> } {
  return { json: async () => ({ value: locations.map((location, i) => ({ name: `skill-${i}`, description: "secret", location })), headers: new Headers() }) };
}
/** The skill records logged from now on, as `level event` and their fields; the shared log context is left out. */
function logged(): Record<string, string>[] {
  const records: Record<string, string>[] = [];
  const previous = setLogSink((line) => {
    const [, level, , event, ...fields] = line.split(" ");
    if (!event?.startsWith("skills.")) return;
    const record: Record<string, string> = { record: `${level} ${event}` };
    for (const field of fields) {
      const [key, value] = [field.slice(0, field.indexOf("=")), field.slice(field.indexOf("=") + 1)];
      if (key !== "boot_id") record[key] = key === "duration_ms" ? "<ms>" : value.replace(/^"(.*)"$/, "$1");
    }
    records.push(record);
  });
  restores.push(() => setLogSink(previous));
  return records;
}
const skill = (name: string): string => `---\nname: ${name}\ndescription: d\n---\nBody`;

test("skills loaded from every directory the native process scans are not reported as skipped", async () => {
  const ws = await workspace({ "skills/a/SKILL.md": skill("a"), "skills/group/b/SKILL.md": skill("b"), "skill/c/SKILL.md": skill("c"),
    "skills/.hidden/SKILL.md": skill("hidden") });
  const lines = logged();
  await reportSkills(native([join(ws, ".opencode/skills/a/SKILL.md"), join(ws, ".opencode/skills/group/b/SKILL.md"),
    join(ws, ".opencode/skill/c/SKILL.md"), "/opt/profile/skills/builtin/SKILL.md"]), ws);
  expect(lines).toEqual([{ record: "INFO skills.loaded", count: "4", workspace_count: "3", duration_ms: "<ms>" }]);
});

test("a workspace skill the native process did not load is reported as not loaded", async () => {
  const ws = await workspace({ "skills/a/SKILL.md": skill("a"), "skills/nameless/SKILL.md": "---\ndescription: d\n---\nBody" });
  const lines = logged();
  await reportSkills(native([join(ws, ".opencode/skills/a/SKILL.md")]), ws);
  expect(lines).toEqual([{ record: "INFO skills.loaded", count: "1", workspace_count: "2", duration_ms: "<ms>" },
    { record: "WARNING skills.skipped", reason: "not_loaded", count: "1", skills: "skills/nameless" }]);
});

test.skipIf(process.getuid?.() === 0)("a SKILL.md or skill directory the agent cannot read is reported as unreadable", async () => {
  const ws = await workspace({ "skills/a/SKILL.md": skill("a"), "skills/locked-file/SKILL.md": skill("f"), "skills/locked-dir/SKILL.md": skill("d") });
  await chmod(join(ws, ".opencode/skills/locked-file/SKILL.md"), 0o000);
  await chmod(join(ws, ".opencode/skills/locked-dir"), 0o000);
  locked.push(join(ws, ".opencode/skills/locked-file/SKILL.md"), join(ws, ".opencode/skills/locked-dir"));
  const lines = logged();
  await reportSkills(native([join(ws, ".opencode/skills/a/SKILL.md")]), ws);
  expect(lines).toEqual([{ record: "INFO skills.loaded", count: "1", workspace_count: "3", duration_ms: "<ms>" },
    { record: "WARNING skills.skipped", reason: "unreadable", count: "2", skills: "skills/locked-dir,skills/locked-file" }]);
});

test("a looping or broken link is ignored, as the native scan does, and the other skills are still checked", async () => {
  const ws = await workspace({ "skills/a/SKILL.md": skill("a"), "skills/nameless/SKILL.md": "---\ndescription: d\n---\nBody" });
  await symlink("loop", join(ws, ".opencode/skills/loop"));
  await symlink("missing", join(ws, ".opencode/skills/broken"));
  const lines = logged();
  await reportSkills(native([join(ws, ".opencode/skills/a/SKILL.md")]), ws);
  expect(lines).toEqual([{ record: "INFO skills.loaded", count: "1", workspace_count: "2", duration_ms: "<ms>" },
    { record: "WARNING skills.skipped", reason: "not_loaded", count: "1", skills: "skills/nameless" }]);
});

test("a failed query is logged and not thrown", async () => {
  const ws = await workspace({ "skills/a/SKILL.md": skill("a") });
  const lines = logged();
  await reportSkills({ json: async () => { throw new AdapterError("request_timeout"); } }, ws);
  expect(lines).toEqual([{ record: "WARNING skills.audit_failed", error_type: "AdapterError", error_code: "request_timeout", duration_ms: "<ms>" }]);
});

test("native skills split into those loaded from their own managed directory and those provided elsewhere", async () => {
  const ws = await workspace({ "skills/report/SKILL.md": "a", "skills/another/SKILL.md": "b", "skill/notes/SKILL.md": "c" });
  const client = { json: async () => ({ headers: new Headers(), value: [
    { name: "report", location: join(ws, ".opencode/skills/report/SKILL.md") },
    { name: "report", location: join(ws, ".opencode/skills/another/SKILL.md") },
    { name: "notes", location: join(ws, ".opencode/skill/notes/SKILL.md") },
    { name: "docx", location: "<built-in>" },
  ] }) };
  expect(await loadedWorkspaceSkills(client, ws)).toEqual({ managed: ["report"], elsewhere: ["report", "notes", "docx"] });
});
