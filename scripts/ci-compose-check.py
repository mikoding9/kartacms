"""Checks a `docker compose config --format json` on stdin, for CI (D-147).

Usage: docker compose config --format json | python3 -I scripts/ci-compose-check.py repo|bundle

- Every file a service bind-mounts exists.
- karta-background (D-185) does background work only: no published port, no migrations.
- The workers, which open files from strangers, run with the fewest rights (D-223).
- scripts/restore.sh refuses to run beside each of kartaCMS's own services.
- With `bundle`: no service builds an image (the deploy bundle only pulls).
"""

import json
import os
import re
import sys
from pathlib import Path


def refused_by_restore() -> set[str]:
    """The services that the restore wants stopped."""
    script = Path(__file__).with_name("restore.sh").read_text(encoding="utf-8")
    found = re.search(r"^for service in ([a-z -]+); do$", script, re.MULTILINE)
    return set(found[1].split()) if found else set()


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


def worker_problems(name: str, service: dict) -> list[str]:
    problems: list[str] = []
    if service.get("cap_drop") != ["ALL"] or service.get("cap_add") or service.get("privileged"):
        problems.append(f"{name} keeps capabilities")
    if "no-new-privileges:true" not in service.get("security_opt", []):
        problems.append(f"{name} may gain privileges")
    if not service.get("read_only"):
        problems.append(f"{name} can write to its own image")
    if not any(v["target"] == "/tmp" for v in service.get("volumes", [])):  # noqa: S108
        problems.append(f"{name} has no volume on /tmp, where it makes its files")
    if not service.get("pids_limit"):
        problems.append(f"{name} has no limit on processes")
    return problems


def main(where: str) -> int:
    problems: list[str] = []
    refused = refused_by_restore()
    for name, service in json.load(sys.stdin)["services"].items():
        for volume in service.get("volumes", []):
            if volume["type"] == "bind" and not os.path.exists(volume["source"]):
                problems.append(f"{name} mounts {volume['source']}, which does not exist")
        if where == "bundle" and "build" in service:
            problems.append(f"{name} builds an image; the deploy bundle only pulls")
        if name.startswith("karta-") and name not in refused:
            problems.append(f"scripts/restore.sh would run while {name} does")
        if name == "karta-background":
            problems += background_problems(service)
        if name.startswith("karta-worker"):
            problems += worker_problems(name, service)
    for problem in problems:
        print(f"::error::{problem}")
    return 1 if problems else 0


if __name__ == "__main__":
    if len(sys.argv) != 2 or sys.argv[1] not in ("repo", "bundle"):
        sys.exit(__doc__)
    sys.exit(main(sys.argv[1]))
