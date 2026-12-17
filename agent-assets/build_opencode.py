#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Build the pinned public OpenCode source with one SuperClaw patch (Linux x64)."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys


HERE = Path(__file__).resolve().parent
LOCK = HERE / "opencode-source.json"
PATCH = HERE / "opencode-patches/superclaw.patch"
MODELS = HERE / "opencode-patches/models-dev.json"


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_inputs() -> tuple[dict[str, str], str]:
    lock = json.loads(LOCK.read_text())
    if not isinstance(lock, dict) or set(lock) != {
        "repository", "commit", "version", "bun", "node", "channel", "patch_sha256", "models_sha256"
    } or not all(isinstance(value, str) for value in lock.values()):
        raise ValueError("Invalid OpenCode source lock")
    if lock["repository"] != "https://github.com/anomalyco/opencode.git":
        raise ValueError("OpenCode must be built from its public upstream")
    if not re.fullmatch(r"[0-9a-f]{40}", lock["commit"]):
        raise ValueError("OpenCode requires a full upstream commit SHA")
    for key in ("version", "bun", "node"):
        if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", lock[key]):
            raise ValueError(f"Invalid OpenCode {key}")
    if lock["channel"] != "latest":
        raise ValueError("Keep the existing latest channel and opencode.db namespace")
    for key, path in (("patch_sha256", PATCH), ("models_sha256", MODELS)):
        if lock[key] != sha256(path):
            raise ValueError(f"OpenCode source lock does not match {path.name}")
    # Include the recipe, compiler, source, patch and embedded catalog in the version.
    digest = hashlib.sha256(json.dumps(lock, sort_keys=True).encode() + Path(__file__).read_bytes()).hexdigest()
    return lock, f"{lock['version']}-superclaw.{digest[:16]}"


def run(args: list[str | Path], cwd: Path | None = None, env: dict[str, str] | None = None) -> None:
    subprocess.run(args, cwd=cwd, env=env, check=True)


def capture(args: list[str | Path], cwd: Path | None = None) -> str:
    return subprocess.run(args, cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


def prepare(directory: Path, lock: dict[str, str]) -> Path:
    source = directory / "source"
    # This is an isolated, disposable directory, never the developer's submodule.
    # Refuse reuse instead of resetting a checkout with potentially valuable edits.
    source.mkdir(parents=True, exist_ok=False)
    run(["git", "init", "--quiet", source])
    run(["git", "fetch", "--depth=1", lock["repository"], lock["commit"]], source)
    run(["git", "checkout", "--quiet", "--detach", "FETCH_HEAD"], source)
    if capture(["git", "rev-parse", "HEAD"], source) != lock["commit"]:
        raise ValueError("Fetched OpenCode source does not match the pin")
    package = json.loads((source / "packages/opencode/package.json").read_text())
    if package["version"] != lock["version"]:
        raise ValueError("Fetched OpenCode package version does not match the source lock")
    run(["git", "apply", "--check", PATCH], source)
    run(["git", "apply", PATCH], source)
    return source


def build(directory: Path, lock: dict[str, str], version: str) -> None:
    if sys.platform != "linux" or os.uname().machine != "x86_64":
        raise ValueError("OpenCode image builds require Linux x86_64")
    if capture(["bun", "--version"]) != lock["bun"]:
        raise ValueError(f"OpenCode requires Bun {lock['bun']}")
    if capture(["node", "--version"]) != f"v{lock['node']}":
        raise ValueError(f"OpenCode requires Node {lock['node']}")
    source = prepare(directory, lock)
    # Skip dependency lifecycle scripts: they would run third-party code in the build and need a native
    # toolchain, and the compiled server does not use what they prepare (node-pty, native tree-sitter).
    run(["bun", "install", "--frozen-lockfile", "--ignore-scripts", "--os=*", "--cpu=*"], source)
    env = {**os.environ, "OPENCODE_VERSION": version, "OPENCODE_CHANNEL": lock["channel"],
           "MODELS_DEV_API_JSON": str(MODELS)}
    # Never inherit a caller's release-upload or automatic version-bump settings.
    env.pop("OPENCODE_RELEASE", None)
    env.pop("OPENCODE_BUMP", None)
    run(["bun", "run", "script/build.ts", "--single", "--baseline", "--skip-install"],
        source / "packages/opencode", env)
    binary = source / "packages/opencode/dist/opencode-linux-x64-baseline/bin/opencode"
    with binary.open("rb") as stream:
        if stream.read(4) != b"\x7fELF":
            raise ValueError("OpenCode output is not a Linux ELF executable")
    if capture([binary, "--version"]) != version:
        raise ValueError("Compiled OpenCode version does not match PIN")
    output = directory / "opencode-linux-x64"
    shutil.copy2(binary, output)
    shutil.copy2(source / "LICENSE", directory / "LICENSE.opencode")
    (directory / "opencode-build.json").write_text(json.dumps({
        **lock, "agent_build": version, "recipe_sha256": sha256(Path(__file__)),
        "binary_sha256": sha256(output),
    }, indent=2) + "\n")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="verify source inputs and PIN without downloading")
    mode.add_argument("--write-pin", action="store_true", help="regenerate PIN after reviewing source input changes")
    mode.add_argument("--prepare", action="store_true", help="fetch and patch source without compiling")
    parser.add_argument("--output", type=Path, default=HERE / ".build/opencode",
                        help="build directory; its source/ subdirectory must not already exist")
    args = parser.parse_args()
    lock, version = load_inputs()
    if args.write_pin:
        (HERE / "PIN").write_text(version + "\n")
        return
    if (HERE / "PIN").read_text().strip() != version:
        raise ValueError("OpenCode PIN is stale; review inputs, then run build_opencode.py --write-pin")
    if args.check:
        print(f"OpenCode source inputs verified: {version}")
        return
    directory = args.output.resolve()
    if args.prepare:
        prepare(directory, lock)
    else:
        build(directory, lock, version)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f"OpenCode build failed: {error}")
