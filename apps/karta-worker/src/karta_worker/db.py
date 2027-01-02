"""PostgreSQL for the worker (D-047, D-049, D-050).

This is the only module that opens database connections. The worker connects
as ``KARTA_WORKER_DATABASE_URL`` (the ``karta_worker`` role in Compose); when
that is not set it falls back to ``KARTA_DATABASE_URL``, as D-047 allows.

``statement_timeout`` is set on every connection from ``KARTA_DB_STATEMENT_TIMEOUT``
(D-050), never with ``ALTER ROLE``. Loading data (``ogr2ogr``, ``ANALYZE``) may
take longer, so it gets its own limit, ``KARTA_DB_LOAD_STATEMENT_TIMEOUT``.

While PostgreSQL restarts, whoever needs a connection waits for it (D-279): a job at work
goes on where it was, and ends once.
"""

from __future__ import annotations

import logging
import os
import re
import time
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field

import psycopg
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.rows import dict_row

__all__ = ["AWAY_LIMIT", "Database", "DbConfigError", "DbSettings", "is_away"]

log = logging.getLogger(__name__)

# Same format as karta-app's KARTA_DB_STATEMENT_TIMEOUT ("30s", "500ms", "2min"),
# plus hours for the load limit. PostgreSQL parses the value itself.
_TIMEOUT = re.compile(r"^\d+(ms|s|min|h)?$")
_IDENTIFIER = re.compile(r"^[a-z_][a-z0-9_]{0,62}$")

DEFAULT_STATEMENT_TIMEOUT = "30s"
DEFAULT_LOAD_STATEMENT_TIMEOUT = "1h"
# For the looks at a job's row while it works (D-273): the work waits for them.
QUICK_SECONDS = 10
# How long a job at work waits for a database that is away. Shorter than the 15 minutes
# after which karta-app asks whether an unchanged job is lost (D-155).
AWAY_LIMIT = 600.0
APPLICATION_NAME = "karta-worker"
# A connection whose other end vanished is noticed in about a minute, not after hours.
KEEPALIVE = {
    "keepalives_idle": 30,
    "keepalives_interval": 10,
    "keepalives_count": 3,
    "tcp_user_timeout": 60_000,
}

# libpq reports a failed connection without an SQLSTATE, so those that waiting can't fix
# are told apart by their message.
_FINAL_MESSAGES = ("password authentication failed", "does not exist", "pg_hba.conf")


class DbConfigError(ValueError):
    """The database settings in the environment are missing or invalid."""


def _timeout(name: str, value: str) -> str:
    if not _TIMEOUT.match(value):
        raise DbConfigError(f'{name} must look like "30s", "500ms", "2min" or "1h", got {value!r}')
    return value


def is_away(error: BaseException) -> bool:
    """Whether PostgreSQL could not be reached or went away, so that waiting helps. Not for a
    statement that was wrong or took too long."""
    if isinstance(error, psycopg.errors.ReadOnlySqlTransaction):  # the other half of a failover
        return True
    if not isinstance(error, psycopg.OperationalError | psycopg.InterfaceError):
        return False
    if error.sqlstate is not None:  # shutting down, starting, lost, or one connection too many
        return error.sqlstate.startswith(("08", "57P")) or error.sqlstate == "53300"
    return not any(text in str(error) for text in _FINAL_MESSAGES)


