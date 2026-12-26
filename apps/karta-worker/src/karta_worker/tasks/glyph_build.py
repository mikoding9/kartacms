"""glyph_build: turn an uploaded font into glyph PBFs with build_pbf_glyphs (D-064).

Flow (M3 contract):

1. Mark the job ``running`` (guarded); a cancelled or finished job returns at once.
2. Download the font into a temp dir as ``source.<ext>`` and run build_pbf_glyphs.
3. Read the font-stack name from its output. build_pbf_glyphs 1.5.1 names the
   output directory after the *file*, so the name is read from the PBFs, which
   carry the font's family and style (e.g. ``Open Sans Semibold``).
4. A name that a bundled font (``deploy/fonts/fonts.json``) or another ready
   font already has fails the job: ``A font named "<name>" already exists.``
5. Upload the 256 ranges to ``fonts/<font id>/builds/<new uuid>/<range>.pbf``.
6. One transaction (D-049): the font's ``name``, ``status='ready'``,
   ``storage_prefix``, ``error=NULL``; the job ``succeeded`` with ``{name, ranges}``;
   the catalog NOTIFY.

Any failure marks the font ``failed`` with the same message as the job (a font
that is already ``ready`` keeps its earlier build). Retries are off; the
timeout is 15 minutes.
"""

from __future__ import annotations

import json
import logging
import tempfile
import time
import uuid
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from pathlib import Path, PurePosixPath
from typing import Any

import psycopg
from hatchet_sdk import Context, Hatchet
from hatchet_sdk.runnables.workflow import BaseWorkflow

from karta_job_types import GlyphBuildJob
from karta_worker import fonts, gdal, messages
from karta_worker.db import Database
from karta_worker.jobs import JobNotRunning, JobRecord, safe_error
from karta_worker.storage import Storage
from karta_worker.waiting import WAIT_LIMIT

log = logging.getLogger(__name__)

TASK_NAME = "glyph_build"
TIMEOUT_SECONDS = 900
CLEANUP_MARGIN_SECONDS = 30
UPLOAD_THREADS = 8
FONT_EXTENSIONS = (".ttf", ".otf")
PBF_CONTENT_TYPE = "application/x-protobuf"

__all__ = [
    "GlyphError",
    "build_pbf_glyphs_args",
    "build_prefix",
    "check_clash",
    "clash_message",
    "register",
    "run",
    "source_filename",
]


class GlyphError(Exception):
    """A failure with a message for people."""


def build_pbf_glyphs_args(font_dir: Path, out_dir: Path) -> list[str]:
    """build_pbf_glyphs 1.5.1: ``build_pbf_glyphs <font dir> <out dir>``."""
    return ["build_pbf_glyphs", str(font_dir), str(out_dir)]


def source_filename(source_key: str, filename: str | None = None) -> str:
    """``source.ttf`` or ``source.otf``, from the stored key (or the uploaded name)."""
    for candidate in (source_key, filename or ""):
        suffix = PurePosixPath(candidate).suffix.lower()
        if suffix in FONT_EXTENSIONS:
            return f"source{suffix}"
    raise GlyphError("Only TrueType (.ttf) and OpenType (.otf) fonts can be used.")


def build_prefix(font_id: str, build_id: str | None = None) -> str:
    return f"fonts/{font_id}/builds/{build_id or uuid.uuid4()}"


def clash_message(name: str) -> str:
    return f'A font named "{name}" already exists.'


def check_clash(name: str, bundled: frozenset[str], *, taken_by_ready_font: bool) -> None:
    """Refuse a name a bundled font or another ready font has (exact match)."""
    if name in bundled or taken_by_ready_font:
        raise GlyphError(clash_message(name))


UNUSABLE = "This font can't be used on maps. Try another version of it (.ttf or .otf)."


def tool_message(stderr: str) -> str:
    if "Unable to load font" in stderr or "UnknownFileFormat" in stderr:
        return (
            "The font file could not be read. It may be damaged, or not a font. "
            "Upload another copy of it."
        )
    return UNUSABLE


