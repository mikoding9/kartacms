"""The connections of the job queue, which outlive a restart of PostgreSQL (D-279).

Workhorse ends its worker when one claim, clean-up or final write fails. Here such a
statement waits until PostgreSQL is back and is sent again. That is safe: each names the
claim it is about, so the second of two does nothing. Only a claim whose answer got lost
leaves something behind, a run that nobody works on, and the sweep of :mod:`queue` finds it.

What Workhorse gives a time limit (heartbeats, LISTEN, its list of workers) gets an ordinary
connection and an ordinary error, because it tries those again itself.
"""

from __future__ import annotations

import logging
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from typing import Any, Self

import psycopg
from psycopg.pq import TransactionStatus
from psycopg_pool import PoolTimeout

from karta_worker.db import Database, is_away

__all__ = ["PatientPool"]

log = logging.getLogger(__name__)

# Two are lasting ones of Workhorse's (LISTEN and heartbeats), and so many more stay open.
MAX_SIZE = 6
KEEP_IDLE = 2
LONGEST_PAUSE = 2.0


class PatientPool:
    """As much of a psycopg pool as Workhorse uses."""

    max_size = MAX_SIZE

    def __init__(self, db: Database) -> None:
        self._db = db
        self._places = threading.BoundedSemaphore(MAX_SIZE)
        self._lock = threading.Lock()
        self._idle: list[psycopg.Connection[Any]] = []
        self._away_since: float | None = None

    def connection(self, timeout: float | None = None) -> Any:
        return _Patient(self) if timeout is None else self._plain(timeout)

    def rows(self, query: str, params: tuple[Any, ...] = ()) -> list[Any]:
        """The rows of one statement, which must be safe to send twice."""

        def work(conn: psycopg.Connection[Any]) -> list[Any]:
            cur = conn.execute(query, params)
            return cur.fetchall() if cur.description else []

        return self.patiently(work)

    def patiently[T](self, work: Callable[[psycopg.Connection[Any]], T]) -> T:
        pause = 0.25
        while True:
            try:
                with self._plain(None) as conn:
                    result = work(conn)
            except Exception as e:
                if not is_away(e):
                    raise
                self._went_away(e)
            else:
                self._is_back()
                return result
            time.sleep(pause)
            pause = min(pause * 2, LONGEST_PAUSE)

    @contextmanager
    def _plain(self, timeout: float | None) -> Iterator[psycopg.Connection[Any]]:
        if not self._places.acquire(timeout=timeout):
            raise PoolTimeout(f"no free connection to the job queue in {timeout:g} s")
        conn: psycopg.Connection[Any] | None = None
        try:
            with self._lock:
                conn = self._idle.pop() if self._idle else None
            if conn is None:
                conn = self._db.connect(wait=False)
            yield conn
        finally:
            if conn is not None and not self._keep(conn):
                conn.close()
            self._places.release()

    def _keep(self, conn: psycopg.Connection[Any]) -> bool:
        if conn.closed or conn.info.transaction_status != TransactionStatus.IDLE:
            return False
        with self._lock:
            if len(self._idle) >= KEEP_IDLE:
                return False
            self._idle.append(conn)
        return True

    def _went_away(self, error: Exception) -> None:
        with self._lock:
            idle, self._idle = self._idle, []  # broken as well
            first = self._away_since is None
            if first:
                self._away_since = time.monotonic()
        for conn in idle:
            conn.close()
        if first:
            log.warning("PostgreSQL is away (%s); the job queue waits for it", error)

    def _is_back(self) -> None:
        with self._lock:
            since, self._away_since = self._away_since, None
        if since is not None:
            log.info("PostgreSQL answers again after %.0f s", time.monotonic() - since)


class _Patient:
    """A connection for what Workhorse does with one: a cursor, a statement, all its rows."""

    autocommit = True

    def __init__(self, pool: PatientPool) -> None:
        self._pool = pool

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *_: object) -> None:
        pass

    def cursor(self, **options: Any) -> _PatientCursor:
        return _PatientCursor(self._pool, options)


class _PatientCursor:
    def __init__(self, pool: PatientPool, options: dict[str, Any]) -> None:
        self._pool = pool
        self._options = options
        self.description: Any = None
        self._rows: list[Any] = []

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *_: object) -> None:
        pass

    def execute(self, query: Any, params: Any = (), **options: Any) -> Self:
        def work(conn: psycopg.Connection[Any]) -> tuple[Any, list[Any]]:
            with conn.cursor(**self._options) as cur:
                cur.execute(query, params, **options)
                return cur.description, cur.fetchall() if cur.description else []

        self.description, self._rows = self._pool.patiently(work)
        return self

    def fetchall(self) -> list[Any]:
        return self._rows
