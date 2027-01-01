"""attachment_process: look at one uploaded photo or PDF, and make a photo's versions (D-187).

1. Mark the job ``running`` (guarded), then claim the attachment: only one that still
   waits (``pending`` or ``processing``). One that was deleted for good, or is done, ends
   the job well with ``{"skipped": true}``.
2. Read the original into a temp file, at most as many bytes as were announced.
3. Decide by the content what it is; anything but JPEG, PNG, WebP and PDF is refused
   (:mod:`karta_worker.attachment_files`, which an import of a zip uses too, D-190).
4. A photo's two versions are made there, in a process of its own.
5. The versions, and the very bytes that were looked at, get new keys (rule 7):
   ``attachments/<layer>/<attachment>/large-<job>-<attempt>.webp``, ``small-…`` and
   ``original-….<ext>``. The upload's address still works for some minutes, so what lies
   there can be replaced after the check; nobody is ever given that object.
   The attempt is in the name because a job can be started twice, by a retry or by
   Hatchet: the run that loses deletes its own files, never the winner's.
6. One transaction (D-049): the attachment ``ready`` with the new keys, if it still
   waits, and the job. Then the uploaded object is deleted. What is put there later is
   a file that no row names, and goes with the cleanup.

A refused file is a job that did its work: the attachment is ``failed`` with a message,
the original is deleted and the job ``succeeded`` with ``{"refused": …}``. Only a fault of
ours fails the job; the attachment is ``failed`` then too, so that nobody waits for it.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from datetime import timedelta
from pathlib import Path
from typing import Any

import psycopg
from hatchet_sdk import ConcurrencyStrategy, Context, Hatchet
from hatchet_sdk.runnables.workflow import BaseWorkflow

from karta_job_types import AttachmentProcessJob
from karta_worker import attachment_files, messages
from karta_worker.attachment_files import EMPTY_REFUSED, PICTURE_TIMEOUT_SECONDS, Refused
from karta_worker.db import Database
from karta_worker.job_run import JobRun
from karta_worker.jobs import JobNotRunning
from karta_worker.storage import DEFAULT_PART_SIZE, Storage
from karta_worker.waiting import WAIT_LIMIT

log = logging.getLogger(__name__)

TASK_NAME = "attachment_process"
TIMEOUT_SECONDS = 300
# Each may take 0.7 GB for a moment (picture.MEMORY_LIMIT). Over all workers, as exports.
MAX_AT_ONCE = 2

CHANGED_REFUSED = "The file is not the one that was announced. Add it again."
GONE_REFUSED = "The file did not arrive. Add it again."
OUR_FAULT = "The file could not be looked at. Add it again."

CLAIM_SQL = """
UPDATE karta.attachments SET status = 'processing', error = NULL, updated_at = now()
WHERE id = %s AND status IN ('pending', 'processing') AND layer_id IS NOT NULL
RETURNING layer_id, original_key, size
"""
READY_SQL = """
UPDATE karta.attachments SET status = 'ready', kind = %(kind)s, content_type = %(content_type)s,
  original_key = %(original_key)s, large_key = %(large_key)s, small_key = %(small_key)s,
  versions_size = %(versions_size)s, content_hash = %(content_hash)s,
  width = %(width)s, height = %(height)s, error = NULL, updated_at = now()
WHERE id = %(id)s AND status = 'processing'
RETURNING layer_id
"""
REFUSE_SQL = """
UPDATE karta.attachments SET status = 'failed', error = %s, updated_at = now()
WHERE id = %s AND status = 'processing'
RETURNING layer_id
"""
# Not while another job looks at it: this one may have been taken for lost and retried.
FREE_SQL = """
UPDATE karta.attachments a SET status = 'failed', error = %(error)s, updated_at = now()
WHERE a.id = %(id)s AND a.status IN ('pending', 'processing')
  AND NOT EXISTS (
    SELECT 1 FROM karta.jobs j
    WHERE j.type = 'attachment_process' AND j.status IN ('queued', 'running')
      AND lower(j.payload ->> 'attachment_id') = a.id::text
  )
