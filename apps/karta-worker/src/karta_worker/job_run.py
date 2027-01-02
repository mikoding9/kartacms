"""One attempt of a task that makes something: the same life for all of them (D-246).

A subclass says what the task does (:meth:`JobRun.work`), what to delete when it ends
early (:meth:`JobRun.discard`), and what else must know of the end (:meth:`JobRun.release`).

An attempt deletes only what it made itself, under names or keys that no other attempt
uses. It writes to the job, and to the upload or font the job is about, only while it
is the job's latest attempt.

An attempt that is told to stop for a later one (:attr:`Stop.LATER`), or that an outage of
PostgreSQL ended, records nothing: it clears away what it made, and the row stays
``running`` for the next (D-279). Only the last attempt records such an end as a failure.
"""

from __future__ import annotations

import logging
import shutil
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any, ClassVar

import psycopg

from karta_job_types.generated.tasks import TASKS
from karta_worker import gdal, messages
from karta_worker.db import Database
from karta_worker.jobs import JobNotRunning, JobRecord, Stop, StopCheck
from karta_worker.storage import Storage

log = logging.getLogger(__name__)

__all__ = ["JobRun", "Stopped"]


class Stopped(Exception):
    """The job was cancelled in the app, a later attempt has it, or the queue said so."""


class JobRun:
    name: ClassVar[str]
    """The task's, as in tasks.json; also for the log and the temporary directory."""
    error: ClassVar[type[Exception]]
    """What a failure with a message for people is raised as."""
    fault: ClassVar[str]
    """What people read when it failed by a fault of ours."""
    too_slow: ClassVar[str] = messages.stopped()
    was_stopped: ClassVar[str] = messages.stopped()
    was_cancelled: ClassVar[str] = "The job was cancelled."
    """For :meth:`release`; the job itself has no error then."""
    margin_seconds: ClassVar[float] = 60
    """The tools stop this much before the queue's timeout, so that the task can still clean
    up and record the failure itself."""

    def __init__(
        self,
        job_id: uuid.UUID | str,
        *,
        db: Database,
        storage: Storage | None = None,
        run_id: str | None = None,
        stop: StopCheck = lambda: None,
        timeout: float | None = None,
        last_try: bool = False,
        tmp_root: str | None = None,
    ) -> None:
        self.job_id = str(job_id)
        self.db = db
        if storage is not None:  # a task that stores nothing has none
            self.storage = storage
        self.run_id = run_id
        self.stop = stop
        self.last_try = last_try
        self.tmp_root = tmp_root
        self.job = JobRecord(job_id, lambda: db.connect(), quick=lambda: db.connect(quick=True))
        timeout = timeout or TASKS[self.name]["timeoutSeconds"]
        self.deadline = time.monotonic() + max(30.0, timeout - self.margin_seconds)
        self.uploaded: list[str] = []
        """Keys this attempt wrote and nothing points at yet. Added before the upload, so
        that a partial one is deleted too."""

    # --- What a task says ---

    def work(self, tmp: Path) -> dict[str, Any]:
        """Does the task and completes the job; returns the job's result."""
        raise NotImplementedError

    def discard(self) -> None:
        """Deletes what this attempt made and did not hand over (best effort)."""
        keys, self.uploaded = self.uploaded, []
        for key in keys:
            self.delete(key)

    def release(self, conn: psycopg.Connection[Any], message: str) -> None:
        """Tells what waits for the job, such as its upload, that it ended without success.

        Called after the job's own end, and never when a later attempt has begun.
        """

    # --- While it works ---

    def should_stop(self) -> bool:
        return bool(self.stop()) or not self.job.heartbeat()

    def check_stop(self) -> None:
        if self.should_stop():
            raise Stopped

    def remaining(self, cap: float | None = None) -> float:
        left = self.deadline - time.monotonic()
        if left <= 0:
            raise self.error(self.too_slow)
        return min(left, cap) if cap else left

    def delete(self, key: str) -> None:
        try:
            self.storage.delete(key)
        except Exception:
            log.exception("job %s: could not delete %s; cleanup removes it", self.job_id, key)

    # --- The run ---

    def run(self) -> dict[str, Any]:
        if self.job.start(self.run_id) is None:
            log.info("job %s is not queued or running; nothing to do", self.job_id)
            return {"status": "skipped"}
        tmp = Path(tempfile.mkdtemp(prefix=f"karta-{self.name}-", dir=self.tmp_root))
        try:
            return self.work(tmp)
        except Stopped, JobNotRunning, gdal.ToolCancelled:
            return self._stopped()
        except Exception as e:
            if self.job.met_outage(e):
                if (result := self.job.result()) is not None:
                    return result  # the commit got through, only its answer did not
                if not self.last_try:
                    log.warning("job %s: PostgreSQL was away (%s); trying again", self.job_id, e)
                    self.discard()
                    raise
            message, result = self.fault, None
            if isinstance(e, self.error):
                message, result = str(e), getattr(e, "result", None)
            elif isinstance(e, gdal.ToolTimeout):
                message = self.too_slow
            else:
                log.exception("%s %s failed", self.name, self.job_id)
            if not self._failed(message, result):
                # An old attempt often fails because the new one cleared its things away.
                return {"status": "cancelled"}
            if isinstance(e, self.error):
                raise
            raise self.error(message) from e
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def _stopped(self) -> dict[str, Any]:
        if not self.job.cancelled and self.stop() is Stop.LATER:
            self.discard()
            log.info("job %s: left to a later attempt", self.job_id)
            return {"status": "left"}
        if self.job.cancelled or not self.job.is_running():
            self.job.cancelled = True
            self.discard()
            self._release(self.was_cancelled)
            log.info("job %s was cancelled, or a later attempt has it; cleaned up", self.job_id)
            return {"status": "cancelled"}
        # Its timeout in the queue, or a cancel there, while the row is still running:
        # record it, so the job does not stay "running".
        self._failed(self.was_stopped)
        return {"status": "stopped"}

    def _failed(self, message: str, result: dict[str, Any] | None = None) -> bool:
        """Records the failure. False when the job was cancelled or a later attempt has it."""
        self.discard()
        recorded = self.job.fail(message, result=result)
        self._release(message)
        return recorded

    def _release(self, message: str) -> None:
        try:
            with self.db.transaction() as conn:
                if self.job.is_latest(conn):
                    self.release(conn, message)
        except Exception:
            log.exception("job %s: could not release what it worked on", self.job_id)
