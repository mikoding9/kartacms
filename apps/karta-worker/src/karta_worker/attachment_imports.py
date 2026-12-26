"""What the two tasks of an import of photos share (D-190).

``attachment_import_read`` lists the zip, the person looks at karta-app's preview, and
``attachment_import`` adds the files. Both work on one row of ``karta.attachment_imports``,
and both can be started twice for the same job: Hatchet gives a run to another worker when
one goes silent, and the silent one may still be alive.

So every write is made in a transaction that first *holds* (:meth:`ImportRun.hold`) the
layer, the import and the job, in this order everywhere, and finds that:

- the import still waits for this task: nobody stopped it, and it wasn't given up;
- the job is running, and this is its latest attempt.

A run that finds otherwise writes nothing more. The layer's lock is the one that adding a
photo by hand, a replace of the data and a change of its fields take.
"""

from __future__ import annotations

import logging
import uuid
from collections.abc import Callable
from typing import Any, ClassVar

import psycopg

from karta_worker import gdal, messages
from karta_worker.db import Database
from karta_worker.jobs import JobNotRunning, JobRecord
from karta_worker.storage import Storage, StorageError
from karta_worker.untrusted_zip import ZipRefused

log = logging.getLogger(__name__)

REPLACED = "The layer's data was replaced, so these photos no longer have features to go to."

LOAD_SQL = """
SELECT i.status::text AS status, i.layer_id, i.upload_id, u.storage_key
FROM karta.attachment_imports i LEFT JOIN karta.uploads u ON u.id = i.upload_id
WHERE i.id = %s
"""
HOLD_LAYER_SQL = """
SELECT source_schema, source_table, coalesce(feature_id_column, primary_key) AS id_column
FROM karta.layers WHERE id = %s FOR NO KEY UPDATE
"""
HOLD_IMPORT_SQL = """
SELECT source_table, id_column, created_by FROM karta.attachment_imports
WHERE id = %s AND status = %s::karta.attachment_import_status FOR NO KEY UPDATE
"""
# Shared, so that the next attempt can't begin while this one writes.
HOLD_JOB_SQL = """
SELECT 1 FROM karta.jobs WHERE id = %s AND status = 'running' AND attempts = %s FOR SHARE
"""
END_SQL = """
UPDATE karta.attachment_imports SET status = %(status)s::karta.attachment_import_status,
  error = %(error)s, updated_at = now(),
  finished_at = CASE WHEN %(status)s = 'preview' THEN NULL ELSE now() END
WHERE id = %(id)s
"""
FAIL_SQL = """
UPDATE karta.attachment_imports i SET status = 'failed', error = %(error)s,
  finished_at = now(), updated_at = now()
WHERE i.id = %(id)s AND i.status = %(status)s::karta.attachment_import_status
"""
# Not while a job for it is open: another attempt may be at work.
FREE_SQL = f"""{FAIL_SQL}
  AND NOT EXISTS (
    SELECT 1 FROM karta.jobs j
    WHERE j.type IN ('attachment_import_read', 'attachment_import')
      AND j.status IN ('queued', 'running') AND lower(j.payload ->> 'import_id') = i.id::text
  )
"""  # noqa: S608 (fixed text, no input)
# As karta-app's `dropZip`: the zip's address works for a while longer, and karta-app deletes
# what still arrives for an aborted upload. Without the row nobody would know of it.
DROP_ZIP_SQL = """
UPDATE karta.uploads SET status = 'aborted', multipart_upload_id = NULL, updated_at = now()
WHERE id = %s AND for_attachments AND status <> 'aborted'
"""
IS_OVER_SQL = """
SELECT NOT EXISTS (
  SELECT 1 FROM karta.attachment_imports
  WHERE id = %s AND status IN ('uploading', 'reading', 'preview', 'importing')
) AS over
"""
# New data for the layer: what was listed or shown was about the old (vector_ingest).
END_BY_REPLACE_SQL = """
UPDATE karta.attachment_imports SET status = 'failed', error = %s, finished_at = now(),
  updated_at = now()
WHERE layer_id = %s AND status IN ('uploading', 'reading', 'preview')
"""

# Someone else was quicker or holds the lock for long: the same can work a moment later.
_BUSY = (
    psycopg.errors.DeadlockDetected,
    psycopg.errors.SerializationFailure,
    psycopg.errors.LockNotAvailable,
    psycopg.errors.QueryCanceled,
)
_TRIES = 3


class ImportFailed(Exception):
    """The import has failed, and that is recorded."""


class ImportRefused(Exception):
    """The import can't go on, and not by a fault of ours; the message is for people."""


class Interrupted(Exception):
    """This run ends early and nothing is lost: the job's next attempt goes on."""