class GlyphBuild:
    def __init__(
        self,
        payload: GlyphBuildJob,
        *,
        db: Database,
        storage: Storage,
        bundled: frozenset[str] | None,
        run_id: str | None,
        stop: Callable[[], bool] | None,
        timeout: float,
    ) -> None:
        self.font_id = str(payload.font_id)
        self.job_id = str(payload.job_id)
        self.db = db
        self.storage = storage
        self.bundled = bundled
        self.run_id = run_id
        self.stop = stop or (lambda: False)
        self.job = JobRecord(payload.job_id, lambda: db.connect())
        self.deadline = time.monotonic() + timeout
        self.uploaded: list[str] = []

    def should_stop(self) -> bool:
        return self.stop() or not self.job.heartbeat()

    def run(self) -> dict[str, Any]:
        if self.job.start(self.run_id) is None:
            log.info("job %s is not queued or running; nothing to do", self.job_id)
            return {"status": "skipped"}
        try:
            with tempfile.TemporaryDirectory(prefix="karta-glyphs-") as tmp:
                return self._run(Path(tmp))
        except JobNotRunning, gdal.ToolCancelled:
            return self._stopped()
        except (GlyphError, fonts.FontError) as e:
            self._failed(str(e))
            raise GlyphError(str(e)) from e
        except gdal.ToolTimeout as e:
            self._failed(
                "Preparing the font took too long. Retry the job, or upload a font with fewer "
                "characters."
            )
            raise GlyphError("timeout") from e
        except Exception as e:
            log.exception("glyph_build %s failed", self.job_id)
            self._failed(messages.internal_error("The font could not be prepared."))
            raise GlyphError("internal error") from e

    def _run(self, tmp: Path) -> dict[str, Any]:
        font_dir, out_dir = tmp / "font", tmp / "out"
        font_dir.mkdir()
        out_dir.mkdir()
        with self.db.connect() as conn:
            font = conn.execute(
                "SELECT source_key, filename FROM karta.fonts WHERE id = %s", (self.font_id,)
            ).fetchone()
        if font is None:
            raise GlyphError("The font no longer exists.")
        source = font_dir / source_filename(font["source_key"], font["filename"])
        source.write_bytes(self.storage.get(font["source_key"]))
        self.job.progress(0.05)

        self._build(build_pbf_glyphs_args(font_dir, out_dir))
        outputs = [p for p in out_dir.iterdir() if p.is_dir()]
        if len(outputs) != 1:
            raise GlyphError(UNUSABLE)
        name, files = fonts.read_glyph_dir(outputs[0])
        fonts.check_font_name(name)
        bundled = fonts.bundled_font_names() if self.bundled is None else self.bundled
        check_clash(name, bundled, taken_by_ready_font=False)  # before asking the database
        with self.db.connect() as conn:
            taken = conn.execute(
                "SELECT 1 FROM karta.fonts WHERE name = %s AND status = 'ready' AND id <> %s",
                (name, self.font_id),
            ).fetchone()
        check_clash(name, bundled, taken_by_ready_font=taken is not None)
        self.job.progress(0.5)

        prefix = build_prefix(self.font_id)
        self._upload(prefix, files)
        if self.should_stop():
            raise gdal.ToolCancelled("upload")

        result = {"name": name, "ranges": len(files)}
        try:
            with self.db.transaction() as conn:
                updated = conn.execute(
                    "UPDATE karta.fonts SET name = %s, status = 'ready', storage_prefix = %s, "
                    "error = NULL, updated_at = now() WHERE id = %s",
                    (name, prefix, self.font_id),
                ).rowcount
                if updated == 0:
                    raise GlyphError("The font no longer exists.")
                self.job.complete(conn, result)
                conn.execute(
                    "SELECT pg_notify('karta_catalog', %s)",
                    (json.dumps({"entity": "font", "id": self.font_id, "action": "update"}),),
                )
        except psycopg.errors.UniqueViolation as e:
            # Another font of the same name became ready meanwhile (fonts_name_key).
            raise GlyphError(clash_message(name)) from e
        self.uploaded.clear()  # they belong to the font now
        log.info("job %s: built font %s as %r", self.job_id, self.font_id, name)
        return result

    def _build(self, args: list[str]) -> None:
        remaining = self.deadline - time.monotonic() - CLEANUP_MARGIN_SECONDS
        if remaining <= 0:
            raise gdal.ToolTimeout("build_pbf_glyphs", 0)
        try:
            gdal.run_tool(
                args, env=gdal.tool_environment(), timeout=remaining, should_stop=self.should_stop
            )
        except gdal.ToolFailed as e:
            log.warning("job %s: build_pbf_glyphs: %s", self.job_id, e.result.stderr[-2000:])
            raise GlyphError(tool_message(e.result.stderr)) from e

    def _upload(self, prefix: str, files: dict[str, Path]) -> None:
        keys = {rng: f"{prefix}/{rng}.pbf" for rng in files}
        self.uploaded.extend(keys.values())

        def put(rng: str) -> None:
            self.storage.put(keys[rng], files[rng].read_bytes(), PBF_CONTENT_TYPE)

        with ThreadPoolExecutor(UPLOAD_THREADS) as pool:
            for done, _ in enumerate(pool.map(put, files), start=1):
                if done % 32 == 0:
                    self.job.progress(0.5 + 0.45 * done / len(files))

    def _delete_uploaded(self) -> None:
        keys, self.uploaded = self.uploaded, []
        for key in keys:
            try:
                self.storage.delete(key)
            except Exception:
                log.exception("job %s: could not delete %s", self.job_id, key)

    def _mark_font_failed(self, message: str) -> None:
        # A font that is already ready keeps its earlier build.
        try:
            with self.db.connect() as conn:
                conn.execute(
                    "UPDATE karta.fonts SET status = 'failed', error = %s, updated_at = now() "
                    "WHERE id = %s AND status <> 'ready'",
                    (safe_error(message), self.font_id),
                )
        except Exception:
            log.exception("job %s: could not mark font %s failed", self.job_id, self.font_id)

    def _failed(self, message: str) -> None:
        self._delete_uploaded()
        self.job.fail(message)
        self._mark_font_failed(message)

    def _stopped(self) -> dict[str, Any]:
        self._delete_uploaded()
        if self.job.cancelled or not self.job.is_running():
            self._mark_font_failed("Building the glyphs was cancelled.")
            log.info("job %s was cancelled", self.job_id)
            return {"status": "cancelled"}
        message = messages.stopped()
        self.job.fail(message)
        self._mark_font_failed(message)
        return {"status": "stopped"}


def run(
    payload: GlyphBuildJob,
    *,
    db: Database | None = None,
    storage: Storage | None = None,
    bundled: frozenset[str] | None = None,
    run_id: str | None = None,
    stop: Callable[[], bool] | None = None,
    timeout: float = TIMEOUT_SECONDS,
) -> dict[str, Any]:
    return GlyphBuild(
        payload,
        db=db or Database.from_env(),
        storage=storage or Storage.from_env(),
        bundled=bundled,  # None: the names in deploy/fonts/fonts.json
        run_id=run_id,
        stop=stop,
        timeout=timeout,
    ).run()


def register(hatchet: Hatchet) -> list[BaseWorkflow]:
    @hatchet.task(
        name=TASK_NAME,
        input_validator=GlyphBuildJob,
        execution_timeout=timedelta(seconds=TIMEOUT_SECONDS),
        schedule_timeout=WAIT_LIMIT,
        retries=0,  # a retry is a new run started from the API (contract)
    )
    def glyph_build(payload: GlyphBuildJob, ctx: Context) -> dict[str, Any]:
        return run(payload, run_id=ctx.workflow_run_id, stop=lambda: ctx.is_cancelled)

    return [glyph_build]
