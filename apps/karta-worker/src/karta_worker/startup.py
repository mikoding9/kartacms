"""Waiting at start for PostgreSQL and Hatchet (D-144).

Any Compose combination may start the worker before its services, and a
managed database may be away for a moment. The worker waits up to two minutes
for each, logging what it waits for, then starts. Errors that waiting cannot
fix (a refused password, a missing database) stop it at once.

It also asks once whether its storage key may do its work (D-221). That never
stops the start: work that needs no storage goes on, and the log says what is missing.
"""

from __future__ import annotations

import logging
import os
import re
import socket
import time
from collections.abc import Callable, Mapping
from ipaddress import ip_address
from urllib.parse import parse_qs, unquote, urlsplit

import psycopg

from karta_worker.db import Database
from karta_worker.storage import Storage, StorageConfigError, StorageError

__all__ = [
    "WAIT_SECONDS",
    "ExampleSecrets",
    "ServiceUnavailable",
    "check_storage",
    "refuse_example_secrets",
    "wait_for",
    "wait_for_services",
]

log = logging.getLogger(__name__)

WAIT_SECONDS = 120.0

# libpq reports connection failures without an SQLSTATE, so these are told
# apart by their message.
_FINAL_DB_MESSAGES = ("password authentication failed", "does not exist", "pg_hba.conf")


class ServiceUnavailable(RuntimeError):
    """A service did not answer in time, or refused in a way waiting cannot fix."""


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
        if re.match("(KARTA|HATCHET)_", key)
        and (_is_example(value) or _has_example_password(value))
    ]
    if found:
        raise ExampleSecrets(
            "these settings still have the value from .env.example, which anyone can read: "
            f"{', '.join(found)}. That is allowed only while {name} is an address of this "
            "machine, such as http://localhost. On a new installation, scripts/fill-secrets.sh "
            "sets them all. With data already: docs/operations.md, "
            '"Replace a secret" (D-223)'
        )


def _transient_db_error(error: BaseException) -> bool:
    if not isinstance(error, psycopg.OperationalError):
        return False
    if error.sqlstate == "57P03":  # cannot_connect_now: starting up, in recovery
        return True
    if error.sqlstate is not None:
        return False
    message = str(error)
    return not any(text in message for text in _FINAL_DB_MESSAGES)


def _transient_network_error(error: BaseException) -> bool:
    return isinstance(error, OSError)


def wait_for(
    what: str,
    check: Callable[[], None],
    transient: Callable[[BaseException], bool],
    *,
    timeout: float = WAIT_SECONDS,
    sleep: Callable[[float], None] = time.sleep,
    now: Callable[[], float] = time.monotonic,
) -> None:
    """Calls ``check`` until it returns; raises ServiceUnavailable otherwise."""
    deadline = now() + timeout
    delay = 0.5
    waited = False
    while True:
        try:
            check()
        except Exception as error:
            if not transient(error):
                raise ServiceUnavailable(f"{what}: {error}") from error
            if now() + delay > deadline:
                raise ServiceUnavailable(
                    f"{what} did not answer within {timeout:.0f} s: {error}"
                ) from error
            if not waited:
                log.info("waiting for %s (%s), up to %.0f s", what, error, timeout)
                waited = True
            sleep(delay)
            delay = min(delay * 2, 5.0)
        else:
            if waited:
                log.info("%s answers", what)
            return


def _tcp_check(host: str, port: int) -> Callable[[], None]:
    def check() -> None:
        with socket.create_connection((host, port), timeout=3):
            pass

    return check


def _host_port(value: str) -> tuple[str, int] | None:
    host, sep, port = value.strip().rpartition(":")
    return (host, int(port)) if sep and host and port.isdigit() else None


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


def wait_for_services(
    env: Mapping[str, str] | None = None,
    *,
    timeout: float = WAIT_SECONDS,
    sleep: Callable[[float], None] = time.sleep,
) -> None:
    """Waits for PostgreSQL, then for Hatchet's gRPC and REST addresses when set.

    Without HATCHET_CLIENT_HOST_PORT the SDK takes the address from the token,
    and the SDK retries that connection itself.
    """
    env = os.environ if env is None else env
    db = Database.from_env(env)

    def db_check() -> None:
        with db.connect():
            pass

    wait_for("PostgreSQL", db_check, _transient_db_error, timeout=timeout, sleep=sleep)

    grpc = _host_port(env.get("HATCHET_CLIENT_HOST_PORT", ""))
    if grpc:
        wait_for(
            f"Hatchet at {grpc[0]}:{grpc[1]}",
            _tcp_check(*grpc),
            _transient_network_error,
            timeout=timeout,
            sleep=sleep,
        )
    rest = _url_host_port(env.get("HATCHET_CLIENT_SERVER_URL", ""))
    if rest and rest != grpc:
        wait_for(
            f"Hatchet's REST API at {rest[0]}:{rest[1]}",
            _tcp_check(*rest),
            _transient_network_error,
            timeout=timeout,
            sleep=sleep,
        )
