// SPDX-License-Identifier: Apache-2.0
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse, type ParseError } from "jsonc-parser";
import { ProductProfileDescriptorSchema } from "@superclaw/contracts/capability";
import { AdapterError } from "../../errors";
import { object, record, type NativeObject } from "../protocol/values";

export interface ProProfile {
  /** Explicit cleaned pro source provided by packaging; no legacy fallback. */
  readonly source: string;
  readonly dependencies: string;
}
const invalid = (): never => { throw new AdapterError("unsupported_config"); };
const inside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
};
async function destination(path: string): Promise<string> {
  try {
    if ((await lstat(path)).isSymbolicLink()) return invalid();
    return await realpath(path);
  } catch (error) {
    if (object(error)?.code !== "ENOENT" || dirname(path) === path) throw error;
    return join(await destination(dirname(path)), basename(path));
  }
}
function separate(source: string, scaffold: string, outputs: string[]): void {
  const overlaps = (a: string, b: string): boolean => inside(a, b) || inside(b, a);
  if (outputs.some((output, i) => output === sep || outputs.slice(i + 1).some((other) => overlaps(output, other)) ||
      [source, scaffold].some((input) => overlaps(input, output)))) invalid();
}
async function configFile(path: string, jsonc = false): Promise<NativeObject> {
  const errors: ParseError[] = [];
  const value: unknown = jsonc ? parse(await readFile(path, "utf8"), errors, { allowTrailingComma: true }) : JSON.parse(await readFile(path, "utf8"));
  if (errors.length) invalid();
  return record(value);
}
async function checkTree(path: string): Promise<void> {
  const stat = await lstat(path);
  if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) invalid();
  if (!stat.isDirectory()) return;
  for (const name of await readdir(path)) {
    if (["node_modules", "superclaw-runtime-config.json", "hybrid-dr-progress"].includes(name)) invalid();
    await checkTree(join(path, name));
  }
}
async function checkReferences(source: string, value: unknown): Promise<void> {
  if (typeof value === "string") {
    for (const match of value.matchAll(/\{file:([^}]+)\}/g)) {
      if (!match[1].startsWith("./")) invalid();
      const target = resolve(source, match[1]);
      if (!inside(source, target) || !(await lstat(target)).isFile()) invalid();
    }
  } else if (Array.isArray(value)) {
    for (const item of value) await checkReferences(source, item);
  } else if (object(value)) {
    for (const item of Object.values(value as NativeObject)) await checkReferences(source, item);
  }
}
function dependencies(value: NativeObject): string {
  const entries = Object.entries(record(value.dependencies));
  if (!entries.every(([, version]) => typeof version === "string" && version.length > 0)) invalid();
  return JSON.stringify(entries.sort(([a], [b]) => a.localeCompare(b)));
}
function npmPlugins(config: NativeObject): { name: string; key: string }[] {
  const plugins = config.plugin;
  if (plugins === undefined) return [];
  if (!Array.isArray(plugins)) return invalid();
  return plugins.flatMap((entry: unknown) => {
    const spec = Array.isArray(entry) ? entry[0] : entry;
    if (typeof spec !== "string") return invalid();
    if (spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("file:")) return [];
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9_-][a-z0-9._-]*(?:@[^/\\:\s]+)?$/i.test(spec) || spec.includes("..")) return invalid();
    const at = spec.indexOf("@", spec.startsWith("@") ? 1 : 0);
    const name = at < 0 ? spec : spec.slice(0, at);
    if (name === "opencode-scheduler") return invalid(); // Scheduling belongs to Runtime.
    return [{ name, key: at < 0 ? `${spec}@latest` : spec }];
  });
}

/**
 * Before the child starts; never replace a live instance's configuration. `globalConfig` is the native
 * `$XDG_CONFIG_HOME/opencode`: unprepared, the pin asks npm for `@opencode-ai/plugin@<its commit hash>`.
 */
export async function materializePro(profile: ProProfile, targetPath: string, cacheHome: string, globalConfig: string): Promise<void> {
  try {
    if (![profile.source, profile.dependencies, targetPath, cacheHome, globalConfig].every(isAbsolute)) invalid();
    await checkTree(profile.source);
    const source = await realpath(profile.source);
    const scaffold = await realpath(profile.dependencies);
    const target = await destination(resolve(targetPath));
    const cacheRoot = await destination(resolve(cacheHome));
    const global = await destination(resolve(globalConfig));
    separate(source, scaffold, [target, cacheRoot, global]);
    const descriptor = ProductProfileDescriptorSchema.parse(await configFile(join(source, "profile.json")));
    if (descriptor.profile !== "pro" || descriptor.required_sidecars.length || descriptor.feature_flags.intent_classifier ||
      descriptor.feature_flags.email_agent || descriptor.feature_flags.hybrid_deep_research_agent) invalid();
    const config = await configFile(join(source, "opencode.jsonc"), true);
    const agents = object(config.agent) ?? {};
    if (["email-agent", "hybrid-deep-research", "protected-file-agent"].some((name) => name in agents)) invalid();
    await checkReferences(source, config);
    const manifest = await configFile(join(source, "package.json"));
    if (dependencies(manifest) !== dependencies(await configFile(join(scaffold, "package.json")))) invalid();
    if (!(await lstat(join(scaffold, "package-lock.json"))).isFile()) invalid();
    const modules = await realpath(join(scaffold, "node_modules"));
    if (!(await lstat(modules)).isDirectory()) invalid();
    const plugins = npmPlugins(config);
    for (const plugin of plugins) {
      if (!(await lstat(join(modules, plugin.name, "package.json"))).isFile()) invalid();
    }
    await mkdir(target, { recursive: true, mode: 0o700 });
    if ((await lstat(target)).isSymbolicLink()) invalid();
    const stage = await mkdtemp(join(target, ".pro-stage-"));
    try {
      await cp(source, stage, { recursive: true, dereference: false });
      await cp(join(scaffold, "package-lock.json"), join(stage, "package-lock.json"));
      await mkdir(join(stage, "tools"), { recursive: true });
      await rm(join(stage, "tools", "package.json"), { force: true });
      await symlink(modules, join(stage, "node_modules"), "dir");
      await symlink("../node_modules", join(stage, "tools", "node_modules"), "dir");
      await symlink("../package.json", join(stage, "tools", "package.json"));
      // target may itself be a tmpfs mount, so keep the mount point intact.
      for (const name of await readdir(target)) if (join(target, name) !== stage) await rm(join(target, name), { recursive: true, force: true });
      for (const name of await readdir(stage)) await rename(join(stage, name), join(target, name));
    } finally { await rm(stage, { recursive: true, force: true }); }
    for (const plugin of plugins) {
      const cache = await destination(join(cacheRoot, "opencode", "packages", plugin.key));
      if (!inside(cacheRoot, cache)) invalid();
      await mkdir(cache, { recursive: true, mode: 0o700 });
      await rm(join(cache, "node_modules"), { recursive: true, force: true });
      await symlink(modules, join(cache, "node_modules"), "dir");
    }
    await mkdir(global, { recursive: true, mode: 0o700 });
    for (const name of ["package.json", "package-lock.json", "node_modules"]) await rm(join(global, name), { recursive: true, force: true });
    for (const name of ["package.json", "package-lock.json"]) await cp(join(scaffold, name), join(global, name));
    await symlink(modules, join(global, "node_modules"), "dir");
  } catch {
    // Filesystem/JSON/Zod errors can expose host paths and config contents.
    throw new AdapterError("unsupported_config");
  }
}
