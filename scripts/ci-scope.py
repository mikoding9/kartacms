#!/usr/bin/env python3
"""Says which CI jobs a pull request needs (D-184), from its changed files on stdin.

Prints `name=true|false` lines for $GITHUB_OUTPUT. A file that no rule names counts as
shared, and needs every product job: a rule only ever takes jobs away.
"""

import re
import sys

# The pages that nothing runs. docs/automation.md and the guide for agents (D-244) are none:
# the tests run their commands.
PAGES = re.compile(
    r"(?!docs/automation\.md$|apps/karta-app/server/guide/)(.*\.md|docs/brand/(png|svg)/.*)"
)
SITE = re.compile(r"apps/site/.*")
# Not its generated types (D-277): the codegen job checks them.
WEB = re.compile(r"apps/karta-app/web/(?!src/generated/|scripts/).*")
# The custom tools (D-260) too: the worker's tests run against them, and nothing else does.
WORKER = re.compile(r"(apps/karta-worker|tools)/.*")
# What the website's build and lint read, besides its own files.
SITE_READS = re.compile(
    r"docs/brand/.*|package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.pnpmfile\.cjs"
    r"|apps/karta-app/server/guide/.*"
    r"|\.node-version|biome\.json|\.github/workflows/ci\.yml|scripts/ci-scope\.py"
)
# What `pnpm api:guard` reads (D-220): the API's documents, its own code, and the guides,
# which nothing else runs for.
API = re.compile(
    r"apps/karta-app/server/.*|docs/.*\.md|\.github/workflows/ci\.yml|scripts/ci-scope\.py"
)


def scope(files: list[str]) -> dict[str, bool]:
    code = [f for f in files if not SITE.fullmatch(f) and not PAGES.fullmatch(f)]
    web = any(WEB.fullmatch(f) for f in code)
    worker = any(WORKER.fullmatch(f) for f in code)
    # The server too: its migrations and rules reach the panel and the worker.
    shared = any(not WEB.fullmatch(f) and not WORKER.fullmatch(f) for f in code) or not files
    return {
        "code": web or worker or shared,
        "typescript": web or shared,
        "worker": worker or shared,
        "shared": shared,
        "site": any(SITE.fullmatch(f) or SITE_READS.fullmatch(f) for f in files) or not files,
        "api": any(API.fullmatch(f) or SITE.fullmatch(f) for f in files) or not files,
    }


if __name__ == "__main__":
    for name, needed in scope(sys.stdin.read().splitlines()).items():
        print(f"{name}={str(needed).lower()}")
