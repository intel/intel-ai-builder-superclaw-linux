// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { materializePro } from "./materialize";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const descriptor = {
  schema_version: 1, profile: "pro", display_name: "Pro", description: "Test cleaned profile", required_sidecars: [],
  feature_flags: { intent_classifier: false, local_tts: false, local_vision: false, hybrid_coding_agent: false, hybrid_deep_research_agent: false, email_agent: false, skills_ui: true, agent_authoring: true },
};
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "sc-pro-test-")); roots.push(root);
  const source = join(root, "source"), dependencies = join(root, "deps"), target = join(root, "config"), cache = join(root, "cache"), global = join(root, "xdg-config", "opencode");
  await mkdir(join(source, "prompts"), { recursive: true });
  await mkdir(join(dependencies, "node_modules", "test-plugin"), { recursive: true });
  await writeFile(join(dependencies, "node_modules", "test-plugin", "package.json"), '{"name":"test-plugin","version":"1.0.0"}');
  await writeFile(join(source, "profile.json"), JSON.stringify(descriptor));
  await writeFile(join(source, "prompts", "superclaw.txt"), "prompt");
  await writeFile(join(source, "opencode.jsonc"), '{// comment\n"agent":{"custom":{"prompt":"{file:./prompts/superclaw.txt}"}},"plugin":["test-plugin@1.0.0"],}');
  for (const dir of [source, dependencies]) await writeFile(join(dir, "package.json"), '{"dependencies":{"test-plugin":"1.0.0"}}');
  await writeFile(join(dependencies, "package-lock.json"), "{}");
  return { root, source, dependencies, target, cache, global };
}
test("materializes cleaned pro and dependency/plugin links without touching source or workspace", async () => {
  const f = await fixture();
  await materializePro(f, f.target, f.cache, f.global);
  expect(await readFile(join(f.target, "prompts", "superclaw.txt"), "utf8")).toBe("prompt");
  expect(await readlink(join(f.target, "node_modules"))).toBe(join(f.dependencies, "node_modules"));
  expect(await readlink(join(f.target, "tools", "node_modules"))).toBe("../node_modules");
  expect(await readlink(join(f.cache, "opencode", "packages", "test-plugin@1.0.0", "node_modules"))).toBe(join(f.dependencies, "node_modules"));
  await writeFile(join(f.target, "stale"), "remove on next startup");
  await materializePro(f, f.target, f.cache, f.global);
  await expect(readFile(join(f.target, "stale"))).rejects.toThrow();
  expect(await readFile(join(f.source, "prompts", "superclaw.txt"), "utf8")).toBe("prompt");
});
test("prepares the native global config directory so the pin finds the plugin installed instead of asking npm", async () => {
  const f = await fixture();
  await mkdir(join(f.global, "node_modules"), { recursive: true });
  await writeFile(join(f.global, "opencode.json"), "{}");
  await materializePro(f, f.target, f.cache, f.global);
  expect(await readlink(join(f.global, "node_modules"))).toBe(join(f.dependencies, "node_modules"));
  expect(await readFile(join(f.global, "package-lock.json"), "utf8")).toBe("{}");
  expect(await readFile(join(f.global, "package.json"), "utf8")).toBe('{"dependencies":{"test-plugin":"1.0.0"}}');
  expect(await readFile(join(f.global, "opencode.json"), "utf8")).toBe("{}");
});
test("materializes the primary prompt bytes from the supplied profile", async () => {
  const f = await fixture();
  const prompt = Buffer.from("Packaged prompt — 主提示词\n");
  await writeFile(join(f.source, "prompts", "superclaw.txt"), prompt);
  await materializePro(f, f.target, f.cache, f.global);
  expect(await readFile(join(f.target, "prompts", "superclaw.txt"))).toEqual(prompt);
});
test("invalid profile or scaffold fails before replacing existing config", async () => {
  const f = await fixture();
  await mkdir(f.target); await writeFile(join(f.target, "keep"), "old config");
  await writeFile(join(f.dependencies, "package.json"), '{"dependencies":{}}');
  await expect(materializePro(f, f.target, f.cache, f.global)).rejects.toMatchObject({ code: "unsupported_config" });
  expect(await readFile(join(f.target, "keep"), "utf8")).toBe("old config");
});
test("rejects symlinks, escaping file references, legacy features and native scheduler", async () => {
  for (const mode of ["symlink", "escape", "legacy", "sidecar", "scheduler"]) {
    const f = await fixture();
    if (mode === "symlink") await symlink("/etc/passwd", join(f.source, "unsafe"));
    if (mode === "escape") await writeFile(join(f.source, "opencode.jsonc"), '{"instructions":["{file:./../outside.txt}"]}');
    if (mode === "legacy") await writeFile(join(f.source, "profile.json"), JSON.stringify({ ...descriptor, feature_flags: { ...descriptor.feature_flags, email_agent: true } }));
    if (mode === "sidecar") await writeFile(join(f.source, "profile.json"), JSON.stringify({ ...descriptor, required_sidecars: ["intent-classifier"] }));
    if (mode === "scheduler") await writeFile(join(f.source, "opencode.jsonc"), '{"plugin":["opencode-scheduler@1.3.0"]}');
    await expect(materializePro(f, f.target, f.cache, f.global)).rejects.toMatchObject({ code: "unsupported_config" });
  }
});
test("target/cache aliasing cannot replace source or dependency artifacts", async () => {
  const f = await fixture();
  const alias = join(f.root, "alias");
  await symlink(f.source, alias, "dir");
  for (const [target, cache, global] of [[join(alias, "config"), f.cache, f.global], [join(f.dependencies, "config"), f.cache, f.global],
    [f.target, join(alias, "cache"), f.global], [f.target, f.target, f.global], [f.target, f.cache, join(f.dependencies, "opencode")],
    [f.target, f.cache, join(f.target, "opencode")]]) {
    await expect(materializePro(f, target, cache, global)).rejects.toMatchObject({ code: "unsupported_config" });
  }
  expect(await readFile(join(f.source, "prompts", "superclaw.txt"), "utf8")).toBe("prompt");
  expect(await readFile(join(f.dependencies, "package-lock.json"), "utf8")).toBe("{}");
});
