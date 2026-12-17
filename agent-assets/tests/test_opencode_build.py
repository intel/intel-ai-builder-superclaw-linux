# SPDX-License-Identifier: Apache-2.0
"""Exercise the source builder; fake only public-network fetch and the compiler."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


ASSETS = Path(__file__).resolve().parents[1]


class OpenCodeBuildTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix="opencode-build-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.assets = self.root / "assets"
        self.assets.mkdir()
        self.script = self.assets / "build_opencode.py"
        shutil.copy2(ASSETS / "build_opencode.py", self.script)
        (self.assets / "opencode-patches").mkdir()
        self.upstream = self.root / "upstream"
        self.upstream.mkdir()
        self.git = shutil.which("git")
        self.command([self.git, "init", "-q"], self.upstream)
        package = self.upstream / "packages/opencode"
        package.mkdir(parents=True)
        (package / "package.json").write_text('{"version":"1.18.25"}\n')
        (self.upstream / "LICENSE").write_text("MIT fixture\n")
        (self.upstream / "behavior").write_text("upstream\n")
        self.command([self.git, "add", "."], self.upstream)
        self.command([self.git, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
                      "commit", "-qm", "public source"], self.upstream)
        commit = self.command([self.git, "rev-parse", "HEAD"], self.upstream).stdout.strip()
        (self.upstream / "behavior").write_text("patched\n")
        self.patch = self.assets / "opencode-patches/superclaw.patch"
        self.patch.write_text(self.command([self.git, "diff", "--binary", "--full-index"], self.upstream).stdout)
        self.models = self.assets / "opencode-patches/models-dev.json"
        self.models.write_text("{}\n")
        self.lock = {
            "repository": "https://github.com/anomalyco/opencode.git", "commit": commit,
            "version": "1.18.25", "bun": "1.3.14", "node": "20.20.0", "channel": "latest",
            "patch_sha256": hashlib.sha256(self.patch.read_bytes()).hexdigest(),
            "models_sha256": hashlib.sha256(self.models.read_bytes()).hexdigest(),
        }
        self.write_lock()
        self.bin = self.root / "bin"
        self.bin.mkdir()
        node = self.bin / "node"
        node.write_text("#!/bin/sh\necho v20.20.0\n")
        node.chmod(0o755)
        # Replace only the network location; all checkout and patch operations use real Git.
        git = self.bin / "git"
        git.write_text("#!/usr/bin/env python3\nimport os, sys\n"
                       f"args=[{self.git!r},*sys.argv[1:]]\n"
                       "if len(args)>1 and args[1]=='fetch': args[3]=os.environ['TEST_UPSTREAM']\n"
                       f"os.execv({self.git!r},args)\n")
        git.chmod(0o755)
        bun = self.bin / "bun"
        bun.write_text("#!/usr/bin/env python3\nimport json, os, pathlib, sys\n"
                       "if sys.argv[1:]==['--version']: print('1.3.14'); sys.exit(0)\n"
                       "if sys.argv[1]=='install':\n"
                       " assert '--frozen-lockfile' in sys.argv and '--ignore-scripts' in sys.argv\n"
                       " sys.exit(int(os.environ.get('TEST_INSTALL_EXIT','0')))\n"
                       "assert pathlib.Path('../../behavior').read_text()=='patched\\n'\n"
                       "assert os.environ['OPENCODE_CHANNEL']=='latest'\n"
                       "assert 'OPENCODE_RELEASE' not in os.environ and 'OPENCODE_BUMP' not in os.environ\n"
                       "assert json.loads(pathlib.Path(os.environ['MODELS_DEV_API_JSON']).read_text())=={}\n"
                       "path=pathlib.Path('dist/opencode-linux-x64-baseline/bin/opencode')\n"
                       "path.parent.mkdir(parents=True)\n"
                       "path.write_bytes(b'\\x7fELFfixture')\n")
        bun.chmod(0o755)
        self.env = {**os.environ, "PATH": f"{self.bin}:{os.environ['PATH']}",
                    "TEST_UPSTREAM": str(self.upstream), "GIT_TERMINAL_PROMPT": "0"}
        self.run_builder("--write-pin", check=True)

    def command(self, args: list[str | Path], cwd: Path | None = None) -> subprocess.CompletedProcess[str]:
        return subprocess.run(args, cwd=cwd, text=True, capture_output=True, check=True)

    def write_lock(self) -> None:
        (self.assets / "opencode-source.json").write_text(json.dumps(self.lock))

    def run_builder(self, *args: str, check: bool = False) -> subprocess.CompletedProcess[str]:
        return subprocess.run(["python3", self.script, *args], env=self.env,
                              text=True, capture_output=True, check=check)

    def test_prepare_replays_the_patch_and_does_not_modify_upstream_checkout(self) -> None:
        output = self.root / "build"
        self.run_builder("--prepare", "--output", str(output), check=True)
        self.assertEqual((output / "source/behavior").read_text(), "patched\n")
        self.assertEqual(self.command([self.git, "show", "HEAD:behavior"], output / "source").stdout, "upstream\n")
        again = self.run_builder("--prepare", "--output", str(output))
        self.assertNotEqual(again.returncode, 0)
        self.assertEqual((output / "source/behavior").read_text(), "patched\n")

    def test_modified_patch_is_rejected_before_fetch(self) -> None:
        self.patch.write_text(self.patch.read_text() + "\n")
        result = self.run_builder("--prepare")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("does not match superclaw.patch", result.stderr)
        self.assertFalse((self.assets / ".build").exists())

    def test_recipe_and_upstream_changes_require_a_new_pin(self) -> None:
        original = (self.assets / "PIN").read_text()
        self.lock["commit"] = "1" * 40
        self.write_lock()
        result = self.run_builder("--check")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("PIN is stale", result.stderr)
        self.run_builder("--write-pin", check=True)
        updated = (self.assets / "PIN").read_text()
        self.assertNotEqual(updated, original)
        self.script.write_text(self.script.read_text() + "\n# recipe update\n")
        self.assertNotEqual(self.run_builder("--check").returncode, 0)

    def test_incompatible_patch_fails_instead_of_building_unpatched_source(self) -> None:
        self.patch.write_text(self.patch.read_text().replace("-upstream", "-different"))
        self.lock["patch_sha256"] = hashlib.sha256(self.patch.read_bytes()).hexdigest()
        self.write_lock()
        self.run_builder("--write-pin", check=True)
        output = self.root / "build"
        result = self.run_builder("--output", str(output))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("patch does not apply", result.stderr)
        self.assertFalse((output / "opencode-linux-x64").exists())

    def test_dependency_failure_stops_before_compilation(self) -> None:
        self.env["TEST_INSTALL_EXIT"] = "7"
        output = self.root / "build"
        result = self.run_builder("--output", str(output))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("exit status 7", result.stderr)
        self.assertFalse((output / "source/packages/opencode/dist").exists())

    def test_wrong_node_version_is_rejected_before_fetch(self) -> None:
        (self.bin / "node").write_text("#!/bin/sh\necho v18.19.1\n")
        output = self.root / "build"
        result = self.run_builder("--output", str(output))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("requires Node 20.20.0", result.stderr)
        self.assertFalse(output.exists())

    def write_outputs(self) -> Path:
        output = self.root / "outputs"
        output.mkdir()
        (output / "opencode-linux-x64").write_bytes(b"\x7fELFfixture")
        (output / "LICENSE.opencode").write_text("MIT fixture\n")
        (output / "opencode-build.json").write_text(json.dumps({
            **self.lock, "agent_build": (self.assets / "PIN").read_text().strip(),
            "recipe_sha256": hashlib.sha256(self.script.read_bytes()).hexdigest(),
            "binary_sha256": hashlib.sha256(b"\x7fELFfixture").hexdigest(),
        }))
        return output

    def run_output_check(self, output: Path) -> subprocess.CompletedProcess[str]:
        shutil.copy2(ASSETS / "verify_opencode_output.py", self.assets)
        return subprocess.run(["python3", self.assets / "verify_opencode_output.py", output], env=self.env,
                              text=True, capture_output=True)

    def test_outputs_of_the_pinned_build_are_accepted(self) -> None:
        result = self.run_output_check(self.write_outputs())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn((self.assets / "PIN").read_text().strip(), result.stdout)

    def test_outputs_with_a_replaced_executable_are_rejected(self) -> None:
        output = self.write_outputs()
        (output / "opencode-linux-x64").write_bytes(b"\x7fELFother")
        result = self.run_output_check(output)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("binary_sha256", result.stderr)

    def test_outputs_of_another_source_lock_are_rejected(self) -> None:
        output = self.write_outputs()
        self.lock["commit"] = "1" * 40
        self.write_lock()
        self.run_builder("--write-pin", check=True)
        result = self.run_output_check(output)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("agent_build", result.stderr)
        self.assertIn("commit", result.stderr)

    def test_outputs_with_a_leftover_source_checkout_are_rejected(self) -> None:
        output = self.write_outputs()
        (output / "source").mkdir()
        result = self.run_output_check(output)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("must contain exactly", result.stderr)


if __name__ == "__main__":
    unittest.main()
