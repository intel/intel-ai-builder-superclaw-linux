// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { lstat, mkdtemp, open, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { AdapterError } from "../../errors";
import { errno } from "../../../errno";
import { atomicRename } from "../../../atomic-rename";
import { logger } from "../../../log";

const log = logger("adapter");
const OWNED = ".superclaw-native-deps";
const LINKS = ["package.json", "package-lock.json", "node_modules"] as const;
const OwnerSchema = z.object({
  owner: z.literal("superclaw-project-dependencies-v1"),
  package_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  lock_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  modules: z.string(),
}).strict();
const unsupported = (): never => { throw new AdapterError("unsupported_config"); };
class ModifiedProjectDependencies extends Error {}
const modified = (): never => { throw new ModifiedProjectDependencies(); };
const digest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) { if (errno(error) !== "ENOENT") throw error; return false; }
}
async function ordinaryFile(path: string, reject = unsupported): Promise<Buffer> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 1_000_000) reject();
  return readFile(path);
}
async function ownedLinks(project: string): Promise<void> {
  for (const name of LINKS) {
    const path = join(project, name);
    if (!await exists(path)) continue;
    if (!(await lstat(path)).isSymbolicLink() || await readlink(path) !== join(OWNED, name)) modified();
  }
}

async function inspectManaged(project: string, target: string): Promise<z.infer<typeof OwnerSchema>> {
  if (!(await lstat(target)).isDirectory()) modified();
  const marker = await ordinaryFile(join(target, "owner.json"), modified);
  let value: unknown;
  try { value = JSON.parse(marker.toString("utf8")); }
  catch (error) { if (error instanceof SyntaxError) return modified(); throw error; }
  const previous = OwnerSchema.safeParse(value);
  if (!previous.success) return modified();
  await ownedLinks(project);
  const [manifest, lock] = await Promise.all([
    ordinaryFile(join(target, "package.json"), modified), ordinaryFile(join(target, "package-lock.json"), modified),
  ]);
  const modules = join(target, "node_modules");
  if (digest(manifest) !== previous.data.package_sha256 || digest(lock) !== previous.data.lock_sha256 ||
      !(await lstat(modules)).isSymbolicLink() || await readlink(modules) !== previous.data.modules) modified();
  return previous.data;
}

/** Reuse the packaged SDK without native npm initialization; never adopt or overwrite user-owned dependencies. */
export async function prepareProjectDependencies(workspace: string, scaffold: string): Promise<void> {
  const project = join(workspace, ".opencode");
  if (!await exists(project)) return;
  const info = await lstat(project);
  if (!info.isDirectory() || info.isSymbolicLink()) unsupported();
  const probe = join(project, `.superclaw-dependency-check-${crypto.randomUUID()}`);
  try {
    const file = await open(probe, "wx", 0o600);
    try { await file.close(); } finally { await rm(probe); }
  } catch (error) {
    if (!["EROFS", "EACCES", "EPERM"].includes(errno(error) ?? "")) throw error;
    log.info("project_dependencies.skipped", { reason: "read_only" });
    return;
  }
  const target = join(project, OWNED);
  const managed = await exists(target);
  if (!managed && (await Promise.all(LINKS.map((name) => exists(join(project, name))))).some(Boolean)) {
    log.warn("project_dependencies.skipped", { reason: "user_managed" });
    return;
  }
  let previous: z.infer<typeof OwnerSchema> | undefined;
  if (managed) {
    try { previous = await inspectManaged(project, target); }
    catch (error) {
      if (!(error instanceof ModifiedProjectDependencies) && errno(error) !== "ENOENT") throw error;
      log.warn("project_dependencies.skipped", { reason: "modified" });
      return;
    }
  }
  const [manifest, lock, modules] = await Promise.all([
    ordinaryFile(join(scaffold, "package.json")), ordinaryFile(join(scaffold, "package-lock.json")), realpath(join(scaffold, "node_modules")),
  ]);
  const owner = { owner: "superclaw-project-dependencies-v1" as const,
    package_sha256: digest(manifest), lock_sha256: digest(lock), modules };
  const unchanged = JSON.stringify(previous) === JSON.stringify(owner);
  let recovered = 0;
  for (const entry of await readdir(project)) {
    if (!/^\.superclaw-native-deps-stage-[a-zA-Z0-9]+$/.test(entry)) continue;
    await rm(join(project, entry), { recursive: true, force: true });
    recovered++;
  }
  if (recovered) log.info("project_dependencies.recovered", { count: recovered });
  if (!unchanged) {
    const stage = await mkdtemp(join(project, ".superclaw-native-deps-stage-"));
    try {
      for (const [name, bytes] of [["package.json", manifest], ["package-lock.json", lock], ["owner.json", Buffer.from(JSON.stringify(owner))]] as const) {
        const file = await open(join(stage, name), "wx", 0o600);
        try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
      }
      await writeFile(join(stage, ".gitignore"), "*\n", { flag: "wx", mode: 0o600 });
      await symlink(modules, join(stage, "node_modules"), "dir");
      atomicRename(stage, target, managed ? "exchange" : "noreplace");
    } finally { await rm(stage, { recursive: true, force: true }); }
  }
  for (const name of LINKS) {
    const path = join(project, name);
    try { await symlink(join(OWNED, name), path, name === "node_modules" ? "dir" : "file"); }
    catch (error) {
      if (errno(error) !== "EEXIST") throw error;
      if (!(await lstat(path)).isSymbolicLink() || await readlink(path) !== join(OWNED, name)) {
        log.warn("project_dependencies.skipped", { reason: "modified" });
        return;
      }
    }
  }
  log.info("project_dependencies.prepared", { count: LINKS.length });
}
