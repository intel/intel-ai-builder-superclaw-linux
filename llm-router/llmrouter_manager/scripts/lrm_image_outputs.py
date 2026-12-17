#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Digest the inputs of the image's `lrm` stage and check a directory holding its exported outputs.

The inputs are the Dockerfile instructions of the `lrm` stage and every stage it builds on, and the files
those stages copy from the build context. A directory written by `deploy/build.sh` holds the stage output
(`lrm/`) and `lrm-build.json`, which records the input digest and a digest of the output tree.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import shlex
import sys

ROOT = Path(__file__).resolve().parents[3]
STAGE = "lrm"
RECORD = "lrm-build.json"
LAUNCHER = Path("lrm/llmrouter-instance")
# .dockerignore keeps these out of the build context; any other extra file only makes the digest stricter.
IGNORED_DIRECTORIES = {"__pycache__"}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def instructions(dockerfile: Path) -> list[str]:
    result: list[str] = []
    pending = ""
    for line in dockerfile.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.endswith("\\"):
            pending += stripped[:-1].rstrip() + " "
            continue
        result.append(pending + stripped)
        pending = ""
    if pending:
        raise ValueError("Dockerfile ends inside a continued instruction")
    return result


def stage_closure(dockerfile: Path) -> list[str]:
    """The instructions of the `lrm` stage and the stages it depends on, in Dockerfile order."""
    stages: list[tuple[str, list[str]]] = []
    for instruction in instructions(dockerfile):
        words = instruction.split()
        if words[0].upper() == "FROM":
            name = words[3] if len(words) >= 4 and words[2].upper() == "AS" else ""
            stages.append((name, []))
        if not stages:
            continue
        stages[-1][1].append(instruction)
    by_name = {name: body for name, body in stages if name}
    if STAGE not in by_name:
        raise ValueError(f"Dockerfile has no {STAGE} stage")
    needed: set[str] = set()
    queue = [STAGE]
    while queue:
        name = queue.pop()
        if name in needed:
            continue
        needed.add(name)
        for instruction in by_name[name]:
            words = instruction.split()
            references = [words[1]] if words[0].upper() == "FROM" else [
                word.split("=", 1)[1] for word in words if word.startswith("--from=")]
            queue.extend(reference for reference in references if reference in by_name)
    return [instruction for name, body in stages if name in needed for instruction in body]


def context_sources(closure: list[str]) -> list[str]:
    sources: set[str] = set()
    for instruction in closure:
        words = shlex.split(instruction)
        if words[0].upper() not in ("COPY", "ADD") or any(word.startswith("--from=") for word in words):
            continue
        paths = [word for word in words[1:] if not word.startswith("--")]
        sources.update(paths[:-1])
    return sorted(sources)


def context_files(root: Path, source: str) -> list[Path]:
    path = root / source
    if path.is_file():
        return [path]
    if not path.is_dir():
        raise ValueError(f"LRM build input {source} is missing")
    return sorted(item for item in path.rglob("*")
                  if item.is_file() and not IGNORED_DIRECTORIES.intersection(item.relative_to(path).parts))


def input_digest(root: Path) -> str:
    closure = stage_closure(root / "deploy/Dockerfile")
    digest = hashlib.sha256()
    for instruction in closure:
        digest.update(f"instruction\0{instruction}\n".encode())
    for source in context_sources(closure):
        for path in context_files(root, source):
            mode = "x" if path.stat().st_mode & 0o111 else "-"
            digest.update(f"file\0{path.relative_to(root).as_posix()}\0{mode}\0{sha256(path)}\n".encode())
    return digest.hexdigest()


def output_digest(directory: Path) -> str:
    digest = hashlib.sha256()
    for path in sorted(directory.rglob("*")):
        name = path.relative_to(directory).as_posix()
        if path.is_symlink():
            entry = f"link\0{name}\0{path.readlink()}"
        elif path.is_dir():
            entry = f"dir\0{name}"
        else:
            entry = f"file\0{name}\0{path.stat().st_mode & 0o777:o}\0{sha256(path)}"
        digest.update(f"{entry}\n".encode())
    return digest.hexdigest()


def record(directory: Path, inputs: str) -> None:
    (directory / RECORD).write_text(json.dumps(
        {"inputs_sha256": inputs, "outputs_sha256": output_digest(directory / "lrm")}, indent=2) + "\n")


def verify(directory: Path, root: Path) -> str:
    names = {path.name for path in directory.iterdir()}
    if names != {"lrm", RECORD}:
        raise ValueError(f"{directory} must contain exactly lrm/ and {RECORD}")
    launcher = directory / LAUNCHER
    if not launcher.is_file():
        raise ValueError(f"{LAUNCHER} is missing")
    with launcher.open("rb") as stream:
        if stream.read(4) != b"\x7fELF":
            raise ValueError("LRM launcher is not a Linux ELF executable")
    stored = json.loads((directory / RECORD).read_text())
    inputs = input_digest(root)
    expected = {"inputs_sha256": inputs, "outputs_sha256": output_digest(directory / "lrm")}
    if not isinstance(stored, dict):
        raise ValueError(f"Invalid {RECORD}")
    mismatched = sorted(key for key in expected.keys() | stored.keys() if stored.get(key) != expected.get(key))
    if mismatched:
        raise ValueError(f"{RECORD} does not match the current LRM build inputs or the outputs: {', '.join(mismatched)}")
    return inputs


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("digest", help="print the digest of the current LRM build inputs")
    record_parser = commands.add_parser("record", help=f"write {RECORD} for an exported lrm stage")
    record_parser.add_argument("directory", type=Path)
    record_parser.add_argument("--inputs", required=True, help="input digest taken before the build")
    verify_parser = commands.add_parser("verify", help="check a directory against the current inputs")
    verify_parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    if args.command == "digest":
        print(input_digest(ROOT))  # noqa: T201  the digest is this command's output
    elif args.command == "record":
        record(args.directory, args.inputs)
    else:
        print(f"LRM build outputs verified: {verify(args.directory, ROOT)}")  # noqa: T201  build-tool CLI result


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError) as error:
        sys.exit(f"LRM build outputs: {error}")
