"""Writes .env and .env.dev from their examples for a CI job, with fresh random secrets.

Usage: python3 -I scripts/ci-env.py [KEY=VALUE ...] [--export KEY ...]

- Every placeholder secret ("change-me...") gets a fresh random value, and the
  same old value inside other lines (the database URLs) is replaced too, in
  both files. Hex keeps the values safe in URLs; 48 characters meet every
  minimum. KARTA_SECRETS_KEY is a key, not a password: 32 bytes in base64.
- KEY=VALUE arguments override or add settings in .env.
- --export KEY appends KEY=value to $GITHUB_ENV for later steps.
- Generated values are masked in the GitHub Actions log.
- In a deploy bundle, which has no .env.dev.example, only .env is written.
"""

import base64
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
    lines = open(".env.example", encoding="utf-8").read().splitlines()
    # A deploy bundle (D-147) has no .env.dev.example; then only .env is written.
    dev_lines = (
        open(".env.dev.example", encoding="utf-8").read().splitlines()
        if os.path.exists(".env.dev.example")
        else None
    )
    replaced: dict[str, str] = {}
    for line in lines:
        m = ASSIGNMENT.match(line)
        if m and m[2].startswith("change-me"):
            value = secrets.token_hex(24)
            if m[1] == "KARTA_SECRETS_KEY":
                value = base64.b64encode(secrets.token_bytes(32)).decode()
            if m[1] == "HATCHET_ADMIN_PASSWORD":
                value += "Aa1"  # Hatchet wants upper case, lower case and a digit
            replaced[m[2]] = value
            print(f"::add-mask::{value}")

    def fill(line: str) -> str:
        for old in sorted(replaced, key=len, reverse=True):
            line = line.replace(old, replaced[old])
        return line

    out: list[str] = []
    seen: set[str] = set()
    for line in lines:
        m = ASSIGNMENT.match(line)
        if m and m[1] in overrides:
            line = f"{m[1]}={overrides[m[1]]}"
            seen.add(m[1])
        out.append(fill(line))
    out += [f"{k}={v}" for k, v in overrides.items() if k not in seen]
    files = [(".env", out)]
    if dev_lines is not None:
        files.append((".env.dev", [fill(line) for line in dev_lines]))
    for name, body in files:
        text = "\n".join(body) + "\n"
        if "change-me" in text:
            sys.exit(f"ci-env: a placeholder was left in {name}")
        with open(name, "w", encoding="utf-8") as f:
            f.write(text)
        os.chmod(name, 0o600)

    env = {m[1]: m[2] for line in out if (m := ASSIGNMENT.match(line))}
    if exports:
        with open(os.environ["GITHUB_ENV"], "a", encoding="utf-8") as f:
            for key in exports:
                f.write(f"{key}={env[key]}\n")
    names = ", ".join(overrides) or "none"
    written = " and ".join(name for name, _ in files)
    print(f"{written} written: {len(replaced)} secrets generated, overrides: {names}")


if __name__ == "__main__":
    main(sys.argv[1:])
