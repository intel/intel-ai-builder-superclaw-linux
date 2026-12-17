// SPDX-License-Identifier: Apache-2.0
import { mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProProfile } from "../driver/materialize";

/** Test scaffold only; reuse locked dependencies, never install them at runtime. */
export async function mockPro(root: string): Promise<ProProfile> {
  const source = fileURLToPath(new URL("./mock-pro/", import.meta.url));
  const manifestText = await readFile(join(source, "package.json"), "utf8");
  const manifest = JSON.parse(manifestText) as { name: string; version: string; dependencies: { zod: string; "@opencode-ai/plugin": string } };
  // Contracts already supplies this dependency on host and in the offline image.
  const require = createRequire(import.meta.resolve("@superclaw/contracts/capability"));
  const zodPackage = await realpath(require.resolve("zod/package.json"));
  const installed = JSON.parse(await readFile(zodPackage, "utf8")) as { version: string };
  if (installed.version !== manifest.dependencies.zod) throw new Error("Mock pro requires the locked Zod version");
  const plugin = dirname(dirname(fileURLToPath(import.meta.resolve("@opencode-ai/plugin"))));
  const installedPlugin = JSON.parse(await readFile(join(plugin, "package.json"), "utf8")) as { version: string };
  if (installedPlugin.version !== manifest.dependencies["@opencode-ai/plugin"]) throw new Error("Mock pro requires the locked plugin version");
  const dependencies = join(root, "mock-pro-deps");
  await mkdir(join(dependencies, "node_modules"), { recursive: true });
  await writeFile(join(dependencies, "package.json"), manifestText);
  // Include the plugin in the root lock entry: native startup adds this dependency and reifies if it is missing.
  // A local test scaffold description, not a release dependency build artifact.
  await writeFile(join(dependencies, "package-lock.json"), JSON.stringify({ name: manifest.name, version: manifest.version, lockfileVersion: 3,
    packages: { "": manifest, "node_modules/zod": { version: installed.version },
      "node_modules/@opencode-ai/plugin": { version: installedPlugin.version } },
  }));
  await symlink(dirname(zodPackage), join(dependencies, "node_modules", "zod"), "dir");
  await mkdir(join(dependencies, "node_modules", "@opencode-ai"), { recursive: true });
  await symlink(plugin, join(dependencies, "node_modules", "@opencode-ai", "plugin"), "dir");
  return { source, dependencies };
}
