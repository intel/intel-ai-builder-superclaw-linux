#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Check that a directory holds the OpenCode build outputs for the current source lock and PIN."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

import build_opencode


OUTPUTS = {"opencode-linux-x64", "opencode-build.json", "LICENSE.opencode"}


def verify(directory: Path) -> str:
    lock, version = build_opencode.load_inputs()
    if (build_opencode.HERE / "PIN").read_text().strip() != version:
        raise ValueError("OpenCode PIN is stale; review inputs, then run build_opencode.py --write-pin")
    names = {path.name for path in directory.iterdir()}
    if names != OUTPUTS:
        raise ValueError(f"{directory} must contain exactly {', '.join(sorted(OUTPUTS))}")
    binary = directory / "opencode-linux-x64"
    with binary.open("rb") as stream:
        if stream.read(4) != b"\x7fELF":
            raise ValueError("OpenCode output is not a Linux ELF executable")
    record = json.loads((directory / "opencode-build.json").read_text())
    expected = {**lock, "agent_build": version,
                "recipe_sha256": build_opencode.sha256(build_opencode.HERE / "build_opencode.py"),
                "binary_sha256": build_opencode.sha256(binary)}
    if not isinstance(record, dict):
        raise ValueError("Invalid OpenCode build record")
    mismatched = sorted(key for key in expected.keys() | record.keys() if record.get(key) != expected.get(key))
    if mismatched:
        raise ValueError(f"OpenCode build record does not match the source lock, PIN or executable: {', '.join(mismatched)}")
    return version


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="directory with the outputs of one OpenCode build")
    args = parser.parse_args()
    print(f"OpenCode build outputs verified: {verify(args.directory)}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError) as error:
        sys.exit(f"OpenCode build outputs rejected: {error}")
