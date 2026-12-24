"""attachment_import: add the matched files of a zip to their features (D-190).

karta-app has matched the files and written each one's feature; what the person saw is
what is done. For each file that is ``matched``, by feature and then by path:

1. Unpack it into a temp file, at most as many bytes as were listed. Its SHA-256 must be
   the listed one: the address the zip was uploaded to may still work.
2. Look at it and store its files as for a single photo (:mod:`karta_worker.attachment_files`).
3. One short transaction, under the layer's lock: the layer's data is still the import's,
   the feature is there, it doesn't have this content already, and there is room. Then the
   attachment is added, and **in the same transaction** the file is ``added``. So a run that
   ends anywhere, however it ends, is taken up by the next with the first file that is
   still ``matched``, and nothing is added twice.

A file that can't be added is ``refused`` with the reason, and the others go on. When the
storage or the database is away, the run ends and Hatchet's next one goes on; the last one
fails the job, and the import with it. New data for the layer ends the import: its photos
were for the old features. So do many pictures that take very long to read.

The files of a run that was killed between storing them and the transaction are named by no
row, and go with the cleanup.

At the end, in one transaction, the import is ``done`` and the job has the counts; then the
zip is deleted. When a person stops the import, karta-app says so on its row and cancels
the job, and no transaction after that adds anything.

An import can take hours. The run ends itself shortly before Hatchet would end it, between
two files, and Hatchet starts it again.
"""

from __future__ import annotations

import logging
import tempfile
import time
import uuid
from collections.abc import Callable
from datetime import timedelta
from pathlib import Path
from typing import Any

import psycopg
from hatchet_sdk import ConcurrencyStrategy, Context, Hatchet, NonRetryableError
from hatchet_sdk.runnables.workflow import BaseWorkflow
from psycopg import sql

from karta_job_types import AttachmentImportJob
from karta_worker import attachment_files, gdal
from karta_worker.attachment_files import PICTURE_TIMEOUT_SECONDS, Limits, Refused
from karta_worker.attachment_imports import (
    REPLACED,
    ImportFailed,
    ImportRefused,
    ImportRun,
    Interrupted,
    Over,
)
from karta_worker.attachments import LIVE_SQL
from karta_worker.db import Database
from karta_worker.jobs import JobNotRunning
from karta_worker.storage import Storage, StorageError
from karta_worker.untrusted_zip import (
    GONE_ZIP,
    Entry,
    EntryRefused,
    TooLarge,
    UntrustedZip,
    ZipRefused,
)

log = logging.getLogger(__name__)

TASK_NAME = "attachment_import"
EXECUTION_TIMEOUT = timedelta(hours=8)
# The run ends itself this long before that. One file takes a few minutes at the very most.
SPARE = timedelta(minutes=15)
# After running out of time, or while the database or the storage is away: about 11 minutes.
RETRIES = 5
# Only one runs at a time, over all workers.
WAIT_LIMIT = timedelta(hours=24)

READ_AHEAD = 1024**2
# So many faults of ours in a row are not about the files: the disk is full, say.
MAX_FAULTS = 20

# Pictures made to be slow would hold the only place for a day. Honest ones take a second.
SLOW_SECONDS = 20.0
MAX_SLOW = 30

TOO_SLOW = (
    f"{MAX_SLOW} pictures took very long to read, so the import was ended. "
    "Save them again as smaller JPEGs. What was added is skipped when you send the zip again."
)
CHANGED = "The file is not the one that was in the zip before. Send the zip again."
FEATURE_GONE = "The feature was deleted."
FEATURE_FULL = "The feature has as many photos and files as it can have."
HAS_IT = "The feature has this file already."
FAULT = "The file could not be added: something went wrong on our side. Send the zip again."

