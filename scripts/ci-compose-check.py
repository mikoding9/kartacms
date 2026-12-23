"""Checks a `docker compose config --format json` on stdin, for CI (D-147).

Usage: docker compose config --format json | python3 -I scripts/ci-compose-check.py repo|bundle

- Every file a service bind-mounts exists.
- With `bundle`: no service builds an image (the deploy bundle only pulls).
"""

import json
import os
import sys


def main(where: str) -> int:
    problems: list[str] = []
    for name, service in json.load(sys.stdin)["services"].items():
        for volume in service.get("volumes", []):
            if volume["type"] == "bind" and not os.path.exists(volume["source"]):
                problems.append(f"{name} mounts {volume['source']}, which does not exist")
        if where == "bundle" and "build" in service:
            problems.append(f"{name} builds an image; the deploy bundle only pulls")
    for problem in problems:
        print(f"::error::{problem}")
    return 1 if problems else 0


if __name__ == "__main__":
    if len(sys.argv) != 2 or sys.argv[1] not in ("repo", "bundle"):
        sys.exit(__doc__)
    sys.exit(main(sys.argv[1]))
