"""Checks a `docker compose config --format json` on stdin, for CI (D-147).

Usage: docker compose config --format json | python3 -I scripts/ci-compose-check.py repo|bundle

- Every file a service bind-mounts exists.
- karta-background (D-185) does background work only: no published port, no migrations.
- With `bundle`: no service builds an image (the deploy bundle only pulls).
"""

import json
import os
import sys


def background_problems(service: dict) -> list[str]:
    problems: list[str] = []
    env = service.get("environment", {})
    if env.get("KARTA_SERVER_ROLE") != "background":
        problems.append("karta-background does not have the role background")
    if env.get("KARTA_MIGRATE_ON_START") != "false":
        problems.append("karta-background migrates the database; karta-app does that")
    if service.get("ports"):
        problems.append("karta-background publishes a port")
    return problems


def main(where: str) -> int:
    problems: list[str] = []
    for name, service in json.load(sys.stdin)["services"].items():
        for volume in service.get("volumes", []):
            if volume["type"] == "bind" and not os.path.exists(volume["source"]):
                problems.append(f"{name} mounts {volume['source']}, which does not exist")
        if where == "bundle" and "build" in service:
            problems.append(f"{name} builds an image; the deploy bundle only pulls")
        if name == "karta-background":
            problems += background_problems(service)
    for problem in problems:
        print(f"::error::{problem}")
    return 1 if problems else 0


if __name__ == "__main__":
    if len(sys.argv) != 2 or sys.argv[1] not in ("repo", "bundle"):
        sys.exit(__doc__)
    sys.exit(main(sys.argv[1]))