FILES_SQL = """
SELECT n, path, size, content_hash, feature_id FROM karta.attachment_import_files
WHERE import_id = %s AND status = 'matched' ORDER BY feature_id, path, n
"""
COUNTS_SQL = """
SELECT count(*) FILTER (WHERE status = 'added')::integer AS added,
  count(*) FILTER (WHERE status = 'skipped')::integer AS skipped,
  count(*) FILTER (WHERE status = 'refused')::integer AS refused
FROM karta.attachment_import_files WHERE import_id = %s
"""
MARK_SQL = """
UPDATE karta.attachment_import_files
SET status = %s::karta.attachment_import_file_status, problem = %s,
  reason = %s::karta.attachment_import_file_reason
WHERE import_id = %s AND n = %s AND status = 'matched'
"""
# As `keyParam` in the server's data/query.ts: the key's own type, so that its index serves.
ID_TYPE_SQL = """
SELECT CASE WHEN t.typname IN ('int2', 'int4', 'int8') THEN 'bigint'
  WHEN t.typname = 'uuid' THEN 'uuid' ELSE 'text' END AS type
FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_type t ON t.oid = a.atttypid
WHERE n.nspname = %s AND c.relname = %s AND a.attname = %s AND NOT a.attisdropped
"""
FEATURE_SQL = "SELECT 1 FROM {} WHERE {} = %s::{}"
HAS_SQL = f"""
SELECT count(*)::integer AS live, coalesce(max(a.position) + 1, 0) AS next,
  coalesce(bool_or(a.content_hash = %(hash)s), false) AS has_it,
  coalesce(bool_or(a.content_hash = %(hash)s AND a.import_id = %(import)s), false) AS from_here
FROM karta.attachments a JOIN karta.layers l ON l.id = a.layer_id
WHERE a.layer_id = %(layer)s AND a.feature_id = %(feature)s AND {LIVE_SQL}
"""  # noqa: S608 (fixed text, no input)
ADD_SQL = """
INSERT INTO karta.attachments (id, layer_id, source_table, id_column, feature_id, status, kind,
  filename, content_type, position, original_key, large_key, small_key, size, versions_size,
  width, height, created_by, content_hash, import_id)
VALUES (%(id)s, %(layer_id)s, %(source_table)s, %(id_column)s, %(feature_id)s, 'ready', %(kind)s,
  %(filename)s, %(content_type)s, %(position)s, %(original_key)s, %(large_key)s, %(small_key)s,
  %(size)s, %(versions_size)s, %(width)s, %(height)s, %(created_by)s, %(content_hash)s,
  %(import_id)s)
"""

# Not about one file: the run can't go on, or must not.
_ENDS_THE_RUN = (
    *(Over, JobNotRunning, Interrupted, ImportRefused),
    *(ZipRefused, gdal.ToolCancelled),
)
_GONE = (StorageError, OSError, psycopg.OperationalError, psycopg.InterfaceError)


def shown_name(path: str) -> str:
    """The file's own name, as long as karta-app allows one."""
    name = path.rpartition("/")[2].strip()
    stem, dot, extension = name.rpartition(".")
    if len(name) <= 255 or not dot or len(extension) > 10:
        return name[:255]
    return stem[: 254 - len(extension)] + dot + extension


