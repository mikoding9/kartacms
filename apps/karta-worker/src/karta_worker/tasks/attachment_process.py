"""attachment_process: look at one uploaded photo or PDF, and make a photo's versions (D-187).

1. Mark the job ``running`` (guarded), then claim the attachment: only one that still
   waits (``pending`` or ``processing``). One that was deleted for good, or is done, ends
   the job well with ``{"skipped": true}``.
2. Read the original into a temp file, at most as many bytes as were announced.
3. Decide by the content what it is; the name and the declared type say nothing. JPEG,
   PNG, WebP and PDF are taken, anything else is refused.
4. A photo goes to :mod:`karta_worker.picture`, **in a process of its own** with a
   timeout and a memory limit. It writes two WebP versions without metadata.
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

import json
import logging
import signal
import sys
import tempfile
from collections.abc import Callable
from datetime import timedelta
from pathlib import Path
from typing import Any

from hatchet_sdk import ConcurrencyStrategy, Context, Hatchet
from hatchet_sdk.runnables.workflow import BaseWorkflow

from karta_job_types import AttachmentProcessJob
from karta_worker import gdal
from karta_worker.db import Database
from karta_worker.jobs import JobNotRunning, JobRecord
from karta_worker.storage import DEFAULT_PART_SIZE, Storage

log = logging.getLogger(__name__)

TASK_NAME = "attachment_process"
TIMEOUT_SECONDS = 300
PICTURE_TIMEOUT_SECONDS = 60.0
# Each may take 0.7 GB for a moment (picture.MEMORY_LIMIT). Over all workers, as exports.
MAX_AT_ONCE = 2
# How long one may wait for its turn: someone may add hundreds of photos at once, and
# Hatchet's own limit is 5 minutes.
WAIT_LIMIT = timedelta(hours=6)

# A PDF may have something before its header; readers look this far.
PDF_HEADER_WITHIN = 1024
CONTENT_TYPES = {
    "JPEG": "image/jpeg",
    "PNG": "image/png",
    "WEBP": "image/webp",
    "PDF": "application/pdf",
}
EXTENSIONS = {"JPEG": "jpg", "PNG": "png", "WEBP": "webp", "PDF": "pdf"}
# The brands of the HEIF family, at byte 8 of the file: HEIC, HEIF and AVIF.
HEIF_BRANDS = frozenset(
    b"heic heix hevc hevx heim heis hevm hevs mif1 mif2 msf1 miaf avif avis".split()
)
# The decoder broke on the file. SIGKILL is not here: the system sends that when the
# machine is out of memory, which is not the file's fault.
CRASHES = frozenset({signal.SIGSEGV, signal.SIGABRT, signal.SIGBUS, signal.SIGFPE, signal.SIGILL})

HEIC_REFUSED = "HEIC, HEIF and AVIF pictures can't be used. Save it as JPEG and add it again."
TYPE_REFUSED = "Only JPEG, PNG and WebP pictures and PDF files can be added."
EMPTY_REFUSED = "The file is empty."
CHANGED_REFUSED = "The file is not the one that was announced. Add it again."
GONE_REFUSED = "The file did not arrive. Add it again."
UNREADABLE_REFUSED = "The picture can't be read. It may be damaged."
SLOW_REFUSED = "The picture took too long to read. Save it again as JPEG and add that."
OUR_FAULT = "The file could not be looked at. Add it again."

CLAIM_SQL = """
UPDATE karta.attachments SET status = 'processing', error = NULL, updated_at = now()
WHERE id = %s AND status IN ('pending', 'processing') AND layer_id IS NOT NULL
RETURNING layer_id, original_key, size
"""
READY_SQL = """
UPDATE karta.attachments SET status = 'ready', kind = %(kind)s, content_type = %(content_type)s,
  original_key = %(original_key)s, large_key = %(large_key)s, small_key = %(small_key)s,
  versions_size = %(versions_size)s, width = %(width)s, height = %(height)s,
  error = NULL, updated_at = now()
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