class Over(Exception):
    """The import no longer waits for this task: stopped, given up or deleted."""


class Busy(Exception):
    """The database had other work for longer than we wait."""


# Gone for now: what the run did is kept, and another attempt may find them back.
_AWAY = (StorageError, OSError, psycopg.OperationalError, psycopg.InterfaceError, Busy)


def end_by_replace(conn: psycopg.Connection[Any], layer_id: str) -> None:
    """The layer gets new data: its import that isn't adding yet ends. Lock the layer first.

    One that is adding finds out itself at its next file.
    """
    conn.execute(END_BY_REPLACE_SQL, (REPLACED, layer_id))


class ImportRun:
    """One attempt of a task on an import. Subclasses say what it does in ``work``."""

    status: ClassVar[str]
    """The import's status while the task may work on it."""
    fault: ClassVar[str]
    """What people read on an import that failed by a fault of ours."""
    ran_out: ClassVar[str]
    """And on one whose run was ended by the task runner, for good."""

    def __init__(
        self,
        job_id: uuid.UUID | str,
        import_id: uuid.UUID | str,
        *,
        db: Database,
        storage: Storage,
        run_id: str | None,
        stop: Callable[[], bool],
        last_try: bool,
    ) -> None:
        self.id = str(import_id)
        self.job_id = str(job_id)
        self.db = db
        self.storage = storage
        self.run_id = run_id
        self.stop = stop
        self.last_try = last_try
        self.job = JobRecord(job_id, lambda: db.connect())
        self.attempt = 0
        self.layer_id: str | None = None
        self.upload_id: str | None = None
        self.zip_key: str | None = None

    def work(self) -> dict[str, Any]:
        """Does the task and completes the job; returns the job's result."""
        raise NotImplementedError

    def counts(self, conn: psycopg.Connection[Any]) -> dict[str, Any]:
        """What the job's result says beside the reason when the import is refused."""
        return {}

    def run(self) -> dict[str, Any]:
        job = self.job.start(self.run_id)
        if job is None:
            log.info("job %s is not queued or running; nothing to do", self.job_id)
            return {"status": "skipped"}
        self.attempt = int(job["attempts"])
        try:
            self._load()
            return self.work()
        except Over:
            return self._over()
        except (ZipRefused, ImportRefused) as e:
            return self._refuse(str(e))
        except (JobNotRunning, gdal.ToolCancelled, Interrupted) as e:
            return self._stopped(e)
        except Exception as e:
            return self._failed(e)

    def _load(self) -> None:
        with self.db.connect() as conn:
            row = conn.execute(LOAD_SQL, (self.id,)).fetchone()
        if row is None:
            raise Over
        self.layer_id = str(row["layer_id"])
        if row["upload_id"] is not None:
            self.upload_id, self.zip_key = str(row["upload_id"]), str(row["storage_key"])
        if row["status"] != self.status:
            raise Over

    # --- While it works ---

    def should_stop(self) -> bool:
        return self.stop() or not self.job.heartbeat()

    def beat(self) -> None:
        if self.should_stop():
            raise gdal.ToolCancelled(self.job_id)

    def hold(self, conn: psycopg.Connection[Any]) -> tuple[dict[str, Any], dict[str, Any]]:
        """Locks the layer, the import and the job; returns the first two."""
        layer = conn.execute(HOLD_LAYER_SQL, (self.layer_id,)).fetchone()
        held = conn.execute(HOLD_IMPORT_SQL, (self.id, self.status)).fetchone()
        if layer is None or held is None:
            raise Over
        if conn.execute(HOLD_JOB_SQL, (self.job_id, self.attempt)).fetchone() is None:
            raise JobNotRunning(self.job_id)
        return layer, held

    def transaction[T](self, work: Callable[[psycopg.Connection[Any]], T]) -> T:
        """``work`` in one transaction, tried again when another one was in its way."""
        for left in reversed(range(_TRIES)):
            try:
                with self.db.transaction() as conn:
                    return work(conn)
            except _BUSY as e:
                if left == 0:
                    raise Busy from e
                log.info("job %s: tried again after %s", self.job_id, type(e).__name__)
        raise AssertionError("unreachable")

    def end(
        self,
        conn: psycopg.Connection[Any],
        status: str,
        result: dict[str, Any],
        error: str | None = None,
    ) -> dict[str, Any]:
        """The import's new status and the job's end; hold them first."""
        conn.execute(END_SQL, {"id": self.id, "status": status, "error": error})
        self.job.complete(conn, result, self.layer_id)
        return result

    # --- Endings ---

    def _refuse(self, message: str) -> dict[str, Any]:
        """The import can't go on, and it isn't our fault: the job did its work."""

        def end(conn: psycopg.Connection[Any]) -> dict[str, Any]:
            self.hold(conn)
            return self.end(conn, "failed", {"refused": message, **self.counts(conn)}, message)

        try:
            result = self.transaction(end)
        except Over:
            return self._over()
        except JobNotRunning as e:
            return self._stopped(e)
        except Exception as e:
            return self._failed(e)
        self.delete_zip()
        log.info("job %s: import %s was refused: %s", self.job_id, self.id, message)
        return result

    def _over(self) -> dict[str, Any]:
        result = {"skipped": True}
        try:
            with self.db.transaction() as conn:
                if conn.execute(HOLD_JOB_SQL, (self.job_id, self.attempt)).fetchone() is None:
                    raise JobNotRunning(self.job_id)
                layer = conn.execute(
                    "SELECT id FROM karta.layers WHERE id = %s", (self.layer_id,)
                ).fetchone()
                self.job.complete(conn, result, layer["id"] if layer else None)
        except JobNotRunning:
            result = {"status": "cancelled"}
        self._delete_zip_if_over()
        log.info("job %s: import %s no longer waits for it", self.job_id, self.id)
        return result

    def _is_mine(self) -> bool:
        """The job still runs, and no later attempt has begun."""
        with self.db.connect() as conn:
            return (
                conn.execute(
                    "SELECT 1 FROM karta.jobs WHERE id = %s AND status = 'running' "
                    "AND attempts = %s",
                    (self.job_id, self.attempt),
                ).fetchone()
                is not None
            )

    def _stopped(self, why: Exception) -> dict[str, Any]:
        if self._is_mine():
            # Out of time, or the worker shuts down: a person's stop ends the job first.
            if not self.last_try:
                raise Interrupted(self.job_id) from why
            self._fail(messages.stopped(messages.SEND_ZIP_AGAIN), self.ran_out)
            return {"status": "stopped"}
        log.info("job %s was cancelled, or another run has it", self.job_id)
        self._free(self.ran_out)
        return {"status": "cancelled"}

    def _failed(self, e: Exception) -> dict[str, Any]:
        log.error("import %s failed in job %s", self.id, self.job_id, exc_info=e)
        try:
            if not self._is_mine():
                self._free(self.fault)
                return {"status": "cancelled"}
            if isinstance(e, _AWAY) and not self.last_try:
                raise Interrupted(self.job_id) from e
            self._fail(
                messages.internal_error(
                    "The photos could not be imported.", messages.SEND_ZIP_AGAIN
                ),
                self.fault,
            )
        except (psycopg.OperationalError, psycopg.InterfaceError) as gone:
            # Nothing can be recorded without the database. The next attempt may find it; after
            # the last one, the cleanup ends the import.
            raise Interrupted(self.job_id) from gone
        raise ImportFailed("internal error") from e

    def _fail(self, message: str, error: str) -> None:
        """The job and the import fail together: one alone would block the layer for ever."""

        def fail(conn: psycopg.Connection[Any]) -> None:
            conn.execute(FAIL_SQL, {"id": self.id, "status": self.status, "error": error})
            held = conn.execute(HOLD_JOB_SQL, (self.job_id, self.attempt)).fetchone()
            if held is None or not self.job.fail(message, conn):
                raise JobNotRunning(self.job_id)

        try:
            self.transaction(fail)
        except JobNotRunning:  # cancelled this very moment, or another attempt has begun
            self._free(error)
            return
        self._delete_zip_if_over()

    def _free(self, error: str) -> None:
        """Nobody works on the import any more, so the layer must not wait for it."""
        try:
            with self.db.connect() as conn:
                conn.execute(FREE_SQL, {"id": self.id, "status": self.status, "error": error})
        except Exception:
            log.exception("job %s: could not free import %s", self.job_id, self.id)
        self._delete_zip_if_over()

    def _delete_zip_if_over(self) -> None:
        try:
            with self.db.connect() as conn:
                over = conn.execute(IS_OVER_SQL, (self.id,)).fetchone()["over"]
        except Exception:
            log.exception("job %s: could not look at import %s", self.job_id, self.id)
            return
        if over:
            self.delete_zip()

    def delete_zip(self) -> None:
        """The object first: until the row says ``aborted``, the cleanup tries again."""
        if self.zip_key is None:
            return
        try:
            self.storage.delete(self.zip_key)
            with self.db.connect() as conn:
                conn.execute(DROP_ZIP_SQL, (self.upload_id,))
        except Exception:
            log.exception("job %s: could not delete the zip; cleanup removes it", self.job_id)


__all__ = [
    "DROP_ZIP_SQL",
    "REPLACED",
    "Busy",
    "ImportFailed",
    "ImportRefused",
    "ImportRun",
    "Interrupted",
    "Over",
    "end_by_replace",
]
