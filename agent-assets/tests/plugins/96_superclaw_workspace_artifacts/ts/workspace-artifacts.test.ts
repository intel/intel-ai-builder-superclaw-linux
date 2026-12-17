// SPDX-License-Identifier: Apache-2.0
import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFile, mkdir, mkdtemp, rename, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPlugin } from "../../harness";

type Result = { title: string; output: string; metadata?: unknown };
type Log = { service: string; level: string; message: string; extra: Record<string, unknown> };

/** Scans of large workspaces create tens of thousands of files first. */
const LARGE = 60_000;
const CACHE_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";

async function setup(files: string[] = [], loggingUnavailable = false) {
  const base = await mkdtemp(join(tmpdir(), "workspace-artifacts-"));
  const root = join(base, "workspace");
  const write = async (path: string, data = "data") => {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), data);
  };
  /** `count` empty files in a directory, named by `name`. */
  const fill = (directory: string, count: number, name: (n: number) => string) => {
    fs.mkdirSync(join(root, directory), { recursive: true });
    for (let n = 0; n < count; n++) fs.writeFileSync(join(root, directory, name(n)), "");
  };
  await mkdir(root);
  for (const file of files) await write(file);
  const logs: Log[] = [];
  const hooks = await loadPlugin("96_superclaw_workspace_artifacts.ts", { directory: root, client: { app: { log: async ({ body }: { body: Log }) => {
    if (loggingUnavailable) throw new Error("logging unavailable");
    logs.push(body);
  } } } as never });
  let calls = 0;
  /** One tool call: `work` runs between the hooks, and the hook's result object is returned. */
  const call = async (work: () => Promise<unknown> = async () => undefined, metadata: unknown = {}, tool = "bash"): Promise<Result> => {
    const input = { tool, sessionID: "ses_root", callID: `call_${++calls}` };
    await hooks["tool.execute.before"]?.(input, { args: {} });
    await work();
    const result: Result = { title: "title", output: "output", metadata };
    await hooks["tool.execute.after"]?.({ ...input, args: {} }, result as never);
    return result;
  };
  const declared = (result: Result) => ((result.metadata as { artifacts?: { path: string }[] }).artifacts ?? [])
    .map((entry) => entry.path.slice(root.length + 1));
  const truncated = (result: Result) => (result.metadata as { artifacts_truncated?: boolean }).artifacts_truncated;
  return { base, root, hooks, logs, write, fill, call, declared, truncated };
}

/** A file is unchanged for a call that starts more than the one-second margin after its last change. */
const settle = () => Bun.sleep(1100);
const pad = (n: number, width = 5) => String(n).padStart(width, "0");
/** The logs other than `artifacts.scan_slow`, which a large scan may log on a slow machine; that warning is tested on its own. */
const unlessSlow = (logs: Log[]) => logs.filter((entry) => entry.message !== "artifacts.scan_slow");

test("a call declares the files it created or changed once, and no unchanged, hidden, linked or outside file", async () => {
  const { base, root, write, call, declared } = await setup(["old.txt", "kept.txt", "data/kept.csv"]);
  await writeFile(join(base, "outside.txt"), "outside");
  await settle();

  const first = await call(async () => {
    await write("out/report.md");
    await write("new.txt");
    await appendFile(join(root, "old.txt"), " and more");
    await write(".cache/state.json");
    await write("out/.draft.md");
    await appendFile(join(base, "outside.txt"), " changed");
    await symlink(join(base, "outside.txt"), join(root, "linked.txt"));
    await symlink(join(root, "out"), join(root, "linked-directory"));
  });
  expect(first).toEqual({ title: "title", output: "output",
    metadata: { artifacts: ["new.txt", "old.txt", "out/report.md"].map((path) => ({ path: join(root, path) })) } });

  // Nothing changed since: the result is left as the tool returned it.
  expect(await call()).toEqual({ title: "title", output: "output", metadata: {} });
  // A file a later call changes is declared again, alone.
  expect(declared(await call(() => appendFile(join(root, "new.txt"), " again")))).toEqual(["new.txt"]);
});

test("over the limit the files nearest the workspace root are declared, after the tool's own entries, and the call is marked", async () => {
  const names = (directory: string, count: number) => Array.from({ length: count }, (_, n) => `${directory}f${String(n).padStart(2, "0")}.txt`);
  const root = names("", 30), middle = names("b/", 60), deep = names("a/c/", 60);
  const { write, call } = await setup();
  const own = { source: "nas", external_file_id: "file-1", name: "clip.mp4", media_type: "video/mp4" };
  const result = await call(async () => { for (const path of [...deep, ...middle, ...root]) await write(path); }, { artifacts: [own], count: 1 });
  const metadata = result.metadata as { artifacts: unknown[]; artifacts_truncated: boolean; count: number };
  expect(metadata.artifacts[0]).toEqual(own);
  expect(metadata.artifacts.slice(1).map((entry) => (entry as { path: string }).path.split("/workspace/")[1]))
    .toEqual([...root, ...middle, ...deep.slice(0, 10)]);
  expect({ truncated: metadata.artifacts_truncated, count: metadata.count }).toEqual({ truncated: true, count: 1 });
});

