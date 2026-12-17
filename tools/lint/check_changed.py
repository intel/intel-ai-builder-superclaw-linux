#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Checks that apply to a change, not to the whole repository.

* Added source files carry an SPDX header and stay within 1500 lines (Markdown is exempt).
* Python lines touched by the change follow the tier-2 ruff rules in ruff-changed.toml.

Existing files are not re-checked, so the repository can adopt the rules without a clean-up first.
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
RUFF_PIN = "ruff@0.17.6"
MAX_LINES = 1500
HEADER_LINES = 5
SPDX_SUFFIXES = {".ts", ".tsx", ".mjs", ".py", ".sh"}
SIZE_SUFFIXES = SPDX_SUFFIXES | {".js", ".html", ".css"}
EXEMPT_PREFIXES = (
    "shared/contracts/generated/",
    "agent-assets/opencode/",
    "deploy/userguide/superclaw_api_spec.yaml",
    "deploy/userguide/superclaw_a2ui_catalog.json",
)


def git(*args: str) -> str:
    return subprocess.run(["git", *args], cwd=ROOT, check=True, capture_output=True, text=True).stdout


def default_base() -> str:
    for ref in ("origin/main", "main"):
        if subprocess.run(["git", "rev-parse", "--verify", "-q", ref], cwd=ROOT, capture_output=True).returncode == 0:
            return git("merge-base", "HEAD", ref).strip()
    return "HEAD"


def changed_files(base: str) -> tuple[list[str], list[str]]:
    """Return (added, added-or-modified) tracked paths, working tree against base; stage new files to include them.

    Renames are off, so a moved or copied file counts as added and gets the full new-file checks.
    """
    # -z keeps paths with spaces or non-ASCII characters whole and unquoted.
    added = git("diff", "--name-only", "-z", "--no-renames", "--diff-filter=A", base).split("\0")
    touched = git("diff", "--name-only", "-z", "--no-renames", "--diff-filter=AM", base).split("\0")
    keep = lambda paths: sorted({p for p in paths if not p.startswith(EXEMPT_PREFIXES) and (ROOT / p).is_file()})  # noqa: E731
    return keep(added), keep(touched)


def check_added(paths: list[str]) -> list[str]:
    problems = []
    for rel in paths:
        suffix = Path(rel).suffix
        if suffix not in SIZE_SUFFIXES:
            continue
        lines = (ROOT / rel).read_text(encoding="utf-8", errors="replace").splitlines()
        if suffix in SPDX_SUFFIXES and not any("SPDX-License-Identifier" in line for line in lines[:HEADER_LINES]):
            problems.append(f"{rel}: new file lacks an SPDX-License-Identifier header")
        if len(lines) > MAX_LINES:
            problems.append(f"{rel}: new file has {len(lines)} lines, limit is {MAX_LINES}")
    return problems


def touched_lines(base: str, rel: str, is_new: bool) -> set[int] | None:
    """Line numbers added or changed in rel; None means every line (a new file)."""
    if is_new:
        return None
    lines: set[int] = set()
    for hunk in re.finditer(r"^@@ -\S+ \+(\d+)(?:,(\d+))? @@", git("diff", "-U0", "--no-renames", base, "--", rel), re.M):
        start, count = int(hunk[1]), int(hunk[2] or 1)
        lines.update(range(start, start + count))
    return lines


def check_python(paths: list[str], added: set[str], base: str) -> list[str]:
    files = [p for p in paths if p.endswith(".py")]
    if not files:
        return []
    ruff = [shutil.which("ruff")] if shutil.which("ruff") else ["uvx", RUFF_PIN]
    result = subprocess.run(
        [*ruff, "check", "--config", "tools/lint/ruff-changed.toml", "--output-format", "json", "--no-cache", *files],
        cwd=ROOT, capture_output=True, text=True,
    )
    if result.returncode not in (0, 1):
        raise SystemExit(f"ruff failed:\n{result.stderr}")
    problems = []
    cache: dict[str, set[int] | None] = {}
    for item in json.loads(result.stdout or "[]"):
        rel = str(Path(item["filename"]).relative_to(ROOT))
        if rel not in cache:
            cache[rel] = touched_lines(base, rel, rel in added)
        if cache[rel] is None or item["location"]["row"] in cache[rel]:
            problems.append(f"{rel}:{item['location']['row']}: {item['code']} {item['message']}")
    return problems


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--base", help="ref to compare with (default: merge base with origin/main)")
    base = parser.parse_args().base or default_base()
    added, touched = changed_files(base)
    problems = check_added(added) + check_python(touched, set(added), base)
    for problem in problems:
        print(problem)
    print(f"checked {len(added)} added and {len(touched)} changed files against {base[:10]}: {len(problems)} problem(s)")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