class AttachmentImport(ImportRun):
    status = "importing"
    fault = "The import ended early: something went wrong on our side. Send the zip again."
    ran_out = "The import took too long. Send the zip again: what was added is skipped."

    def __init__(
        self, *args: Any, per_feature: int, time_left: timedelta, picture_timeout: float, **kw: Any
    ) -> None:
        super().__init__(*args, **kw)
        self.per_feature = per_feature
        self.deadline = time.monotonic() + time_left.total_seconds()
        self.picture_timeout = picture_timeout
        self.slow = 0

    def counts(self, conn: psycopg.Connection[Any]) -> dict[str, Any]:
        return dict(conn.execute(COUNTS_SQL, (self.id,)).fetchone())

    def work(self) -> dict[str, Any]:
        self.transaction(self._same_data)
        with self.db.connect() as conn:
            files = conn.execute(FILES_SQL, (self.id,)).fetchall()
            done = sum(self.counts(conn).values())  # by an earlier attempt
        if files:
            self._add_all(files, done)

        def end(conn: psycopg.Connection[Any]) -> dict[str, Any]:
            self.hold(conn)
            return self.end(conn, "done", self.counts(conn))

        result = self.transaction(end)
        self.delete_zip()
        log.info("job %s: import %s is done: %s", self.job_id, self.id, result)
        return result

    def _add_all(self, files: list[dict[str, Any]], done: int) -> None:
        if self.zip_key is None:
            raise ZipRefused(GONE_ZIP)
        zipped = UntrustedZip(self.storage, self.zip_key, ahead=READ_AHEAD, beat=self.beat)
        entries = {entry.n: entry for entry in zipped.entries}
        total, faults = done + len(files), 0
        for done_now, file in enumerate(files, start=done):
            if time.monotonic() > self.deadline:
                raise Interrupted("out of time")
            if not self.job.progress(done_now / total):
                raise JobNotRunning(self.job_id)
            self.beat()
            if self.slow >= MAX_SLOW:
                raise ImportRefused(TOO_SLOW)
            try:
                self._add(zipped, entries.get(file["n"]), file)
                faults = 0
            except (*_ENDS_THE_RUN, *_GONE):
                raise
            except Exception as e:
                faults += 1
                if faults >= MAX_FAULTS:
                    raise
                log.exception("job %s: file %s of the zip failed", self.job_id, file["n"])
                self._refuse_file(file, FAULT, e)

    def _add(self, zipped: UntrustedZip, entry: Entry | None, file: dict[str, Any]) -> None:
        """One file, to its end: ``added``, ``skipped`` or ``refused``."""
        attachment_id = str(uuid.uuid4())
        uploaded: list[str] = []
        added = False
        try:
            with tempfile.TemporaryDirectory(prefix="karta-import-") as tmp:
                original = Path(tmp) / "original"
                self._unpack(zipped, entry, file, original)
                looked = self._look(original, Path(tmp))
                if looked.content_hash != file["content_hash"]:
                    raise Refused(CHANGED)
                columns = attachment_files.store(
                    self.storage,
                    looked,
                    folder=f"attachments/{self.layer_id}/{attachment_id}",
                    run=f"{self.job_id}-{self.attempt}",
                    uploaded=uploaded,
                )
            added = self.transaction(
                lambda conn: self._settle(conn, file, {"id": attachment_id, **columns})
            )
        except Refused as e:
            self._refuse_file(file, str(e))
        except psycopg.OperationalError, psycopg.InterfaceError:
            # The connection may have broken after the commit: then a row names these files.
            # If not, the cleanup finds them.
            uploaded.clear()
            raise
        finally:
            if not added:
                self._delete(uploaded)

    def _look(self, original: Path, tmp: Path) -> attachment_files.Looked:
        began = time.monotonic()
        try:
            return attachment_files.look(
                original, tmp, timeout=self.picture_timeout, should_stop=self.should_stop
            )
        finally:  # also when it was refused, for that or something else
            took = time.monotonic() - began
            self.slow += took >= min(SLOW_SECONDS, self.picture_timeout)

    def _unpack(
        self, zipped: UntrustedZip, entry: Entry | None, file: dict[str, Any], path: Path
    ) -> None:
        if entry is None:
            raise Refused(CHANGED)
        size = int(file["size"])
        try:
            with path.open("wb") as out:
                for piece in zipped.read(entry, size):
                    self.beat()
                    out.write(piece)
        except (EntryRefused, TooLarge) as e:
            raise Refused(CHANGED) from e
        if path.stat().st_size != size:
            raise Refused(CHANGED)

    # --- In a transaction ---

    def _same_data(self, conn: psycopg.Connection[Any]) -> tuple[dict[str, Any], dict[str, Any]]:
        """Holds the layer and the import, whose data must still be the same."""
        layer, held = self.hold(conn)
        if (layer["source_table"], layer["id_column"]) != (held["source_table"], held["id_column"]):
            raise ImportRefused(REPLACED)
        return layer, held

    def _settle(
        self, conn: psycopg.Connection[Any], file: dict[str, Any], columns: dict[str, Any]
    ) -> bool:
        """Adds the attachment if the feature is there and may have it. False when it didn't."""
        layer, held = self._same_data(conn)
        feature = file["feature_id"]
        if not self._feature_exists(conn, layer, feature):
            self._mark(conn, file, "refused", FEATURE_GONE)
            return False
        now = conn.execute(
            HAS_SQL,
            {
                "hash": file["content_hash"],
                "layer": self.layer_id,
                "feature": feature,
                "import": self.id,
            },
        ).fetchone()
        # Before the limit: sending a zip twice is no reason to complain.
        if now["has_it"]:
            reason = "repeated" if now["from_here"] else "existing"
            self._mark(conn, file, "skipped", HAS_IT, reason)
            return False
        if now["live"] >= self.per_feature:
            self._mark(conn, file, "refused", FEATURE_FULL)
            return False
        conn.execute(
            ADD_SQL,
            {
                **columns,
                "layer_id": self.layer_id,
                "source_table": held["source_table"],
                "id_column": held["id_column"],
                "feature_id": feature,
                "filename": shown_name(file["path"]),
                "position": now["next"],
                "size": file["size"],
                "created_by": held["created_by"],
                "import_id": self.id,
            },
        )
        self._mark(conn, file, "added", None)
        return True

    def _feature_exists(
        self, conn: psycopg.Connection[Any], layer: dict[str, Any], feature: str
    ) -> bool:
        table = (layer["source_schema"], layer["source_table"])
        found = conn.execute(ID_TYPE_SQL, (*table, layer["id_column"])).fetchone()
        if found is None:
            raise ImportRefused(REPLACED)
        query = sql.SQL(FEATURE_SQL).format(
            sql.Identifier(*table), sql.Identifier(layer["id_column"]), sql.SQL(found["type"])
        )
        return conn.execute(query, (feature,)).fetchone() is not None

    def _mark(
        self,
        conn: psycopg.Connection[Any],
        file: dict[str, Any],
        status: str,
        problem: str | None,
        reason: str | None = None,
    ) -> None:
        marked = conn.execute(MARK_SQL, (status, problem, reason, self.id, file["n"])).rowcount
        if marked != 1:  # nobody else changes it while this attempt is the latest
            raise RuntimeError(f"file {file['n']} was no longer waiting")

    def _refuse_file(
        self, file: dict[str, Any], problem: str, why: Exception | None = None
    ) -> None:
        def refuse(conn: psycopg.Connection[Any]) -> None:
            self.hold(conn)
            self._mark(conn, file, "refused", problem)

        try:
            self.transaction(refuse)
        except _ENDS_THE_RUN as e:
            raise e from why

    def _delete(self, keys: list[str]) -> None:
        for key in keys:
            try:
                self.storage.delete(key)
            except Exception:
                log.exception("job %s: could not delete %s; cleanup removes it", self.job_id, key)


