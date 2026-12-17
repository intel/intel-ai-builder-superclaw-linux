# `@superclaw/contracts` — shared wire schemas

Single source of truth for the shapes that cross a process boundary in SuperClaw.
The inventory below lists the main shapes; `DESCRIPTORS` in `scripts/gen.mjs` is the complete registry.

The real boundary between SuperClaw's processes is the wire, not the TypeScript
type system - the packages talk over HTTP, not shared memory.
So this package holds **data plus codegen, not behavioral interfaces**.
A shape is authored once and the bindings for every language that needs it are generated and committed.

## What lives here

| Shape | Authored in | Owner | Covers |
|---|---|---|---|
| `product-profile-descriptor` | `src/capability/product-profile.ts` (Zod) | TS | The product profile descriptor: profile ID, display text, required sidecars and feature flags. |
| `limit-table` | `src/instance-budgets.ts` (Zod) | entry process | The instance limit table: counts, sizes and durations, each with its unit, reason and source. `DEFAULT_LIMIT_TABLE` holds the values; `generated/python/contracts/default_limit_table.py` carries them to Python. |
| `context-window`, `context-window-error-body`, `lrm-response-headers`, `runtime-request-headers` | `src/context-window.ts` (Zod) | `llmrouter` | Retained v1.4 context-window and request-header schemas; the current LRM and Runtime do not use these bindings. |
| `runtime-problem` | `src/runtime-problem.ts` (Zod) | Runtime | Runtime API errors: RFC 9457 Problem Details and `RUNTIME_PROBLEMS`, every Runtime error code with its one status. |
| `runtime-*` (readiness, status, info, workspaces, threads, turns, events, history, trace, approvals, files) | `src/runtime-api.ts` (Zod) | Runtime | The Runtime public API's queries and bodies. |
| `RUNTIME_ROUTES` (no schema of its own) | `src/runtime-routes.ts` | Runtime | The route registry: every Runtime route with its method, path, query, bodies, statuses and errors. The Runtime dispatches by it; it generates `generated/openapi/runtime.openapi.json` and `generated/docs/runtime-api.md`. |
| `runtime-lrm-problem`, `runtime-model-settings-status` | `src/runtime-lrm.ts` (Zod) | Runtime | The Runtime's `/v1/lrm` facade over the LRM-owned DTOs of `src/lrm-instance.ts`. |

Codegen direction is **Zod-first**.

## Generated, committed artifacts (`generated/`)

Everything under `generated/` is produced by `pnpm contracts:gen` and **committed**:

```
generated/
  json-schema/   one JSON Schema per registered shape (DESCRIPTORS in scripts/gen.mjs)
  python/contracts/
                 one Pydantic v2 module per schema, plus __init__.py
                 default_limit_table.py        (the default limits)
                 input_validation.py           (validation helpers used by generated request models)
  openapi/       runtime.openapi.json: OpenAPI 3.1 of RUNTIME_ROUTES
  docs/          runtime-api.md: the Runtime API list, from RUNTIME_ROUTES
```

## Regenerating

```bash
pnpm contracts:gen
pnpm --filter @superclaw/contracts gen:check
```

Both commands cover the package outputs in a development checkout or a source snapshot. A development
checkout also generates or checks the OpenAPI YAML and A2UI catalog copies under `deploy/userguide/`.
A source snapshot omits that directory and checks only the package outputs.

The JSON Schema outputs need only Node. Pydantic generation shells out to
`datamodel-code-generator` via `uvx` (install [uv](https://docs.astral.sh/uv/));
if `uvx` is missing the script preserves the committed Python bindings and emits
a warning while the rest regenerates locally. Install uv to check Python bindings too.

For Python turn requests, `model_dump_json()` and `model_dump(mode="json")` omit unset optional fields by default. Explicit `null` for `attachments`, `thread_id` or `reasoning_effort` fails validation, as it does at the Runtime HTTP boundary.

## Importing

The package barrels `src/index.ts` and `src/capability/index.ts` are **generated
from the `DESCRIPTORS` registry** by `pnpm contracts:gen` (and committed), so a
registered schema is always exported and a removed one leaves no dangling export.
Do not hand-edit them; add the schema to `DESCRIPTORS` instead.

TS consumers import from the root barrel (`@superclaw/contracts`) or a
subpath entry point. The product profile is also grouped under a dedicated
subpath: `@superclaw/contracts/capability` (barrel at `src/capability/index.ts`).

## Drift check

`pnpm gen:check` detects drift between schema sources and committed bindings:
it generates into a temporary directory, compares with the committed files and lists each one that drifted.
It works in a copy of the tree that is not a git checkout.

## Scope

This package only **authors, generates, and gates**. Each consumer imports the
generated bindings: TS through the package, Python through `generated/python`.

The repository's hostname and credential scanner covers tracked files in this package when invoked.