@dataclass(frozen=True, slots=True)
class DbSettings:
    url: str = field(repr=False)
    """A libpq URL or conninfo string. Holds the password, so it is never printed."""
    statement_timeout: str = DEFAULT_STATEMENT_TIMEOUT
    load_statement_timeout: str = DEFAULT_LOAD_STATEMENT_TIMEOUT
    data_schema: str = "karta_data"

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> DbSettings:
        env = os.environ if env is None else env
        url = (env.get("KARTA_WORKER_DATABASE_URL") or env.get("KARTA_DATABASE_URL") or "").strip()
        if not url:
            raise DbConfigError("KARTA_WORKER_DATABASE_URL is not set")
        schema = env.get("KARTA_DATA_SCHEMA", "").strip() or "karta_data"
        if not _IDENTIFIER.match(schema):
            raise DbConfigError(
                f"KARTA_DATA_SCHEMA must be a lower-case SQL identifier, got {schema!r}"
            )
        return cls(
            url=url,
            statement_timeout=_timeout(
                "KARTA_DB_STATEMENT_TIMEOUT",
                env.get("KARTA_DB_STATEMENT_TIMEOUT", "").strip() or DEFAULT_STATEMENT_TIMEOUT,
            ),
            load_statement_timeout=_timeout(
                "KARTA_DB_LOAD_STATEMENT_TIMEOUT",
                env.get("KARTA_DB_LOAD_STATEMENT_TIMEOUT", "").strip()
                or DEFAULT_LOAD_STATEMENT_TIMEOUT,
            ),
            data_schema=schema,
        )


def _options(existing: str | None, timeout: str) -> str:
    """libpq ``options`` with our statement_timeout appended (it wins: last one counts)."""
    ours = f"-c statement_timeout={timeout}"
    return f"{existing} {ours}" if existing else ours


class Database:
    """Opens connections as the worker role, each with its statement_timeout."""

    def __init__(self, settings: DbSettings) -> None:
        self.settings = settings

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> Database:
        return cls(DbSettings.from_env(env))

    @property
    def data_schema(self) -> str:
        return self.settings.data_schema

    def connect(
        self,
        *,
        autocommit: bool = True,
        load: bool = False,
        quick: bool = False,
        wait: bool = True,
    ) -> psycopg.Connection:
        """A new connection; rows come back as dicts.

        ``load=True`` uses the longer load timeout. ``quick=True`` gives up after
        ``QUICK_SECONDS``, both to connect and for a statement; without it, and with ``wait``,
        this waits for a PostgreSQL that is away, ``AWAY_LIMIT`` at most. The caller closes it
        (use ``with``). With ``autocommit=False`` use ``conn.transaction()``.
        """
        params = conninfo_to_dict(self.settings.url)
        timeout = self.settings.load_statement_timeout if load else self.settings.statement_timeout
        if quick:
            timeout = f"{QUICK_SECONDS}s"
            params["connect_timeout"] = str(QUICK_SECONDS)
        params.setdefault("connect_timeout", str(QUICK_SECONDS))
        for name, value in KEEPALIVE.items():
            params.setdefault(name, value)
        params["options"] = _options(params.get("options"), timeout)
        params.setdefault("application_name", APPLICATION_NAME)
        conninfo = make_conninfo(**params)
        wait = wait and not quick
        began, pause = time.monotonic(), 0.25
        while True:
            try:
                return psycopg.connect(conninfo, autocommit=autocommit, row_factory=dict_row)
            except psycopg.OperationalError as e:
                if not wait or not is_away(e) or time.monotonic() - began > AWAY_LIMIT:
                    raise
                if pause == 0.25:
                    log.warning("PostgreSQL is away; waiting for it")
            time.sleep(pause)
            pause = min(pause * 2, 2.0)

    @contextmanager
    def transaction(self) -> Iterator[psycopg.Connection]:
        """A connection inside one transaction: committed on success, rolled back on error."""
        with self.connect(autocommit=False) as conn, conn.transaction():
            yield conn

    def libpq_for_tools(self) -> tuple[str, dict[str, str]]:
        """Connection settings for a command-line tool (``ogr2ogr``) using the load timeout.

        Returns a conninfo string without the password, and environment
        variables for the tool's process: ``PGPASSWORD`` (kept off the command
        line, where other processes could read it) and ``PGOPTIONS`` with the
        statement_timeout.
        """
        params = conninfo_to_dict(self.settings.url)
        env: dict[str, str] = {}
        password = params.pop("password", None)
        if password:
            env["PGPASSWORD"] = str(password)
        env["PGOPTIONS"] = _options(
            params.pop("options", None), self.settings.load_statement_timeout
        )
        params.setdefault("application_name", APPLICATION_NAME)
        return make_conninfo(**params), env