class Refused(Exception):
    """The file can't be used; the message is for people."""


class _Gone(Exception):
    """The attachment no longer waits for this: deleted for good, or done."""


def file_type(head: bytes) -> str:
    """``JPEG``, ``PNG``, ``WEBP`` or ``PDF``, from the first bytes; else :class:`Refused`."""
    if head.startswith(b"\xff\xd8\xff"):
        return "JPEG"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "PNG"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "WEBP"
    if head[4:8] == b"ftyp" and head[8:12] in HEIF_BRANDS:
        raise Refused(HEIC_REFUSED)
    if b"%PDF-" in head[:PDF_HEADER_WITHIN]:
        return "PDF"
    raise Refused(TYPE_REFUSED)


def picture_args(form: str, original: Path, large: Path, small: Path) -> list[str]:
    # -I: nothing in the directory it starts in, or in PYTHON* variables, is imported.
    return [
        *(sys.executable, "-I", "-m", "karta_worker.picture"),
        *(form, str(original), str(large), str(small)),
    ]


class AttachmentProcess:
    def __init__(
        self,
        payload: AttachmentProcessJob,
        *,
        db: Database,
        storage: Storage,
        run_id: str | None,
        stop: Callable[[], bool],
        picture_timeout: float,
    ) -> None:
        self.id = str(payload.attachment_id)
        self.job_id = str(payload.job_id)
        self.db = db
        self.storage = storage
        self.run_id = run_id
        self.stop = stop
        self.picture_timeout = picture_timeout
        self.job = JobRecord(payload.job_id, lambda: db.connect())
        self.attempt = 0
        self.uploaded: list[str] = []

    def should_stop(self) -> bool:
        return self.stop() or not self.job.heartbeat()

    def run(self) -> dict[str, Any]:
        job = self.job.start(self.run_id)
        if job is None:
            log.info("job %s is not queued or running; nothing to do", self.job_id)
            return {"status": "skipped"}
        self.attempt = int(job["attempts"])
        try:
            return self._run()
        except _Gone:
            return self._skipped()
        except JobNotRunning, gdal.ToolCancelled:
            return self._stopped()
        except Exception as e:
            log.exception("attachment_process %s failed", self.job_id)
            self._delete_uploaded()
            self.job.fail("Looking at the file failed; see the worker log.")
            self._free()
            raise AttachmentError("internal error") from e

    def _run(self) -> dict[str, Any]:
        with self.db.connect() as conn:
            row = conn.execute(CLAIM_SQL, (self.id,)).fetchone()
        if row is None:
            raise _Gone
        try:
            with tempfile.TemporaryDirectory(prefix="karta-attachment-") as tmp:
                ready = self._look(Path(tmp), row)
        except Refused as e:
            return self._refuse(str(e), str(row["original_key"]))
        with self.db.transaction() as conn:
            done = conn.execute(READY_SQL, {"id": self.id, **ready}).fetchone()
            if done is None:
                raise _Gone
            result = {name: ready[name] for name in ("kind", "content_type", "width", "height")}
            self.job.complete(conn, result, done["layer_id"])
        self.uploaded.clear()  # they belong to the attachment now
        self._delete(str(row["original_key"]))
        log.info("job %s: attachment %s is ready: %s", self.job_id, self.id, result)
        return result

    def _look(self, tmp: Path, row: dict[str, Any]) -> dict[str, Any]:
        """What the file is, and its versions in the storage: the row's new values."""
        original = tmp / "original"
        self._download(str(row["original_key"]), int(row["size"]), original)
        with original.open("rb") as f:
            form = file_type(f.read(PDF_HEADER_WITHIN))
        ready: dict[str, Any] = {
            "kind": "pdf",
            "content_type": CONTENT_TYPES[form],
            "large_key": None,
            "small_key": None,
            "versions_size": 0,
            "width": None,
            "height": None,
        }
        self.job.progress(0.2)
        if form != "PDF":
            files = {name: tmp / f"{name}.webp" for name in ("large", "small")}
            size = self._picture(form, original, files["large"], files["small"])
            ready.update(kind="image", **size)
            self.job.progress(0.8)
            for name, path in files.items():
                ready[f"{name}_key"] = self._store(row, name, path, "WEBP")
                ready["versions_size"] += path.stat().st_size
        # What was looked at, not what lies at the upload's address by now.
        ready["original_key"] = self._store(row, "original", original, form)
        return ready

    def _store(self, row: dict[str, Any], name: str, path: Path, form: str) -> str:
        """Under a key of this attempt's own; deleted again unless the attempt succeeds."""
        key = (
            f"attachments/{row['layer_id']}/{self.id}/"
            f"{name}-{self.job_id}-{self.attempt}.{EXTENSIONS[form]}"
        )
        self.uploaded.append(key)
        self.storage.put_file(key, path, CONTENT_TYPES[form])
        return key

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
                    if self.should_stop():
                        raise gdal.ToolCancelled("download")
                    end = min(start + DEFAULT_PART_SIZE, size)
                    out.write(self.storage.get_range(key, start, end))
            if path.stat().st_size != size:  # replaced while it was read
                raise Refused(CHANGED_REFUSED)
        except FileNotFoundError as e:
            raise Refused(GONE_REFUSED) from e

    def _picture(self, form: str, original: Path, large: Path, small: Path) -> dict[str, int]:
        try:
            done = gdal.run_tool(
                picture_args(form, original, large, small),
                env=gdal.tool_environment(),
                timeout=self.picture_timeout,
                should_stop=self.should_stop,
                poll=0.1,
            )
        except gdal.ToolTimeout as e:
            raise Refused(SLOW_REFUSED) from e
        except gdal.ToolFailed as e:
            if -e.result.returncode in CRASHES:
                raise Refused(UNREADABLE_REFUSED) from e
            raise
        said = json.loads(done.stdout)
        if "refused" in said:
            log.info("job %s: %s", self.job_id, done.stderr.strip()[-500:] or said["refused"])
            raise Refused(str(said["refused"]))
        return {"width": int(said["width"]), "height": int(said["height"])}

    # --- Endings ---

    def _refuse(self, message: str, original_key: str) -> dict[str, Any]:
        result = {"refused": message}
        with self.db.transaction() as conn:
            row = conn.execute(REFUSE_SQL, (message, self.id)).fetchone()
            if row is None:
                raise _Gone
            self.job.complete(conn, result, row["layer_id"])
        # Only now: until the row says so, the file is still somebody's.
        self._delete(original_key)
        log.info("job %s: refused attachment %s: %s", self.job_id, self.id, message)
        return result

    def _skipped(self) -> dict[str, Any]:
        self._delete_uploaded()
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

    def _stopped(self) -> dict[str, Any]:
        self._delete_uploaded()
        if self.job.cancelled or not self.job.is_running():
            log.info("job %s was cancelled", self.job_id)
            self._free()
            return {"status": "cancelled"}
        self.job.fail("The task runner stopped the job (timed out or cancelled).")
        self._free()
        return {"status": "stopped"}

    def _free(self) -> None:
        """Nobody looks at the file any more, so its person must not wait for it."""
        try:
            with self.db.connect() as conn:
                conn.execute(FREE_SQL, {"id": self.id, "error": OUR_FAULT})
        except Exception:
            log.exception("job %s: could not free attachment %s", self.job_id, self.id)

    def _delete_uploaded(self) -> None:
        for key in self.uploaded:
            self._delete(key)
        self.uploaded.clear()

    def _delete(self, key: str) -> None:
        try:
            self.storage.delete(key)
        except Exception:
            log.exception("job %s: could not delete %s; cleanup removes it", self.job_id, key)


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
    "Refused",
    "file_type",
    "picture_args",
    "register",
    "run",
]
