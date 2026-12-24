"""attachment_import_read: list what is in a zip of photos, for the preview (D-190).

1. Mark the job ``running`` (guarded). An import that no longer waits (``reading``) ends
   the job well with ``{"skipped": true}``.
2. Read the zip's directory in place (:mod:`karta_worker.untrusted_zip`). A zip that can't
   be used as a whole ends the import as ``failed`` with a message, the job ``succeeded``
   with ``{"refused": …}``, and the zip is deleted.
3. Read every file once: its size, its type by the content, its SHA-256, and the names a
   field may give it (:mod:`karta_worker.import_names`). Nothing is kept of it, and no
   picture is decoded: that happens when it is added. A file that can't be used is listed
   as ``unusable`` with the reason. The rows are written in batches; an attempt deletes
   those of an earlier one first.
4. One transaction: the import is ``preview``, and the job is done with the counts.

A fault of ours fails the job, and the import with it, so that the layer is free.
"""

from __future__ import annotations

import hashlib
from collections.abc import Callable
from datetime import timedelta
from typing import Any

import psycopg
from hatchet_sdk import ConcurrencyStrategy, Context, Hatchet, NonRetryableError
from hatchet_sdk.runnables.workflow import BaseWorkflow

from karta_job_types import AttachmentImportReadJob
from karta_worker.attachment_files import (
    EMPTY_REFUSED,
    PDF_HEADER_WITHIN,
    Limits,
    Refused,
    file_type,
)
from karta_worker.attachment_imports import ImportFailed, ImportRun
from karta_worker.db import Database
from karta_worker.import_names import Names, common_folders, names
from karta_worker.storage import Storage
from karta_worker.untrusted_zip import (
    GONE_ZIP,
    Entry,
    EntryRefused,
    TooLarge,
    UntrustedZip,
    ZipRefused,
)

TASK_NAME = "attachment_import_read"
# 16 GB at 10 MB a second, from a slow store.
EXECUTION_TIMEOUT = timedelta(hours=1)
WAIT_LIMIT = timedelta(hours=6)
MAX_AT_ONCE = 2

MAX_UNPACKED = 16 * 1024**3
READ_AHEAD = 8 * 1024**2
BATCH = 500
# karta-app reads sizes as JavaScript numbers, and a zip may claim any.
_MOST_SIZE = 2**53 - 1

NO_FILES = "The zip has no files in it."
ALL_ENCRYPTED = "The zip is protected with a password. Make one without and upload that."
TOO_MUCH = "The zip unpacks to more than 16 GB. Split it and upload the parts."

INSERT_SQL = """
INSERT INTO karta.attachment_import_files
  (import_id, n, path, size, content_hash, value_names, folder_names, file_names, status,
   problem)
VALUES (%s, %s, %s, %s, %s, %s::text[], %s::text[], %s::text[],
  %s::karta.attachment_import_file_status, %s)
"""


def too_large(max_bytes: int) -> str:
    megabytes = f"{max_bytes / 1024**2:.1f}".removesuffix(".0")
    return f"The file is larger than {megabytes} MB."


