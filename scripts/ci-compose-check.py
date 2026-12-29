"""Checks a `docker compose config --format json` on stdin, for CI (D-147).

Usage: docker compose config --format json | python3 -I scripts/ci-compose-check.py repo|bundle

- Every file a service bind-mounts exists.
- karta-background (D-185) does background work only: no published port, no migrations.
- The workers, which open files from strangers, run with the fewest rights (D-223).
- karta-app and karta-worker get neither the storage's root key nor the backup's, and
  with the keys of .env.example not the same one (D-221).
- Nobody can make an account in Hatchet by themselves (D-223).
- PostgreSQL is not the first process of its container (D-223).
- scripts/restore.sh refuses to run beside each of kartaCMS's own services.
- A custom tool (D-260) runs with the fewest rights, gets no secret, and is only in a network
  of its own, without a way out.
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


def tool_problems(name: str, services: dict, networks: dict) -> list[str]:
    service = services[name]
    problems = worker_problems(name, service)
    for setting in service.get("environment", {}):
        if not setting.startswith("KARTA_TOOL_"):
            problems.append(f"{name} gets {setting}")
    if service.get("ports") or service.get("network_mode"):
        problems.append(f"{name} publishes a port or uses the machine's network")
    for network in service.get("networks", {}):
        options = networks[network].get("driver_opts", {})
        modes = [options.get(f"com.docker.network.bridge.gateway_mode_ipv{v}") for v in (4, 6)]
        if not networks[network].get("internal") or modes != ["isolated", "isolated"]:
            problems.append(f"{name} is in the network {network}, which has a way out")
        for other, one in services.items():
            if network in one.get("networks", {}) and other not in (name, "karta-worker"):
                problems.append(f"{name} shares the network {network} with {other}")
    if not service.get("mem_limit"):
        problems.append(f"{name} has no limit on memory")
    return problems


def key_problems(services: dict) -> list[str]:
    """The storage keys: which service holds which. Never prints one."""
    problems: list[str] = []
    held: dict[str, str] = {}
    for name, service in services.items():
        if not name.startswith("karta-"):
            continue
        env = service.get("environment", {})
        for setting in env:
            if re.match("KARTA_(STORAGE_ADMIN|BACKUP_STORAGE|WORKER_STORAGE)_", setting):
                problems.append(f"{name} gets {setting}")
        if "KARTA_STORAGE_SECRET_KEY" in env:
            held[name] = env["KARTA_STORAGE_SECRET_KEY"]
    root = services.get("rustfs", {}).get("environment", {}).get("RUSTFS_SECRET_KEY")
    for name, secret in held.items():
        if secret == root:
            problems.append(f"{name} uses the storage's root key")
        if "worker" in name and secret == held.get("karta-app"):
            problems.append(f"{name} uses the storage key of karta-app")
    return problems


def main(where: str) -> int:
    problems: list[str] = []
    refused = refused_by_restore()
    config = json.load(sys.stdin)
    services = config["services"]
    problems += key_problems(services)
    for name, service in services.items():
        for volume in service.get("volumes", []):
            if volume["type"] == "bind" and not os.path.exists(volume["source"]):
                problems.append(f"{name} mounts {volume['source']}, which does not exist")
        if where == "bundle" and "build" in service:
            problems.append(f"{name} builds an image; the deploy bundle only pulls")
        if name.startswith("karta-") and name not in refused:
            problems.append(f"scripts/restore.sh would run while {name} does")
        if name == "postgres" and not service.get("init"):
            problems.append("postgres has no init: a stray program could make it restart")
        if name == "postgres" and "/karta/start.sh" not in (service.get("entrypoint") or []):
            problems.append("postgres starts without start.sh: one statement could restart it")
        if name == "hatchet-lite" and service["environment"].get("SERVER_ALLOW_SIGNUP") != "false":
            problems.append("Hatchet lets anyone who reaches it make an account")
        if name == "karta-background":
            problems += background_problems(service)
        if name.startswith("karta-worker"):
            problems += worker_problems(name, service)
        if name.startswith("tool-"):
            problems += tool_problems(name, services, config["networks"])
    for problem in problems:
        print(f"::error::{problem}")
    return 1 if problems else 0


if __name__ == "__main__":
    if len(sys.argv) != 2 or sys.argv[1] not in ("repo", "bundle"):
        sys.exit(__doc__)
    sys.exit(main(sys.argv[1]))
