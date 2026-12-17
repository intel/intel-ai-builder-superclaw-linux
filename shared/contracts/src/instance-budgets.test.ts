import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_LIMIT_TABLE,
  LimitIdSchema,
  LimitSchema,
  LimitTableSchema,
} from "./instance-budgets.js";
import { RuntimePageQuerySchema } from "./runtime-api.js";

const GEN_PYTHON = join(dirname(fileURLToPath(import.meta.url)), "..", "generated", "python", "contracts");

const placeholder = { kind: "placeholder" } as const;

describe("limit table", () => {
  const limit = DEFAULT_LIMIT_TABLE.limits[0];

  it("the default table parses and lists every limit once", () => {
    expect(LimitTableSchema.parse(DEFAULT_LIMIT_TABLE)).toEqual(DEFAULT_LIMIT_TABLE);
    const ids = DEFAULT_LIMIT_TABLE.limits.map((l) => l.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual([...LimitIdSchema.options].sort());
  });

  it("every limit has a unit, a reason and a source", () => {
    for (const key of ["unit", "why", "source"] as const) {
      const { [key]: _dropped, ...without } = limit;
      expect(LimitSchema.safeParse(without).success, key).toBe(false);
    }
    expect(LimitSchema.safeParse({ ...limit, why: "" }).success).toBe(false);
    expect(LimitSchema.safeParse({ ...limit, unit: "furlongs" }).success).toBe(false);
  });

  it("values are positive whole numbers", () => {
    expect(LimitSchema.safeParse({ ...limit, value: 0 }).success).toBe(false);
    expect(LimitSchema.safeParse({ ...limit, value: 1.5 }).success).toBe(false);
  });

  it("an engine abort is bounded tighter than any other engine call", () => {
    const value = (id: string): number | undefined => DEFAULT_LIMIT_TABLE.limits.find((l) => l.id === id)?.value;
    expect(value("engine.abort_ms")).toBeLessThan(value("engine.call_ms") ?? 0);
  });

  it("an unanswered approval request is denied after permission.ask_timeout_ms", () => {
    expect(DEFAULT_LIMIT_TABLE.limits.find((l) => l.id === "permission.ask_timeout_ms")).toMatchObject({ value: 120_000, unit: "ms", source: { kind: "placeholder" } });
  });

  it("an unanswered question is rejected after question.ask_timeout_ms, the decided 2 minutes, as an approval", () => {
    expect(DEFAULT_LIMIT_TABLE.limits.find((l) => l.id === "question.ask_timeout_ms"))
      .toMatchObject({ value: 120_000, unit: "ms", source: { kind: "requirement" } });
  });

  it("the short-term memory limits hold the designed values, units and sources; only the snapshot's two are placeholders", () => {
    const row = (id: string) => DEFAULT_LIMIT_TABLE.limits.find((l) => l.id === id);
    const decided = { kind: "requirement", ref: "docs/short-term-memory.md#who-can-write-a-note" };
    expect(row("memory.retention_hours")).toMatchObject({ value: 168, unit: "hours", source: decided });
    expect(row("memory.note_chars")).toMatchObject({ value: 500, unit: "count", source: decided });
    expect(row("memory.notes_max")).toMatchObject({ value: 100, unit: "count", source: decided });
    expect(row("memory.writes_per_turn")).toMatchObject({ value: 20, unit: "count", source: decided });
    expect(row("memory.snapshot_chars")).toMatchObject({ value: 3_000, unit: "count", source: placeholder });
    expect(row("memory.snapshot_refresh_idle_minutes")).toMatchObject({ value: 10, unit: "minutes", source: placeholder });
    // Counts of characters follow `schedules.prompt_chars`: the unit is `count`, and the reason says what is counted.
    for (const id of ["memory.note_chars", "memory.snapshot_chars"]) expect(row(id)?.why, id).toContain("in characters");
    // A note always fits the snapshot, so the newest note is always delivered.
    expect(row("memory.note_chars")?.value).toBeLessThanOrEqual(row("memory.snapshot_chars")?.value ?? 0);
  });

  it("the default page size is one the list routes accept", () => {
    const pageLimit = DEFAULT_LIMIT_TABLE.limits.find((l) => l.id === "api.page_limit_default");
    expect(RuntimePageQuerySchema.safeParse({ limit: pageLimit?.value }).success).toBe(true);
  });
});

describe("the limit table in Python", () => {
  it("contracts.default_limit_table holds the TS table's values", () => {
    const script = [
      "import json, sys",
      "from contracts.default_limit_table import DEFAULT_LIMIT_TABLE",
      "from contracts.limit_table import LimitId",
      "assert DEFAULT_LIMIT_TABLE.model_dump(mode='json') == json.loads(sys.argv[1]), DEFAULT_LIMIT_TABLE",
      "assert next(l.value for l in DEFAULT_LIMIT_TABLE.limits if l.id == LimitId.startup_give_up_ms) == 60000",
    ].join("\n");
    expect(() =>
      execFileSync("uv", ["run", "--no-project", "--with", "pydantic", "python", "-c", script, JSON.stringify(DEFAULT_LIMIT_TABLE)], {
        cwd: join(GEN_PYTHON, ".."),
      }),
    ).not.toThrow();
  });
});

describe("generated Pydantic bindings", () => {
  it("accept the default table and reject what TS rejects", () => {
    const script = [
      "import json, sys",
      "from pydantic import ValidationError",
      "from limit_table import LimitTable",
      "LimitTable.model_validate(json.loads(sys.argv[1]))",
      "invalid = [",
      "    (LimitTable, {'contract_version': 1, 'limits': [{'id': 'sse.replay_events', 'value': 1, 'unit': 'furlongs', 'why': 'w', 'source': {'kind': 'placeholder'}}]}),",
      "    (LimitTable, {'contract_version': 1, 'limits': [{'id': 'sse.replay_events', 'value': 1, 'unit': 'events', 'source': {'kind': 'placeholder'}}]}),",
      "]",
      "for model, payload in invalid:",
      "    try:",
      "        model.model_validate(payload)",
      "    except ValidationError:",
      "        pass",
      "    else:",
      "        raise AssertionError(f'{model.__name__} accepted {payload}')",
    ].join("\n");
    expect(() =>
      execFileSync("uv", ["run", "--no-project", "--with", "pydantic", "python", "-c", script, JSON.stringify(DEFAULT_LIMIT_TABLE)], {
        cwd: GEN_PYTHON,
      }),
    ).not.toThrow();
  });
});
