#!/usr/bin/env python3
"""Ensure every API Python module is available in the API container."""

from __future__ import annotations

import shlex
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
API_DIR = ROOT / "artifacts" / "api-server"
DOCKERFILE = ROOT / "docker" / "api.Dockerfile"
DOCKERIGNORE = ROOT / ".dockerignore"


def copied_api_modules(dockerfile: str) -> set[str]:
    modules: set[str] = set()
    logical_lines: list[str] = []
    current = ""

    for line in dockerfile.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        current += stripped.removesuffix("\\").strip() + " "
        if stripped.endswith("\\"):
            continue
        logical_lines.append(current)
        current = ""

    if current:
        logical_lines.append(current)

    for line in logical_lines:
        try:
            tokens = shlex.split(line)
        except ValueError as error:
            raise ValueError(f"Cannot parse Dockerfile instruction: {line}: {error}") from error
        if not tokens or tokens[0].upper() != "COPY":
            continue
        for token in tokens[1:]:
            if token.startswith("--"):
                continue
            prefix = "artifacts/api-server/"
            if token.startswith(prefix) and token.endswith(".py"):
                modules.add(token.removeprefix(prefix))
    return modules


def main() -> int:
    source_modules = {path.name for path in API_DIR.glob("*.py")}
    copied_modules = copied_api_modules(DOCKERFILE.read_text())
    ignore_rules = set(DOCKERIGNORE.read_text().splitlines())
    allowed_modules = {
        rule.removeprefix("!")
        for rule in ignore_rules
        if rule.startswith("!artifacts/api-server/") and rule.endswith(".py")
    }
    source_paths = {f"artifacts/api-server/{name}" for name in source_modules}
    copied_paths = {f"artifacts/api-server/{name}" for name in copied_modules}

    missing_from_dockerfile = source_modules - copied_modules
    missing_from_context = source_paths - allowed_modules
    nonexistent_copies = copied_modules - source_modules

    errors: list[str] = []
    if missing_from_dockerfile:
        errors.append(
            "API modules missing from docker/api.Dockerfile COPY: "
            + ", ".join(sorted(missing_from_dockerfile))
        )
    if missing_from_context:
        errors.append(
            "API modules excluded by .dockerignore: "
            + ", ".join(sorted(path.removeprefix("artifacts/api-server/") for path in missing_from_context))
        )
    if nonexistent_copies:
        errors.append(
            "Dockerfile copies missing API modules: " + ", ".join(sorted(nonexistent_copies))
        )

    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1

    print(f"All {len(source_modules)} API Python modules are included in the container build.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
