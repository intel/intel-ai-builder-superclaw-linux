# Lint checks

`pnpm lint` (or `bash tools/lint/run.sh [target]...`) runs the checks below. A full run skips `docs` or `gha` only when that check's entire input group is absent; partial inputs or missing inputs for an explicit target are errors. CI runs the same targets in the `Lint` job, except `docs`, which runs in the `Docs check` workflow. CI skips changes limited to the demo UI (`examples/runtime-demo/`), so run `pnpm lint ts` locally for those.

`changed` and `secrets` use an explicit `LINT_BASE` commit or the merge base with the first present `origin/main` or `main` ref. Invalid explicit inputs and default refs with no merge base are errors. If neither default ref exists, `changed` uses `HEAD` and `secrets` scans all history reachable from `HEAD`. A root `HEAD` is scanned regardless of the base. The secrets check also scans the index, not the entire worktree.

| Target | Tool | Scope | Enforces |
|---|---|---|---|
| `py` | ruff (`ruff.toml`) | Whole repository | Correctness rules: undefined names, unused imports and variables, bare `except`, silent `try`-`except`-`pass`, common bug patterns |
| `ts` | Biome (`biome.json`) | Runtime, contracts, agent plug-ins, demo UI | Unused imports and variables, `any`, `console`, `var`, `==`; non-null assertions warn in product code |
| `sh` | shellcheck (`.shellcheckrc`) | Tracked `*.sh` | Warnings and errors |
| `gha` | actionlint (`.github/actionlint.yaml`) | `.github/workflows/` | Workflow syntax, expressions, `needs` and runner labels; shellcheck warnings in `run:` blocks |
| `types` | pyright (`llm-router/pyrightconfig.json`) | LRM, without the research code under `routing/auto_router/` | Type errors |
| `changed` | `check_changed.py` | New files and changed lines | SPDX header and the 1500-line limit on new source files (Markdown and data files are exempt; a moved file counts as new); `pathlib`, no `print` in product code, annotated signatures and no blind `except Exception` on the lines you touch |
| `secrets` | gitleaks | Selected history and staged changes | Credentials and keys, with the default rules (`.gitleaks.toml` allows the known placeholders) |
| `pin` | Python, git | OpenCode source lock, patch/catalog hashes, builder, `agent-assets/PIN` and the `agent-assets/opencode` gitlink | `build_opencode.py --check` validates inputs and the derived PIN; the gitlink matches the locked public commit |
| `docs` | Project document checker | The checker, its project wrapper and delivery guides; source snapshots do not include these inputs | Document structure, links and prohibited content in `docs/*.md`, the design and delivery directories, and the Runtime, Adapter, LRM and agent-assets component READMEs; pattern hits count only on changed lines, with tier-two warnings, unless `DOCS_FULL=1` |

TypeScript type checking stays in the `typecheck` scripts of the packages.

## Two tiers

The correctness rules run on the whole repository and must stay at zero. The style rules in `ruff-changed.toml` would fire hundreds of times on existing code, so `check_changed.py` applies them only to lines a change adds or edits, and the file checks only to added files. Existing code moves to the rules as it is touched. A finding counts only when its own line changed: editing a function body does not require annotating its untouched signature.

## Suppressing a finding

Prefer fixing it. When a finding is a false positive or intended, suppress it on that line with the reason: `# noqa: S110  <reason>` (ruff), `// biome-ignore lint/suspicious/noConsole: <reason>` (Biome) `# shellcheck disable=SCxxxx  <reason>` or a `gitleaks:allow` comment with the reason on the line of a placeholder credential. A rule that does not fit a whole area goes into the tool's configuration, with a comment saying why.

## Versions

ruff, pyright, shellcheck, actionlint and gitleaks are pinned in `run.sh` (gitleaks by version and SHA-256, downloaded once into the user cache); Biome is pinned by `pnpm-lock.yaml`. Raise a pin in its own change, since a new version can add findings.
