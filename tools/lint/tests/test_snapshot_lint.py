# SPDX-License-Identifier: Apache-2.0
"""Exercise the snapshot lint entry point against minimal Git repositories."""

from __future__ import annotations

import json
import os
import subprocess
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

ENTRY = Path(__file__).resolve().parents[1] / "run.sh"


class SnapshotLint(unittest.TestCase):
    def setUp(self) -> None:
        version = next(line.split("=", 1)[1] for line in ENTRY.read_text().splitlines() if line.startswith("GITLEAKS_VERSION="))
        cache = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache"))
        if not (cache / f"superclaw-lint/gitleaks-{version}/gitleaks").is_file():
            self.skipTest("run pnpm lint secrets once to prepare the pinned gitleaks executable")
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "repo"
        self.root.mkdir()
        self.env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_") and key != "LINT_BASE"}
        self.env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, XDG_CACHE_HOME=str(cache))
        self.git("init", "--quiet", "--template=", "--initial-branch=fixture")
        self.write("tools/lint/run.sh", ENTRY.read_text())
        self.write("tools/lint/check_changed.py", "")
        self.write("agent-assets/build_opencode.py", "")
        self.write("agent-assets/opencode-source.json", json.dumps({"commit": "a" * 40}))
        self.write("llm-router/.keep", "")
        self.git("update-index", "--add", "--cacheinfo", f"160000,{'a' * 40},agent-assets/opencode")
        self.shim_dir = Path(tmp.name) / "bin"
        self.shim_dir.mkdir()
        for name in ("uvx", "uv", "pnpm"):
            command = self.shim_dir / name
            command.write_text("#!/bin/sh\nexit 0\n")
            command.chmod(0o755)
        self.env["PATH"] = f"{self.shim_dir}:{self.env['PATH']}"

    def write(self, name: str | Path, content: str) -> Path:
        file = self.root / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(content)
        return file

    def git(self, *args: str) -> str:
        return subprocess.run(["git", "-c", "user.name=Lint Fixture", "-c", "user.email=fixture@example.invalid", *args],
                              cwd=self.root, env=self.env, check=True, capture_output=True, text=True).stdout.strip()

    def pin(self) -> None:
        self.git("add", "-A", "--", "tools", "agent-assets/build_opencode.py", "agent-assets/opencode-source.json", "llm-router")
        self.git("commit", "-qm", "Snapshot lint fixture")

    def lint(self, *targets: str, result: int = 0, **env: str) -> str:
        process = subprocess.run(["bash", "tools/lint/run.sh", *targets], cwd=self.root, env=self.env | env,
                                 capture_output=True, text=True, check=False, timeout=30)
        output = process.stdout + process.stderr
        self.assertEqual(process.returncode, result, output)
        return output

    def test_optional_groups_skip_only_when_every_input_is_missing(self) -> None:
        self.write("docs/scheduling.md", "# Scheduled tasks\n")
        self.pin()
        output = self.lint()
        self.assertIn("lint docs skipped", output)
        self.assertIn("lint gha skipped", output)
        for target in ("docs", "gha"):
            self.assertIn("cannot run; missing:", self.lint(target, result=1))
        self.write(".github/actionlint.yaml", "")
        self.assertIn("lint gha cannot run", self.lint(result=1))
        (self.root / ".github/workflows").mkdir()
        self.write(".agents/skills/design-docs/scripts/check_docs.py", "")
        self.assertIn("lint docs cannot run", self.lint(result=1))
        self.write(".agents/skills/design-docs/scripts/run_project_checks.sh", "printf 'fixture docs ran\\n'\n")
        (self.root / "deploy/userguide").mkdir(parents=True)
        output = self.lint()
        self.assertIn("fixture docs ran", output)
        self.assertNotIn("skipped", output)

    @unittest.skipUnless((ENTRY.parents[2] / "tools/opensource/source-checkout").is_file(),
                         "Document checker is only available in the development repository")
    def test_component_guides_are_checked_for_content_and_anchors(self) -> None:
        skill = ENTRY.parents[2] / ".agents/skills/design-docs/scripts"
        for name in ("check_docs.py", "run_project_checks.sh"):
            self.write(f".agents/skills/design-docs/scripts/{name}", (skill / name).read_text())
        for name in (Path("docs/README.md"), Path("docs") / "internal" / "README.md", Path("deploy/userguide/README.md")):
            self.write(name, "# Guide\n")
        guides = ("runtime-service/README.md", "runtime-service/src/adapter/README.md",
                  "llm-router/llmrouter_manager/README.md", "agent-assets/README.md")
        for name in guides:
            self.write(name, "# Guide\n")
        self.git("add", ".agents", "docs", "deploy", "runtime-service", "llm-router", "agent-assets/README.md")
        self.pin()
        self.lint("docs", LINT_BASE="HEAD")
        internal = self.root / "docs" / "internal"
        internal.rename(internal.with_name("hidden"))
        self.assertIn("lint docs cannot run; missing:", self.lint("docs", result=1, LINT_BASE="HEAD"))
        internal.with_name("hidden").rename(internal)
        for name in guides:
            for content in ("# Guide\n[Missing section](#missing)\n", "# Guide\nTBD\n"):
                with self.subTest(path=name, content=content):
                    file = self.write(name, content)
                    self.assertIn(f"{name}:2: tier1", self.lint("docs", result=1, LINT_BASE="HEAD"))
                    file.write_text("# Guide\n")

    def test_root_history_and_staged_changes_are_scanned(self) -> None:
        marker = 'credential = "' + 'gh' + 'p_' + 's1ntheT1c9V3ryfiktional0123456789ABCDEF' + '"\n'
        file = self.write("tools/root.txt", marker)
        self.pin()
        self.assertIn("leaks found", self.lint("secrets", result=1))
        self.git("branch", "main")
        self.assertIn("leaks found", self.lint("secrets", result=1))
        file.write_text("root with no matches\n")
        self.git("add", "tools/root.txt")
        clean_root = self.git("write-tree")
        oid = self.git("commit-tree", clean_root, "-m", "Clean root fixture")
        self.git("update-ref", "refs/heads/fixture", oid)
        self.git("branch", "-f", "main", oid)
        self.lint("secrets")
        file.write_text(marker)
        self.lint("secrets")
        self.git("add", "tools/root.txt")
        self.assertIn("leaks found", self.lint("secrets", result=1))

    def test_invalid_or_unrelated_baselines_are_errors(self) -> None:
        self.pin()
        self.assertIn("Invalid LINT_BASE", self.lint("changed", result=1, LINT_BASE="does-not-resolve"))
        tree = self.git("rev-parse", "HEAD^{tree}")
        other = self.git("commit-tree", tree, "-m", "Unrelated root")
        self.git("branch", "main", other)
        self.assertIn("No merge base", self.lint("secrets", result=1))