def run(
    payload: AttachmentImportJob,
    *,
    db: Database | None = None,
    storage: Storage | None = None,
    limits: Limits | None = None,
    run_id: str | None = None,
    stop: Callable[[], bool] = lambda: False,
    last_try: bool = False,
    time_left: timedelta = EXECUTION_TIMEOUT - SPARE,
    picture_timeout: float = PICTURE_TIMEOUT_SECONDS,
) -> dict[str, Any]:
    """One attempt at an import.

    Raises :class:`ImportFailed` after recording a fault of ours, and :class:`Interrupted`,
    with everything left as it is, when another attempt is to go on.
    """
    return AttachmentImport(
        payload.job_id,
        payload.import_id,
        db=db or Database.from_env(),
        storage=storage or Storage.from_env(),
        run_id=run_id,
        stop=stop,
        last_try=last_try,
        per_feature=(limits or Limits.from_env()).per_feature,
        time_left=time_left,
        picture_timeout=picture_timeout,
    ).run()


def register(hatchet: Hatchet) -> list[BaseWorkflow]:
    @hatchet.task(
        name=TASK_NAME,
        input_validator=AttachmentImportJob,
        execution_timeout=EXECUTION_TIMEOUT,
        schedule_timeout=WAIT_LIMIT,
        # Unlike other tasks: the same job goes on where it was (see above).
        retries=RETRIES,
        backoff_factor=4,
        backoff_max=timedelta(minutes=5),
        concurrency=ConcurrencyStrategy(
            expression="'attachment_import'", max_runs=1, strategy="GROUP_ROUND_ROBIN"
        ),
    )
    def attachment_import(payload: AttachmentImportJob, ctx: Context) -> dict[str, Any]:
        try:
            return run(
                payload,
                run_id=ctx.workflow_run_id,
                stop=lambda: ctx.is_cancelled,
                last_try=ctx.retry_count >= RETRIES,
            )
        except ImportFailed as e:
            raise NonRetryableError(str(e)) from e

    return [attachment_import]


__all__ = ["TASK_NAME", "register", "run", "shown_name"]
