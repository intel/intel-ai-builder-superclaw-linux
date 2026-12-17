import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as {
  name: string;
  exports: Record<string, string | Record<string, string>>;
};

const bunTargets = Object.entries(pkg.exports).flatMap(([subpath, target]) =>
  typeof target === "object" && target.bun !== undefined ? [[subpath, target] as const] : [],
);

describe("package exports: Bun imports the source, Node the build", () => {
  it("covers the entry's and the orchestrator's imports", () => {
    expect(bunTargets.map(([subpath]) => subpath)).toEqual([".", "./instance-budgets", "./capability"]);
  });

  for (const [subpath, target] of bunTargets) {
    it(`${subpath}: the bun target exists and the build target is its compiled twin`, () => {
      expect(existsSync(join(PKG, target.bun))).toBe(true);
      const stem = target.bun.replace(/^\.\/src\//, "./dist/").replace(/\.ts$/, "");
      expect(target.default).toBe(`${stem}.js`);
      expect(target.types).toBe(`${stem}.d.ts`);
    });
  }

  it("bun resolves ./capability by package name to the source, without dist", () => {
    const script = [
      `const m = await import("${pkg.name}/capability");`,
      `const url = import.meta.resolve("${pkg.name}/capability");`,
      'if (!url.endsWith("/src/capability/index.ts")) throw new Error(url);',
      // The capability subpath used by the Runtime Adapter.
      'if (!m.ProductProfileIdSchema.safeParse("standard").success) throw new Error("ProductProfileIdSchema");',
    ].join("\n");
    const run = spawnSync("bun", ["-e", script], { cwd: PKG, encoding: "utf8" });
    expect(run.error).toBeUndefined();
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });
});