test("over the entry limit the files examined are declared, the call is marked and the condition is logged when it starts", async () => {
  const { root, logs, write, fill, call } = await setup();
  fill("many", 20_000, (n) => `f${pad(n)}.txt`);
  await settle();
  const limited = { service: "superclaw-workspace-artifacts", level: "warn", message: "artifacts.scan_limited" };

  // The root's two entries, then the 20,000 files: the scan stops before the last two in name order.
  expect((await call(async () => {
    await write("report.md");
    await appendFile(join(root, "many", "f19999.txt"), "changed");
  })).metadata).toEqual({ artifacts: [{ path: join(root, "report.md") }], artifacts_truncated: true });
  expect((await call(() => write("second.md"), { artifacts: "not a list" })).metadata)
    .toEqual({ artifacts: [{ path: join(root, "second.md") }], artifacts_truncated: true });
  // A call that changed nothing is marked too, since the scan did not examine every file.
  expect((await call(async () => undefined, undefined)).metadata).toEqual({ artifacts_truncated: true });
  expect(unlessSlow(logs)).toEqual([{ ...limited, extra: { session_id: "ses_root", call_id: "call_1", reason: "entries" } }]);

  // Hidden directories are not read, so the scan completes; the next limited scan is a new condition.
  await rename(join(root, "many"), join(root, ".many"));
  expect((await call()).metadata).toEqual({});
  await rename(join(root, ".many"), join(root, "many"));
  await call();
  expect(unlessSlow(logs).map((entry) => entry.extra.call_id)).toEqual(["call_1", "call_5"]);
}, LARGE);

test("the head of every directory comes before the rest of any tail, so a large directory does not hide the others", async () => {
  const { root, write, fill, call, declared, truncated } = await setup();
  // big: 19,000 files and two subdirectories, one in its first 1,000 entries by name and one in its first tail piece.
  fill("big", 19_000, (n) => `f${pad(n)}.txt`);
  fill("later", 2_996, (n) => `l${pad(n, 4)}.txt`);
  await write("big/a-sub/new.txt");
  await write("big/f01500x/new.txt");
  await settle();

  const result = await call(async () => {
    for (const path of ["big/f00010.txt", "later/l0000.txt", "big/a-sub/new.txt", "big/f01500x/new.txt", "big/f18999.txt"]) {
      await appendFile(join(root, path), "changed");
    }
  });
  expect(declared(result)).toEqual(["big/f00010.txt", "later/l0000.txt", "big/a-sub/new.txt", "big/f01500x/new.txt"]);
  expect(truncated(result)).toBe(true);
}, LARGE);

test("a listing is read only to the listing limit, and the call is marked incomplete", async () => {
  const { logs, fill, call } = await setup();
  fill("", 25_000, (n) => `r${pad(n)}.txt`);
  await settle();
  expect((await call()).metadata).toEqual({ artifacts_truncated: true });
  expect(unlessSlow(logs).map((entry) => [entry.message, entry.extra.reason])).toEqual([["artifacts.scan_limited", "listing"]]);
}, LARGE);

test("a directory larger than one head is evaluated whole within the entry limit", async () => {
  const { logs, write, fill, call, declared } = await setup();
  fill("six", 6_000, (n) => `f${pad(n)}.txt`);
  await settle();
  const result = await call(() => write("six/zz-last.txt"));
  expect(result.metadata).toEqual({ artifacts: [{ path: expect.stringContaining("six/zz-last.txt") }] });
  expect(declared(result)).toEqual(["six/zz-last.txt"]);
  expect(unlessSlow(logs)).toEqual([]);
}, LARGE);

