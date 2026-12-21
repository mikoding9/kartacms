"""Writes .env from .env.example for a CI job, with fresh random secrets.

Usage: python3 -I scripts/ci-env.py [KEY=VALUE ...] [--export KEY ...]

- Every placeholder secret ("change-me...") gets a fresh random value, and the
  same old value inside other lines (the database URLs) is replaced too. Hex
  keeps the values safe in URLs; 48 characters meet every minimum.
- KEY=VALUE arguments override or add settings.
- --export KEY appends KEY=value to $GITHUB_ENV for later steps.
- Generated values are masked in the GitHub Actions log.
"""

import os
import re
import secrets
import sys

ASSIGNMENT = re.compile(r"^([A-Z0-9_]+)=(.*)$")


def main(argv: list[str]) -> None:
    overrides: dict[str, str] = {}
    exports: list[str] = []
    args = iter(argv)
    for arg in args:
        if arg == "--export":
            exports.append(next(args))
        elif "=" in arg:
            key, value = arg.split("=", 1)
            overrides[key] = value
        else:
            sys.exit(f"ci-env: unexpected argument {arg!r}")
    drop = {"COMPOSE_PROFILES"}  # workflows pass --profile themselves

    lines = open(".env.example", encoding="utf-8").read().splitlines()
    replaced: dict[str, str] = {}
    for line in lines:
        m = ASSIGNMENT.match(line)
        if m and m[2].startswith("change-me"):
            value = secrets.token_hex(24)
            if m[1] == "HATCHET_ADMIN_PASSWORD":
                value += "Aa1"  # Hatchet wants upper case, lower case and a digit
            replaced[m[2]] = value
            print(f"::add-mask::{value}")

    out: list[str] = []
    seen: set[str] = set()
    for line in lines:
        m = ASSIGNMENT.match(line)
        if m and m[1] in drop:
            continue
        if m and m[1] in overrides:
            line = f"{m[1]}={overrides[m[1]]}"
            seen.add(m[1])
        for old in sorted(replaced, key=len, reverse=True):
            line = line.replace(old, replaced[old])
        out.append(line)
    out += [f"{k}={v}" for k, v in overrides.items() if k not in seen]
    text = "\n".join(out) + "\n"
    if "change-me" in text:
        sys.exit("ci-env: a placeholder was left in .env")
    with open(".env", "w", encoding="utf-8") as f:
        f.write(text)
    os.chmod(".env", 0o600)

    env = {m[1]: m[2] for line in out if (m := ASSIGNMENT.match(line))}
    if exports:
        with open(os.environ["GITHUB_ENV"], "a", encoding="utf-8") as f:
            for key in exports:
                f.write(f"{key}={env[key]}\n")
    names = ", ".join(overrides) or "none"
    print(f".env written: {len(replaced)} secrets generated, overrides: {names}")


if __name__ == "__main__":
    main(sys.argv[1:])
