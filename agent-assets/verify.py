#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
from __future__ import annotations

import json
import re
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parent
FILE_REFERENCE = re.compile(r"\{file:\./([^}]+)\}")
FORBIDDEN = re.compile(
    r"intent-classifier|hdr-sidecar|data[_-]?protection|"
    r"protected-file-agent|confirm_file_protection|run_protected_file_pipeline|"
    r"email-agent|run_email|email_send|email_reply|schedule_meeting",
    re.IGNORECASE,
)
PRIVATE_TOOL_DEPENDENCY_FILES = {
    "package.json",
    "package-lock.json",
    "npm-shrinkwrap.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
}


def fail(message: str) -> None:
    raise ValueError(message)


def validate(root: Path = ROOT) -> None:
    profile = root / "agent-config" / "pro"
    for name in ("profile.json", "opencode.jsonc", "package.json"):
        if not (profile / name).is_file():
            fail(f"missing agent-config/pro/{name}")
    for name in ("plugins", "prompts", "skills", "tools"):
        if not (profile / name).is_dir():
            fail(f"missing agent-config/pro/{name}/")

    descriptor = json.loads((profile / "profile.json").read_text(encoding="utf-8"))
    config = json.loads((profile / "opencode.jsonc").read_text(encoding="utf-8"))
    if descriptor.get("profile") != "pro":
        fail("profile.json must identify pro")
    if config.get("default_agent") != "superclaw-default":
        fail("opencode.jsonc must use superclaw-default")

    agents = config.get("agent")
    if not isinstance(agents, dict) or not isinstance(agents.get("superclaw-default"), dict):
        fail("opencode.jsonc must define superclaw-default")
    if agents.get("build") != {"disable": True}:
        fail("the built-in build agent must be explicitly disabled")

    config_text = (profile / "opencode.jsonc").read_text(encoding="utf-8")
    for relative in FILE_REFERENCE.findall(config_text):
        target = (profile / relative).resolve()
        if profile.resolve() not in target.parents or not target.is_file():
            fail(f"invalid local file reference: {relative}")

    for path in profile.rglob("*"):
        if path.is_symlink():
            fail(f"symlink is not allowed in agent config: {path.relative_to(profile)}")
        if not path.is_file() or path.suffix not in {".json", ".jsonc", ".md", ".py", ".ts", ".txt"}:
            continue
        match = FORBIDDEN.search(path.read_text(encoding="utf-8"))
        if match:
            fail(f"retired capability {match.group(0)!r} remains in {path.relative_to(profile)}")

    tools = profile / "tools"
    for path in tools.rglob("*"):
        if path.name == "node_modules" or (path.is_file() and path.name in PRIVATE_TOOL_DEPENDENCY_FILES):
            fail(
                f"tools must use the shared profile dependency tree; private dependency entry is not allowed: "
                f"{path.relative_to(profile)}"
            )

    for path in (profile / "plugins").glob("*.ts"):
        text = path.read_text(encoding="utf-8")
        if len(re.findall(r"\bexport\s+default\b", text)) != 1:
            fail(f"plugin must have exactly one default export: {path.name}")
        if re.search(r"\bexport\s+(?:const|function|class|\{)", text):
            fail(f"plugin must not expose named exports: {path.name}")

    profile_package = json.loads((profile / "package.json").read_text(encoding="utf-8"))
    deps_package = json.loads((root / "opencode-deps" / "package.json").read_text(encoding="utf-8"))
    profile_dependencies = profile_package.get("dependencies", {})
    bundled_dependencies = deps_package.get("dependencies", {})
    if profile_dependencies != bundled_dependencies:
        fail("pro and opencode-deps must declare the same dependencies for Adapter materialization")
    for plugin in config.get("plugin", []):
        name, separator, version = plugin.rpartition("@")
        if name == "opencode-scheduler":
            fail("scheduling belongs to Runtime, not the pro Profile")
        if not separator or bundled_dependencies.get(name) != version:
            fail(f"opencode-deps does not bundle configured plugin {plugin}")



def main() -> int:
    validate()
    print("agent-assets config is valid")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, json.JSONDecodeError) as error:
        print(f"agent-assets verify failed: {error}", file=sys.stderr)
        sys.exit(1)