class AttachmentImportRead(ImportRun):
    status = "reading"
    fault = "The zip could not be read: something went wrong on our side. Upload it again."
    ran_out = "The zip took too long to read. Upload it again, or in smaller parts."

    def __init__(self, *args: Any, max_bytes: int, max_unpacked: int, **kw: Any) -> None:
        super().__init__(*args, **kw)
        self.max_bytes = max_bytes
        self.unpacked_left = max_unpacked

    def work(self) -> dict[str, Any]:
        if self.zip_key is None:
            raise ZipRefused(GONE_ZIP)
        zipped = UntrustedZip(self.storage, self.zip_key, ahead=READ_AHEAD, beat=self.beat)
        files = zipped.entries
        if not files:
            raise ZipRefused(NO_FILES)
        if all(entry.encrypted for entry in files):
            raise ZipRefused(ALL_ENCRYPTED)
        self.transaction(self._forget)
        common = common_folders(entry.path for entry in files)
        unusable = 0
        rows: list[tuple[Any, ...]] = []
        # As they lie in the zip, whatever the directory's order: each stretch is read once.
        for done, entry in enumerate(zipped.by_place(), start=1):
            row = self._read(zipped, entry, common)
            unusable += row[-1] is not None
            rows.append(row)
            if len(rows) >= BATCH or done == len(files):
                batch = rows
                self.transaction(lambda conn, batch=batch: self._insert(conn, batch))
                rows = []
            if not self.job.progress(done / len(files)):
                self.beat()

        def end(conn: psycopg.Connection[Any]) -> dict[str, Any]:
            self.hold(conn)
            return self.end(conn, "preview", {"files": len(files), "unusable": unusable})

        return self.transaction(end)

    def _forget(self, conn: psycopg.Connection[Any]) -> None:
        self.hold(conn)
        conn.execute("DELETE FROM karta.attachment_import_files WHERE import_id = %s", (self.id,))

    def _insert(self, conn: psycopg.Connection[Any], rows: list[tuple[Any, ...]]) -> None:
        self.hold(conn)
        with conn.cursor() as cur:
            cur.executemany(INSERT_SQL, rows)

    def _read(self, zipped: UntrustedZip, entry: Entry, common: int) -> tuple[Any, ...]:
        try:
            size, content_hash = self._check(zipped, entry)
        except (Refused, EntryRefused) as e:
            size, content_hash, problem = min(entry.size, _MOST_SIZE), None, str(e)
        else:
            problem = None
        # One that can't be used has no names, so that nothing ever matches it.
        found = names(entry.path, common) if problem is None else Names([], [], [])
        return (
            *(self.id, entry.n, entry.path, size, content_hash),
            *(found.values, found.folders, found.files),
            *("found" if problem is None else "unusable", problem),
        )

    def _check(self, zipped: UntrustedZip, entry: Entry) -> tuple[int, str]:
        """The size and the SHA-256 of a file that can be used, all of it read."""
        digest = hashlib.sha256()
        head, size = b"", 0
        checked = False
        try:
            for piece in zipped.read(entry, self.max_bytes):
                self.beat()
                size += len(piece)
                # Counted here, also for files that are refused in the end.
                self.unpacked_left -= len(piece)
                if self.unpacked_left < 0:
                    raise ZipRefused(TOO_MUCH)
                digest.update(piece)
                if not checked:
                    head += piece[:PDF_HEADER_WITHIN]
                    if len(head) >= PDF_HEADER_WITHIN:
                        file_type(head)  # the rest of a film need not be read
                        checked = True
        except TooLarge as e:
            raise Refused(too_large(self.max_bytes)) from e
        if size == 0:
            raise Refused(EMPTY_REFUSED)
        if not checked:
            file_type(head)
        return size, digest.hexdigest()


def run(
    payload: AttachmentImportReadJob,
    *,
    db: Database | None = None,
    storage: Storage | None = None,
    limits: Limits | None = None,
    run_id: str | None = None,
    stop: Callable[[], bool] = lambda: False,
    max_unpacked: int = MAX_UNPACKED,
) -> dict[str, Any]:
    """List one zip. Raises :class:`ImportFailed` after recording a fault of ours."""
    return AttachmentImportRead(
        payload.job_id,
        payload.import_id,
        db=db or Database.from_env(),
        storage=storage or Storage.from_env(),
        run_id=run_id,
        stop=stop,
        # It reads for minutes: a run that didn't manage in an hour won't in the next.
        last_try=True,
        max_bytes=(limits or Limits.from_env()).max_bytes,
        max_unpacked=max_unpacked,
    ).run()


def register(hatchet: Hatchet) -> list[BaseWorkflow]:
    @hatchet.task(
        name=TASK_NAME,
        input_validator=AttachmentImportReadJob,
        execution_timeout=EXECUTION_TIMEOUT,
        schedule_timeout=WAIT_LIMIT,
        retries=0,  # the person sends the zip again
        concurrency=ConcurrencyStrategy(
            expression="'attachment_import_read'",
            max_runs=MAX_AT_ONCE,
            strategy="GROUP_ROUND_ROBIN",
        ),
    )
    def attachment_import_read(payload: AttachmentImportReadJob, ctx: Context) -> dict[str, Any]:
        try:
            return run(payload, run_id=ctx.workflow_run_id, stop=lambda: ctx.is_cancelled)
        except ImportFailed as e:
            raise NonRetryableError(str(e)) from e

    return [attachment_import_read]


__all__ = ["TASK_NAME", "register", "run", "too_large"]
