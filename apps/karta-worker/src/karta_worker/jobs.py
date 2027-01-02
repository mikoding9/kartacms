"""The job record (rule 8): kartaCMS's ``karta.jobs`` row is the source of truth.

The job queue hands out the work; every task writes its status, progress and result here,
with the guarded updates from the M2 contract. A guard that matches no row
means the job is no longer ours to change: ``karta-app`` cancelled it, it
finished, or a later attempt has begun (D-246), and the task stops without
writing anything else.

A second attempt begins while the first may still be alive: the queue gives a run to
another worker when the first was silent for too long. ``attempts`` says whose the
row is, so every guard names it.

While the work goes on, a database that is slow or away for a moment does not end it
(D-273): the checks and progress writes in between are tried again. The start and the
end of a job are not: they raise what went wrong.
"""

from __future__ import annotations

import json
import logging
import re
import time
import uuid
from collections.abc import Callable
from contextlib import AbstractContextManager, nullcontext
from enum import Enum, auto
from typing import Any, Protocol

import psycopg

from karta_worker.db import AWAY_LIMIT, is_away

log = logging.getLogger(__name__)

__all__ = [
    "MAX_ERROR_LENGTH",
    "JobNotRunning",
    "JobRecord",
    "Stop",
    "StopCheck",
    "safe_error",
]

MAX_ERROR_LENGTH = 500
# Progress is written at most every PROGRESS_INTERVAL seconds, or sooner when it
# moved by PROGRESS_STEP (contract: "at most every 2 s or 5 %").
PROGRESS_INTERVAL = 2.0
PROGRESS_STEP = 0.05
# Without progress to report, the job row is still checked this often, so a
# cancel from the admin panel is noticed.
CANCEL_CHECK_INTERVAL = 5.0
# What a slow or absent database raises: a statement timeout, a lost or refused connection,
# too many connections. A missing table or right is a ProgrammingError, and fails at once.
_AWAY = (psycopg.OperationalError, psycopg.InterfaceError)

# Only the run that the row names may start it: when a job was taken for lost and retried,
# two runs exist, and the older one gets no row. Only tests start a job without a run.
START_SQL = """
UPDATE karta.jobs
SET status = 'running', attempts = attempts + 1, started_at = now(), progress = 0,
    error = NULL, updated_at = now()
WHERE id = %(job_id)s AND status IN ('queued', 'running')
  AND (%(run_id)s::text IS NULL OR run_id = %(run_id)s::text)
RETURNING id, type, payload, attempts, upload_id, layer_id
"""
PROGRESS_SQL = """
UPDATE karta.jobs SET progress = %s, updated_at = now()
WHERE id = %s AND status = 'running' AND attempts = %s
"""
CHECK_SQL = "SELECT 1 FROM karta.jobs WHERE id = %s AND status = 'running' AND attempts = %s"
# Whether the commit of an attempt's end got through when its answer did not.
RESULT_SQL = """
SELECT result FROM karta.jobs WHERE id = %s AND status = 'succeeded' AND attempts = %s
"""
# A restart also takes what only a tool noticed, such as ogr2ogr at work in the database.
RESTARTED_SQL = """
SELECT pg_postmaster_start_time() > started_at AS restarted FROM karta.jobs WHERE id = %s
"""
# Shared, so that no later attempt begins until the transaction ends.
LATEST_SQL = "SELECT 1 FROM karta.jobs WHERE id = %s AND attempts = %s FOR SHARE"
COMPLETE_SQL = """
UPDATE karta.jobs
SET status = 'succeeded', progress = 1, result = %s::jsonb, layer_id = %s,
    finished_at = clock_timestamp(), updated_at = now()
WHERE id = %s AND status = 'running' AND attempts = %s
"""
FAIL_SQL = """
UPDATE karta.jobs
SET status = 'failed', error = %s, result = %s::jsonb, finished_at = now(), updated_at = now()
WHERE id = %s AND status = 'running' AND attempts = %s
"""


class Stop(Enum):
    """Why a task is told to stop."""

    END = auto()
    """Its time is up, or somebody cancelled the run in the queue: the job ends here."""
    LATER = auto()
    """The worker shuts down or lost the run: another attempt goes on. This one clears away
    what it made, and leaves the row as it is."""