"""


class AttachmentError(Exception):
    """A fault of ours, with a message for people."""


class _Gone(Exception):
    """The attachment no longer waits for this: deleted for good, or done."""


class AttachmentProcess(JobRun):
    name = TASK_NAME
    error = AttachmentError
    fault = messages.internal_error("The photo or PDF could not be checked.", messages.ADD_AGAIN)
    was_stopped = messages.stopped(messages.ADD_AGAIN)

    def __init__(
        self, payload: AttachmentProcessJob, *, picture_timeout: float, **run: Any
    ) -> None:
        super().__init__(payload.job_id, timeout=TIMEOUT_SECONDS, **run)
        self.id = str(payload.attachment_id)
        self.picture_timeout = picture_timeout

    def release(self, conn: psycopg.Connection, message: str) -> None:
        """Nobody looks at the file any more, so its person must not wait for it."""
        conn.execute(FREE_SQL, {"id": self.id, "error": OUR_FAULT})

    def work(self, tmp: Path) -> dict[str, Any]:
        try:
            return self._process(tmp)
        except _Gone:
            return self._skipped()

    def _process(self, tmp: Path) -> dict[str, Any]:
        with self.db.connect() as conn:
            row = conn.execute(CLAIM_SQL, (self.id,)).fetchone()
        if row is None:
            raise _Gone
        try:
            ready = self._look(tmp, row)
        except Refused as e:
            return self._refuse(str(e), str(row["original_key"]))
        with self.db.transaction() as conn:
            done = conn.execute(READY_SQL, {"id": self.id, **ready}).fetchone()
            if done is None:
                raise _Gone
            result = {name: ready[name] for name in ("kind", "content_type", "width", "height")}
            self.job.complete(conn, result, done["layer_id"])
        self.uploaded.clear()  # they belong to the attachment now
        self.delete(str(row["original_key"]))
        log.info("job %s: attachment %s is ready: %s", self.job_id, self.id, result)
        return result

    def _look(self, tmp: Path, row: dict[str, Any]) -> dict[str, Any]:
        """What the file is, and its versions in the storage: the row's new values."""
        original = tmp / "original"
        self._download(str(row["original_key"]), int(row["size"]), original)
        self.job.progress(0.2)
        looked = attachment_files.look(
            original, tmp, timeout=self.picture_timeout, should_stop=self.should_stop
        )
        self.job.progress(0.8)
        return attachment_files.store(
            self.storage,
            looked,
            folder=f"attachments/{row['layer_id']}/{self.id}",
            run=f"{self.job_id}-{self.job.attempt}",
            uploaded=self.uploaded,
        )

    def _download(self, key: str, size: int, path: Path) -> None:
        """The original, in parts; never more than the size karta-app checked."""
        try:
            found = int(self.storage.head(key)["size"])
            if found == 0:
                raise Refused(EMPTY_REFUSED)
            # Its upload address works for a few minutes more, so it can still be replaced.
            if found != size:
                raise Refused(CHANGED_REFUSED)
            with path.open("wb") as out:
                for start in range(0, size, DEFAULT_PART_SIZE):
                    self.check_stop()
                    end = min(start + DEFAULT_PART_SIZE, size)
                    out.write(self.storage.get_range(key, start, end))
            if path.stat().st_size != size:  # replaced while it was read
                raise Refused(CHANGED_REFUSED)
        except FileNotFoundError as e:
            raise Refused(GONE_REFUSED) from e

    # --- Endings ---

    def _refuse(self, message: str, original_key: str) -> dict[str, Any]:
        result = {"refused": message}
        with self.db.transaction() as conn:
            row = conn.execute(REFUSE_SQL, (message, self.id)).fetchone()
            if row is None:
                raise _Gone
            self.job.complete(conn, result, row["layer_id"])
        # Only now: until the row says so, the file is still somebody's.
        self.delete(original_key)
        log.info("job %s: refused attachment %s: %s", self.job_id, self.id, message)
        return result

    def _skipped(self) -> dict[str, Any]:
        self.discard()
        result = {"skipped": True}
        try:
            with self.db.transaction() as conn:
                row = conn.execute(
                    "SELECT id FROM karta.layers WHERE id = "
                    "(SELECT layer_id FROM karta.jobs WHERE id = %s)",
                    (self.job_id,),
                ).fetchone()
                self.job.complete(conn, result, row["id"] if row else None)
        except JobNotRunning:
            return {"status": "cancelled"}
        log.info("job %s: attachment %s no longer waits for it", self.job_id, self.id)
        return result


def run(
    payload: AttachmentProcessJob,
    *,
    db: Database | None = None,
    storage: Storage | None = None,
    run_id: str | None = None,
    stop: Callable[[], bool] = lambda: False,
    picture_timeout: float = PICTURE_TIMEOUT_SECONDS,
) -> dict[str, Any]:
    """Look at one file. Raises :class:`AttachmentError` after recording a fault of ours."""
    return AttachmentProcess(
        payload,
        db=db or Database.from_env(),
        storage=storage or Storage.from_env(),
        run_id=run_id,
        stop=stop,
        picture_timeout=picture_timeout,
    ).run()


def register(hatchet: Hatchet) -> list[BaseWorkflow]:
    @hatchet.task(
        name=TASK_NAME,
        input_validator=AttachmentProcessJob,
        execution_timeout=timedelta(seconds=TIMEOUT_SECONDS),
        schedule_timeout=WAIT_LIMIT,
        retries=0,  # a retry is a new run started from the API (contract)
        concurrency=ConcurrencyStrategy(
            expression="'attachment_process'", max_runs=MAX_AT_ONCE, strategy="GROUP_ROUND_ROBIN"
        ),
    )
    def attachment_process(payload: AttachmentProcessJob, ctx: Context) -> dict[str, Any]:
        return run(payload, run_id=ctx.workflow_run_id, stop=lambda: ctx.is_cancelled)

    return [attachment_process]


__all__ = [
    "TASK_NAME",
    "AttachmentError",
    "register",
    "run",
]
