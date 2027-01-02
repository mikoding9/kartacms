"""Before the worker takes jobs: its settings, PostgreSQL (D-144) and its storage key (D-221).

Any Compose combination may start the worker before its services, and a managed database may
be away for a moment, so it waits for PostgreSQL. Errors that waiting cannot fix (a refused
password, a missing database) stop it at once.

It also asks once whether its storage key may do its work. That never stops the start: work
that needs no storage goes on, and the log says what is missing.
"""

from __future__ import annotations

import logging
import os
import socket
import time
from collections.abc import Callable, Mapping
from ipaddress import ip_address
from urllib.parse import parse_qs, unquote, urlsplit

import psycopg

from karta_worker.db import Database
from karta_worker.storage import Storage, StorageConfigError, StorageError

__all__ = [
    "ExampleSecrets",
    "ServiceUnavailable",
    "check_storage",
    "refuse_example_secrets",
    "wait_for_database",
]

log = logging.getLogger(__name__)


class ServiceUnavailable(RuntimeError):
    """PostgreSQL did not answer in time, or refused in a way waiting cannot fix."""


class ExampleSecrets(ValueError):
    """Settings still have the values of .env.example, on a public address."""


# Where a value may come from in .env: Compose gives the worker its own under another name.
_FROM = {
    "KARTA_WORKER_DATABASE_URL": "its password; with the bundled PostgreSQL, "
    "KARTA_WORKER_DB_PASSWORD",
    "KARTA_STORAGE_SECRET_KEY": "in .env perhaps KARTA_WORKER_STORAGE_SECRET_KEY",
}


def _is_example(value: str) -> bool:
    return value.strip().lower().startswith("change-me")


def _has_example_password(value: str) -> bool:
    try:
        parts = urlsplit(value.strip())
        given = [unquote(parts.password or ""), *parse_qs(parts.query).get("password", [])]
    except ValueError:
        return False
    return any(_is_example(password) for password in given)


def _is_this_machine(url: str) -> bool:
    try:
        host = urlsplit(url.strip()).hostname or ""
    except ValueError:
        return False
    if host == "localhost" or host.endswith(".localhost"):
        return True
    try:
        return ip_address(host).is_loopback
    except ValueError:
        return False


def refuse_example_secrets(env: Mapping[str, str] | None = None) -> None:
    """Raises ExampleSecrets for the secrets of .env.example, which anyone can read, unless
    Karta is only for this machine (D-223). As karta-app does; names settings, never a value.
    """
    env = os.environ if env is None else env
    # Older Compose files give the worker only the storage's address.
    name = "KARTA_PUBLIC_APP_URL"
    if not env.get(name, "").strip():
        name = "KARTA_PUBLIC_STORAGE_URL"
    url = env.get(name, "")
    if not url.strip() or _is_this_machine(url):
        return
    found = [
        f"{key} ({_FROM[key]})" if key in _FROM else key
        for key, value in env.items()
        if key.startswith("KARTA_") and (_is_example(value) or _has_example_password(value))
    ]
    if found:
        raise ExampleSecrets(
            "these settings still have the value from .env.example, which anyone can read: "
            f"{', '.join(found)}. That is allowed only while {name} is an address of this "
            "machine, such as http://localhost. On a new installation, scripts/fill-secrets.sh "
            "sets them all. With data already: docs/operations.md, "
            '"Replace a secret" (D-223)'
        )


def _tcp_check(host: str, port: int) -> Callable[[], None]:
    def check() -> None:
        with socket.create_connection((host, port), timeout=3):
            pass

    return check


def _url_host_port(url: str) -> tuple[str, int] | None:
    parts = urlsplit(url.strip())
    if not parts.hostname:
        return None
    return parts.hostname, parts.port or (443 if parts.scheme == "https" else 80)


def check_storage(
    storage: Storage | None = None,
    *,
    reach: Callable[[], None] | None = None,
    tries: int = 4,
    sleep: Callable[[float], None] = time.sleep,
) -> bool:
    """Logs what the storage key may not do, as an error; True when nothing is missing.

    Tried again for a few seconds: at a first start the key may still be in the making.
    """
    try:
        storage = storage or Storage.from_env()
    except StorageConfigError as e:
        log.error("storage can't be used: %s", e)
        return False
    where = _url_host_port(storage.settings.endpoint)
    if reach is None and where is not None:
        # Asked first, because the storage client itself tries for minutes.
        reach = _tcp_check(*where)
    problem = ""
    for attempt in range(tries):
        if attempt:
            sleep(5)
        try:
            if reach is not None:
                reach()
            refused = storage.refusals()
        except (OSError, StorageError) as e:
            problem = f"storage can't be used: {e}"
            continue
        if not refused:
            log.info("the storage key may do what the worker needs")
            return True
        problem = (
            f"storage refuses the worker's key. It may not: {', '.join(refused)}. The key is "
            "KARTA_WORKER_STORAGE_ACCESS_KEY, or KARTA_STORAGE_ACCESS_KEY where that isn't set. "
            "It may be unknown to storage, have a wrong secret, or lack rights: see "
            'docs/operations.md, "Storage keys"'
        )
    log.error("%s", problem)
    return False


def wait_for_database(db: Database) -> None:
    """Raises ServiceUnavailable when waiting does not help, or did not."""
    try:
        with db.connect():
            pass
    except psycopg.Error as e:
        raise ServiceUnavailable(f"PostgreSQL: {e}") from e
