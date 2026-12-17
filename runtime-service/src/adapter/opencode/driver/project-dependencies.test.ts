// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareProjectDependencies } from "./project-dependencies";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "project-dependencies-"));
  roots.push(root);
  const workspace = join(root, "workspace"), scaffold = join(root, "scaffold"), project = join(workspace, ".opencode");
  await mkdir(join(scaffold, "node_modules"), { recursive: true });
  await mkdir(join(project, "skills", "report"), { recursive: true });
  await writeFile(join(project, "skills", "report", "SKILL.md"), "unchanged skill");
  await writeFile(join(scaffold, "package.json"), '{"dependencies":{"@opencode-ai/plugin":"1.18.25"}}');
  await writeFile(join(scaffold, "package-lock.json"), '{"packages":{"":{"dependencies":{"@opencode-ai/plugin":"1.18.25"}}}}');
  return { root, workspace, scaffold, project };
}
test("offline project bootstrap reuses packaged modules, preserves skills and repairs an interrupted link publication", async () => {
  const f = await fixture();
  await prepareProjectDependencies(f.workspace, f.scaffold);
  expect((await lstat(join(f.project, "package.json"))).isSymbolicLink()).toBe(true);
  expect(await readFile(join(f.project, "package.json"), "utf8")).toBe(await readFile(join(f.scaffold, "package.json"), "utf8"));
  expect(await readlink(join(f.project, ".superclaw-native-deps", "node_modules"))).toBe(join(f.scaffold, "node_modules"));
  await rm(join(f.project, "package-lock.json"));
  await rm(join(f.project, "node_modules"));
  await mkdir(join(f.project, ".superclaw-native-deps-stage-abandoned"));
  await prepareProjectDependencies(f.workspace, f.scaffold);
  expect((await lstat(join(f.project, "node_modules"))).isSymbolicLink()).toBe(true);
  expect((await readdir(f.project)).some((name) => name.startsWith(".superclaw-native-deps-stage-"))).toBe(false);
  expect(await readFile(join(f.project, "skills", "report", "SKILL.md"), "utf8")).toBe("unchanged skill");
});
test("user-owned complete or partial dependency configuration is never adopted or overwritten", async () => {
  const f = await fixture();
  await writeFile(join(f.project, "package.json"), "user owned");
  await prepareProjectDependencies(f.workspace, f.scaffold);
  expect(await readFile(join(f.project, "package.json"), "utf8")).toBe("user owned");
  expect((await readdir(f.project)).sort()).toEqual(["package.json", "skills"]);
});
test("managed scaffold updates atomically but never overwrites a user's changed file or root link", async () => {
  const f = await fixture();
  await prepareProjectDependencies(f.workspace, f.scaffold);
  await writeFile(join(f.scaffold, "package.json"), '{"dependencies":{"@opencode-ai/plugin":"next"}}');
  await prepareProjectDependencies(f.workspace, f.scaffold);
  expect(await readFile(join(f.project, "package.json"), "utf8")).toContain("next");
  await rm(join(f.project, "package.json"));
  await writeFile(join(f.project, "package.json"), "user replacement");
  await prepareProjectDependencies(f.workspace, f.scaffold);
  expect(await readFile(join(f.project, "package.json"), "utf8")).toBe("user replacement");
});

test.each(["manifest", "lock", "modules", "owner", "missing"])("startup leaves a modified managed scaffold intact: %s", async (change) => {
  const f = await fixture();
  await prepareProjectDependencies(f.workspace, f.scaffold);
  const owned = join(f.project, ".superclaw-native-deps");
  const changed = change === "modules" ? join(f.project, "node_modules") :
    join(owned, change === "manifest" ? "package.json" : change === "lock" || change === "missing" ? "package-lock.json" : "owner.json");
  if (change === "modules") {
    await rm(changed);
    await mkdir(changed);
    await writeFile(join(changed, "installed"), "user installed");
  } else if (change === "missing") {
    await rm(changed);
  } else {
    await writeFile(changed, "user modified");
  }
  await rm(join(f.project, "package-lock.json"));
  await prepareProjectDependencies(f.workspace, f.scaffold);
  expect((await readdir(f.project)).includes("package-lock.json")).toBe(false);
  if (change === "missing") expect(await readdir(owned)).not.toContain("package-lock.json");
  else expect(await readFile(change === "modules" ? join(changed, "installed") : changed, "utf8"))
    .toBe(change === "modules" ? "user installed" : "user modified");
});

test.skipIf(process.platform !== "linux" || !Bun.which("npm"))("npm can replace managed modules without blocking subsequent bootstrap", async () => {
  const f = await fixture();
  await writeFile(join(f.scaffold, "package.json"), '{"name":"bootstrap-probe","version":"1.0.0"}');
  await writeFile(join(f.scaffold, "package-lock.json"), '{"name":"bootstrap-probe","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"bootstrap-probe","version":"1.0.0"}}}');
  const dependency = join(f.root, "offline-dependency");
  await mkdir(dependency);
  await writeFile(join(dependency, "package.json"), '{"name":"bootstrap-local-probe","version":"1.0.0"}');
  await prepareProjectDependencies(f.workspace, f.scaffold);
  const npm = Bun.spawn(["npm", "install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--save-dev", dependency], {
    cwd: f.project, stdout: "pipe", stderr: "pipe",
  });
  const [code, output, errors] = await Promise.all([npm.exited, new Response(npm.stdout).text(), new Response(npm.stderr).text()]);
  if (code !== 0) throw new Error(`Offline npm install failed: ${output}\n${errors}`);
  const manifest = join(f.project, "package.json"), lock = join(f.project, "package-lock.json");
  const installed = join(f.project, "node_modules", "bootstrap-local-probe", "package.json");
  expect((await lstat(join(f.project, "node_modules"))).isDirectory()).toBe(true);
  const before = await Promise.all([manifest, lock, installed].map((path) => readFile(path, "utf8")));
  expect(JSON.parse(before[0]!).devDependencies).toHaveProperty("bootstrap-local-probe");
  for (let attempt = 0; attempt < 2; attempt++) {
    await prepareProjectDependencies(f.workspace, f.scaffold);
    expect(await Promise.all([manifest, lock, installed].map((path) => readFile(path, "utf8")))).toEqual(before);
  }
});

test.skipIf(process.getuid?.() === 0 || process.platform === "win32")("read-only projects are left untouched", async () => {
  const f = await fixture();
  await chmod(f.project, 0o555);
  try {
    await prepareProjectDependencies(f.workspace, f.scaffold);
    expect(await readdir(f.project)).toEqual(["skills"]);
  } finally { await chmod(f.project, 0o755); }
});
