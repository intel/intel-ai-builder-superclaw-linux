import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const TSX = join(PKG, "node_modules", ".bin", "tsx");

/** A copy of the committed outputs that the check compares a fresh generation with. */
const committed = mkdtempSync(join(tmpdir(), "contracts-committed-"));
for (const path of ["generated", join("src", "index.ts"), join("src", "capability", "index.ts")]) {
  cpSync(join(PKG, path), join(committed, path), { recursive: true });
}
afterAll(() => rmSync(committed, { recursive: true, force: true }));

function check(): { status: number | null; stderr: string } {
  const run = spawnSync(TSX, ["scripts/gen.mjs", "--check", "--skip-python", "--against", committed], { cwd: PKG, encoding: "utf8" });
  return { status: run.status, stderr: run.stderr };
}

describe("drift gate (gen --check)", () => {
  it("passes on the committed outputs, then fails when a generated file is edited by hand", () => {
    expect(check()).toMatchObject({ status: 0 });

    appendFileSync(join(committed, "generated", "json-schema", "limit-table.json"), " ");
    const drifted = check();
    expect(drifted.status).toBe(1);
    expect(drifted.stderr).toContain(join("generated", "json-schema", "limit-table.json"));

    appendFileSync(join(committed, "generated", "a2ui", "superclaw-catalog-v1.json"), " ");
    const catalogDrifted = check();
    expect(catalogDrifted.status).toBe(1);
    expect(catalogDrifted.stderr).toContain(join("generated", "a2ui", "superclaw-catalog-v1.json"));
  }, 60_000);

  it("generates and checks a snapshot without the guide, and rejects missing or changed delivery copies when required", () => {
    const repository = mkdtempSync(join(tmpdir(), "contracts-delivery-"));
    try {
      const pkg = join(repository, "shared", "contracts");
      for (const path of ["src", "scripts", "generated", "package.json"]) {
        cpSync(join(PKG, path), join(pkg, path), { recursive: true });
      }
      symlinkSync(join(PKG, "node_modules"), join(pkg, "node_modules"), "dir");
      cpSync(join(PKG, "..", "..", "runtime-service", "package.json"), join(repository, "runtime-service", "package.json"));
      const generate = (...args: string[]) => spawnSync(TSX, ["scripts/gen.mjs", "--skip-python", ...args], { cwd: pkg, encoding: "utf8" });
      const guide = join(repository, "deploy", "userguide");
      expect(generate()).toMatchObject({ status: 0 });
      expect(generate("--check")).toMatchObject({ status: 0 });
      expect(existsSync(guide)).toBe(false);

      // A source checkout still requires delivery copies, even if the whole guide was removed.
      const tooling = join(repository, "tools", "opensource");
      mkdirSync(tooling, { recursive: true });
      appendFileSync(join(tooling, "source-checkout"), "");
      const missing = generate("--check");
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain(join("deploy", "userguide", "superclaw_api_spec.yaml"));
      expect(missing.stderr).toContain(join("deploy", "userguide", "superclaw_a2ui_catalog.json"));

      mkdirSync(guide, { recursive: true });
      expect(generate()).toMatchObject({ status: 0 });
      expect(generate("--check")).toMatchObject({ status: 0 });
      const delivered = join(guide, "superclaw_a2ui_catalog.json");
      appendFileSync(delivered, " ");
      const changed = readFileSync(delivered, "utf8");
      const run = generate("--check");
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("contracts drift: 1 committed file(s)");
      expect(run.stderr).toContain(join("deploy", "userguide", "superclaw_a2ui_catalog.json"));
      expect(readFileSync(delivered, "utf8")).toBe(changed);
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  }, 60_000);
});