StopCheck = Callable[[], Stop | None]


class JobNotRunning(Exception):
    """The job row is no longer this attempt's: it was cancelled or finished elsewhere,
    or a later attempt has it."""


class _Cursor(Protocol):
    rowcount: int

    def fetchone(self) -> Any: ...


class _Connection(Protocol):
    def execute(self, query: str, params: Any = ...) -> _Cursor: ...


ConnectionFactory = Callable[[], AbstractContextManager[_Connection]]

_SECRETS = re.compile(
    r"(password|passwd|pwd|secret|token|access_key|aws_[a-z_]+)\s*[=:]\s*\S+", re.IGNORECASE
)
_URL_CREDENTIALS = re.compile(r"(\w+://)[^/\s:@]+:[^/\s@]+@")


def safe_error(message: str, limit: int = MAX_ERROR_LENGTH) -> str:
    """A short message for people: one paragraph, no credentials, at most ``limit`` chars."""
    text = _URL_CREDENTIALS.sub(r"\1***@", str(message))
    text = _SECRETS.sub(r"\1=***", text)
    text = " ".join(text.split())
    if not text:
        text = "The job failed."
    if len(text) > limit:
        text = text[: limit - 1].rstrip() + "…"
    return text


class JobRecord:
    """Reads and writes one ``karta.jobs`` row, as the contract says.

    ``connect`` returns a context manager for an autocommit connection (e.g.
    ``Database.connect``); each update uses a short connection of its own, so
    nothing holds a transaction open while a tool runs. ``quick`` is the same
    with short time limits (``Database.connect(quick=True)``), for the checks and
    progress writes in between.
    """

    def __init__(
        self,
        job_id: uuid.UUID | str,
        connect: ConnectionFactory,
        *,
        quick: ConnectionFactory | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.job_id = str(job_id)
        self._connect = connect
        self._quick = quick or connect
        self._clock = clock
        self._last_progress = 0.0
        self._last_write = float("-inf")
        self._last_check = float("-inf")
        self._reported = 0.0
        """The last progress that was due; not :attr:`_last_progress` when its write failed."""
        self._blind_since: float | None = None
        self._was_blind = False
        self._retry_at = float("-inf")
        self.attempt = 0
        """Which attempt this is, from :meth:`start` on."""
        self.cancelled = False

    def start(self, run_id: str | None = None) -> dict[str, Any] | None:
        """Mark the job ``running`` and count the attempt.

        Returns the row, or ``None`` when the job is not ``queued`` or ``running``
        (cancelled or finished) or belongs to another run: then the task must
        return at once and do nothing. ``run_id`` is the task's own run in the queue.
        """
        with self._connect() as conn:
            row = conn.execute(START_SQL, {"run_id": run_id, "job_id": self.job_id}).fetchone()
        if row is None:
            self.cancelled = True
            return None
        self.attempt = int(row["attempts"])
        now = self._clock()
        self._last_progress, self._last_write, self._last_check = 0.0, now, now
        return dict(row)

    def progress(self, value: float, *, force: bool = False) -> bool:
        """Report progress (0..1), throttled. Returns False once the job was cancelled.

        Between writes the row is still checked every few seconds, so a long
        step without progress still notices a cancel.
        """
        if self.cancelled:
            return False
        value = min(1.0, max(0.0, float(value)))
        now = self._clock()
        moved = abs(value - self._last_progress)
        due = (
            force
            or moved >= PROGRESS_STEP
            or (moved > 0 and now - self._last_write >= PROGRESS_INTERVAL)
        )
        if due:
            self._reported = value
            if self._ask(PROGRESS_SQL, (value, self.job_id, self.attempt)):
                self._last_progress, self._last_write = value, now
        elif now - self._last_check >= CANCEL_CHECK_INTERVAL:
            self.still_running()
        return not self.cancelled

    def heartbeat(self) -> bool:
        """No new progress: checks the row now and then. False once the job was cancelled."""
        return self.progress(self._reported)

    def still_running(self) -> bool:
        """For a check in between, now: False once the job was cancelled or a later attempt
        has it. True also while the database does not answer, for ``AWAY_LIMIT`` at most."""
        self._ask(CHECK_SQL, (self.job_id, self.attempt))
        return not self.cancelled

    def _ask(self, query: str, params: tuple[Any, ...]) -> bool:
        """Run a guarded statement between start and end. True when it found the row.

        Without a row the job is no longer ours, and ``cancelled`` is set. When the
        database does not answer, nothing is known: it is asked again after
        ``CANCEL_CHECK_INTERVAL``, and after ``AWAY_LIMIT`` the error is raised.
        """
        if self._clock() < self._retry_at:
            return False
        try:
            with self._quick() as conn:
                found = conn.execute(query, params).rowcount > 0
        except _AWAY as e:
            self._was_blind = self._was_blind or is_away(e)
            now = self._clock()  # a timeout takes its time: count from its end
            self._retry_at = now + CANCEL_CHECK_INTERVAL
            if self._blind_since is None:
                self._blind_since = now
                log.warning(
                    "job %s: the database did not answer (%s); the work goes on",
                    self.job_id,
                    type(e).__name__,
                )
            elif now - self._blind_since >= AWAY_LIMIT:
                raise
            return False
        self._last_check = self._clock()
        if self._blind_since is not None:
            self._blind_since = None
            log.info("job %s: the database answers again", self.job_id)
        if not found:
            self.cancelled = True
        return found

    def is_running(self) -> bool:
        """True while the row is ``running`` and this is its latest attempt. For the end of
        a job, where the answer must be certain: raises when the database does not answer."""
        with self._connect() as conn:
            return conn.execute(CHECK_SQL, (self.job_id, self.attempt)).fetchone() is not None

    def result(self) -> dict[str, Any] | None:
        """What this attempt completed the job with, or None when it did not."""
        with self._connect() as conn:
            row = conn.execute(RESULT_SQL, (self.job_id, self.attempt)).fetchone()
        return None if row is None else dict(row["result"])

    def met_outage(self, error: BaseException | None) -> bool:
        """Whether PostgreSQL was away during this attempt, which may be why it ended with
        ``error``. Waits until it is back."""
        while error is not None:
            if is_away(error):
                return True
            error = error.__cause__
        if self._was_blind:
            return True
        with self._connect() as conn:
            row = conn.execute(RESTARTED_SQL, (self.job_id,)).fetchone()
        return row is not None and bool(row["restarted"])

    def is_latest(self, conn: _Connection) -> bool:
        """Whether no later attempt has begun, whatever the job's status; none begins until
        the transaction of ``conn`` ends."""
        return conn.execute(LATEST_SQL, (self.job_id, self.attempt)).fetchone() is not None

    def complete(
        self,
        conn: _Connection,
        result: dict[str, Any],
        layer_id: uuid.UUID | str | None = None,
    ) -> None:
        """Mark the job ``succeeded`` on ``conn``, inside the caller's transaction (D-049).

        Raises :class:`JobNotRunning` when the guard matches no row; raised inside
        ``conn.transaction()``, that rolls back every catalog write made with it.
        """
        cur = conn.execute(
            COMPLETE_SQL,
            (json.dumps(result), str(layer_id) if layer_id else None, self.job_id, self.attempt),
        )
        if cur.rowcount == 0:
            self.cancelled = True
            raise JobNotRunning(self.job_id)

    def fail(
        self,
        message: str,
        conn: _Connection | None = None,
        *,
        result: dict[str, Any] | None = None,
    ) -> bool:
        """Mark the job ``failed`` with a short, safe message. False if it was not running.

        On ``conn`` it is part of the caller's transaction. ``result`` says what a person
        can do about it, where the panel offers that (D-281).
        """
        text = safe_error(message)
        with self._connect() if conn is None else nullcontext(conn) as c:
            rowcount = c.execute(
                FAIL_SQL,
                (text, None if result is None else json.dumps(result), self.job_id, self.attempt),
            ).rowcount
        if rowcount == 0:
            self.cancelled = True
            log.info("job %s was not running; failure not recorded: %s", self.job_id, text)
            return False
        return True