test("dependency directories, virtual environments and tagged caches are not read, so installed packages neither count nor are declared", async () => {
  const { logs, write, fill, call, declared } = await setup();
  fill("app/node_modules/pkg", 20_000, (n) => `${n}.js`);
  await write("env/pyvenv.cfg");
  await write("cache/CACHEDIR.TAG", `${CACHE_SIGNATURE}\n# a cache\n`);
  await write("other/CACHEDIR.TAG", "Signature: not a cache tag");
  // The markers apply only below the workspace root.
  await write("pyvenv.cfg");
  await write("CACHEDIR.TAG", CACHE_SIGNATURE);
  // An ignore file cannot re-include a dependency directory.
  await write(".ignore", "!node_modules/\n!__pycache__/\n");
  await settle();

  const result = await call(async () => {
    await write("report.md");
    await write("app/main.js");
    await write("app/node_modules/pkg/new.js");
    await write("app/__pycache__/main.cpython-312.pyc");
    await write("env/lib/python3.12/site-packages/pkg/module.py");
    await write("tools/lib/site-packages/other.py");
    await write("web/bower_components/lib.js");
    await write("web/jspm_packages/lib.js");
    await write("cache/blob.bin");
    await write("other/blob.bin");
  });
  expect(declared(result)).toEqual(["report.md", "app/main.js", "other/blob.bin"]);
  expect(result.metadata).not.toHaveProperty("artifacts_truncated");
  expect(unlessSlow(logs)).toEqual([]);
}, LARGE);

test("the ignore files of a directory and its ancestors inside the workspace exclude files, and excluded directories are not read", async () => {
  const { base, root, write, call, declared } = await setup();
  await writeFile(join(base, ".gitignore"), "*.md\n"); // Above the workspace: no effect.
  await write(".gitignore", "# generated\n*.tmp\n!keep.tmp\nbuild/\n/anchored.txt\n");
  await write("sub/.gitignore", "*.csv\n");
  await write("build/old.js");
  await settle();
  const opened = spyOn(fs, "opendirSync");
  let result: Result;
  try {
    result = await call(async () => {
      for (const path of ["report.md", "a.tmp", "keep.tmp", "build/out.js", "data.csv", "sub/data.csv", "sub/deep/x.tmp",
        "anchored.txt", "sub/anchored.txt", "Build/out.js"]) await write(path);
    });
  } finally { opened.mockRestore(); }
  // Matching is case-sensitive, and the workspace is not a Git repository.
  expect(declared(result)).toEqual(["data.csv", "keep.tmp", "report.md", "Build/out.js", "sub/anchored.txt"]);
  expect(opened.mock.calls.map(([path]) => String(path).slice(root.length))).not.toContain("/build");
});

test("an .ignore file wins over every .gitignore file, and among files of the same name the deepest wins", async () => {
  const { write, call, declared } = await setup();
  await write(".ignore", "*.log\n!b.gi\n");
  await write(".gitignore", "!a.log\n*.gi\n*.deep\n");
  await write("sub/.gitignore", "!x.log\n!*.deep\n");
  await write("sub/.ignore", "!c.ign\n");
  await write("sub/inner/.ignore", "*.ign\n");
  await settle();
  const result = await call(async () => {
    for (const path of ["a.log", "b.gi", "c.gi", "z.deep", "sub/x.log", "sub/z.deep", "sub/c.ign", "sub/inner/c.ign"]) await write(path);
  });
  expect(declared(result)).toEqual(["b.gi", "sub/c.ign", "sub/z.deep"]);
});

test("a directory one ignore file excludes and a file of higher precedence re-includes is read whole", async () => {
  const { write, call, declared } = await setup();
  await write(".gitignore", "dist/\n*.log\n");
  await write(".ignore", "!dist/\n");
  await settle();
  const result = await call(async () => {
    for (const path of ["app.log", "dist/app.js", "dist/x.log", "dist/deep/y.log"]) await write(path);
  });
  expect(declared(result)).toEqual(["dist/app.js", "dist/x.log", "dist/deep/y.log"]);
});

test("an ignore file over its size or pattern limit, or that cannot be read, is not applied and is logged once per reason", async () => {
  const { root, logs, write, call, declared } = await setup();
  const patterns = (count: number) => ["*.txt", ...Array.from({ length: count - 1 }, (_, n) => `p${n}`)].join("\n");
  await write("large/.gitignore", `*.txt\n#${"x".repeat(64 * 1024)}\n`);
  await write("large2/.gitignore", `*.txt\n#${"x".repeat(64 * 1024)}\n`);
  await write("many/.gitignore", `${patterns(1001)}\n# comment\n\n`);
  await write("most/.gitignore", `${patterns(1000)}\n# comment\n   \n`);
  await write("locked/.gitignore", "*.txt\n");
  await settle();
  const original = fs.readFileSync;
  const reads = spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]) === join(root, "locked/.gitignore")) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return original(...args);
  }) as typeof fs.readFileSync);
  try {
    const work = (round: number) => async () => {
      for (const directory of ["large", "large2", "many", "most", "locked"]) await write(`${directory}/a${round}.txt`);
    };
    expect(declared(await call(work(1)))).toEqual(["large/a1.txt", "large2/a1.txt", "locked/a1.txt", "many/a1.txt"]);
    expect(declared(await call(work(2)))).toEqual(["large/a2.txt", "large2/a2.txt", "locked/a2.txt", "many/a2.txt"]);
  } finally { reads.mockRestore(); }
  expect(unlessSlow(logs).map((entry) => [entry.message, entry.extra.call_id, entry.extra.reason])).toEqual([
    ["artifacts.ignore_file_skipped", "call_1", "too_large"],
    ["artifacts.ignore_file_skipped", "call_1", "unreadable"],
    ["artifacts.ignore_file_skipped", "call_1", "too_many_patterns"],
  ]);
});

