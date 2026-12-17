# SPDX-License-Identifier: Apache-2.0
from __future__ import annotations

import importlib.util
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from types import ModuleType


MODULE_ROOT = Path(__file__).resolve().parents[1]


def load_verify() -> ModuleType:
    spec = importlib.util.spec_from_file_location("agent_assets_verify", MODULE_ROOT / "verify.py")
    if spec is None or spec.loader is None:
        raise ImportError("verify.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class VerifyTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        shutil.copytree(MODULE_ROOT / "agent-config", self.root / "agent-config")
        shutil.copytree(MODULE_ROOT / "opencode-deps", self.root / "opencode-deps")
        self.verify = load_verify()

    def tearDown(self) -> None:
        self.temp.cleanup()

    def test_current_config_is_valid(self) -> None:
        self.verify.validate(self.root)

    def test_retired_capability_is_rejected(self) -> None:
        prompt = self.root / "agent-config" / "pro" / "prompts" / "stale.txt"
        prompt.write_text("Use email-agent", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "retired capability"):
            self.verify.validate(self.root)

    def test_missing_prompt_reference_is_rejected(self) -> None:
        config_path = self.root / "agent-config" / "pro" / "opencode.jsonc"
        config = json.loads(config_path.read_text(encoding="utf-8"))
        config["agent"]["superclaw-default"]["prompt"] = "{file:./prompts/missing.txt}"
        config_path.write_text(json.dumps(config), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "invalid local file reference"):
            self.verify.validate(self.root)

    def test_build_agent_must_stay_disabled(self) -> None:
        config_path = self.root / "agent-config" / "pro" / "opencode.jsonc"
        config = json.loads(config_path.read_text(encoding="utf-8"))
        config["agent"].pop("build")
        config_path.write_text(json.dumps(config), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "build agent"):
            self.verify.validate(self.root)

    def test_tools_cannot_define_private_package(self) -> None:
        package = self.root / "agent-config" / "pro" / "tools" / "package.json"
        package.write_text('{"dependencies":{"left-pad":"1.3.0"}}', encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "shared profile dependency tree"):
            self.verify.validate(self.root)

    def test_tools_cannot_contain_nested_node_modules(self) -> None:
        modules = self.root / "agent-config" / "pro" / "tools" / "nested" / "node_modules"
        modules.mkdir(parents=True)
        with self.assertRaisesRegex(ValueError, "shared profile dependency tree"):
            self.verify.validate(self.root)

    def test_scheduler_plugin_is_rejected(self) -> None:
        config_path = self.root / "agent-config" / "pro" / "opencode.jsonc"
        config = json.loads(config_path.read_text(encoding="utf-8"))
        config["plugin"] = ["opencode-scheduler@1.3.0"]
        config_path.write_text(json.dumps(config), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "scheduling belongs to Runtime"):
            self.verify.validate(self.root)

    def test_extra_bundled_dependency_is_rejected(self) -> None:
        package_path = self.root / "opencode-deps" / "package.json"
        package = json.loads(package_path.read_text(encoding="utf-8"))
        package["dependencies"]["extra"] = "1.0.0"
        package_path.write_text(json.dumps(package), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "same dependencies"):
            self.verify.validate(self.root)


if __name__ == "__main__":
    unittest.main()