test("another session's event is handled while a scan of 19,999 entries runs", async () => {
  const { hooks, logs, fill } = await setup();
  // 19,999 entries: 19,800 files in 199 directories.
  for (let n = 0; n < 199; n++) fill(`d${pad(n, 3)}`, n < 198 ? 100 : 0, (m) => `f${pad(m, 3)}.txt`);
  await settle();
  const opened = spyOn(fs, "opendirSync");
  try {
    const input = { tool: "bash", sessionID: "ses_a", callID: "call_a" };
    await hooks["tool.execute.before"]?.(input, { args: {} });
    let readDuringEvent = -1;
    setImmediate(async () => {
      await hooks["tool.execute.before"]?.({ tool: "read", sessionID: "ses_b", callID: "call_b" }, { args: {} });
      readDuringEvent = opened.mock.calls.length;
    });
    await hooks["tool.execute.after"]?.({ ...input, args: {} }, { title: "", output: "", metadata: {} });
    // The other session ran after the scan read the root and before it read the last directory.
    expect(readDuringEvent).toBeGreaterThan(0);
    expect(readDuringEvent).toBeLessThan(opened.mock.calls.length);
  } finally { opened.mockRestore(); }
  expect(unlessSlow(logs)).toEqual([]);
}, LARGE);

test("a scan over 200 ms is logged when the condition starts, and again after a scan of at most 200 ms", async () => {
  const { logs, write, call } = await setup();
  const original = fs.opendirSync;
  let slow = true;
  const opened = spyOn(fs, "opendirSync").mockImplementation(((...args: Parameters<typeof fs.opendirSync>) => {
    if (slow) Bun.sleepSync(250);
    return original(...args);
  }) as typeof fs.opendirSync);
  try {
    await call(() => write("a.txt"));
    await call();
    slow = false;
    await call();
    slow = true;
    await call();
  } finally { opened.mockRestore(); }
  expect(logs.map((entry) => [entry.message, entry.extra.call_id])).toEqual([["artifacts.scan_slow", "call_1"], ["artifacts.scan_slow", "call_4"]]);
  expect(logs[0]?.extra).toEqual({ session_id: "ses_root", call_id: "call_1", entries: 1, duration_ms: expect.any(Number) });
  expect(logs[0]?.extra.duration_ms).toBeGreaterThan(200);
});

test("a scan error leaves the tool result unchanged and is logged by type, also when logging is unavailable", async () => {
  for (const loggingUnavailable of [false, true]) {
    const { logs, write, call } = await setup([], loggingUnavailable);
    const denied = Object.assign(new Error("EACCES: permission denied, opendir '/workspace/private'"), { code: "EACCES" });
    const spy = spyOn(fs, "opendirSync").mockImplementation(() => { throw denied; });
    try {
      for (let n = 0; n < 2; n++) {
        expect(await call(() => write("report.md"), { artifacts: [{ path: "/workspace/own.md" }] }))
          .toEqual({ title: "title", output: "output", metadata: { artifacts: [{ path: "/workspace/own.md" }] } });
      }
    } finally { spy.mockRestore(); }
    expect(logs).toEqual(loggingUnavailable ? [] : [{ service: "superclaw-workspace-artifacts", level: "warn", message: "artifacts.scan_failed",
      extra: { session_id: "ses_root", call_id: "call_1", error: "Error", code: "EACCES" } }]);
  }
});

test("results without metadata get one, and a call without a result or a recorded start is not scanned", async () => {
  const { root, hooks, write, call } = await setup();
  // The pin hands an MCP tool's raw result to the hook and copies its `metadata` afterwards.
  const mcp = await call(() => write("mcp.txt"), undefined, "files_export");
  expect(mcp.metadata).toEqual({ artifacts: [{ path: join(root, "mcp.txt") }] });

  const spy = spyOn(fs, "opendirSync");
  try {
    const input = { tool: "task", sessionID: "ses_root", callID: "failed", args: {} };
    await hooks["tool.execute.before"]?.(input, { args: {} });
    await hooks["tool.execute.after"]?.(input, undefined as never);
    const unseen = { title: "", output: "", metadata: {} };
    await hooks["tool.execute.after"]?.({ ...input, callID: "unseen" }, unseen);
    expect(unseen.metadata).toEqual({});
    expect(spy).not.toHaveBeenCalled();
  } finally { spy.mockRestore(); }
});
