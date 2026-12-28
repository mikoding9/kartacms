"""vector_tile_build: publish a vector layer as a PMTiles file (D-077, D-078).

Flow (M7 contract, B1):

1. Mark the job ``running`` (guarded); a cancelled or finished job returns at once.
2. Read the layer: it must exist and be publishable (a vector layer from a
   table or an upload), the zoom range must fit it, and it must have no row
   rules (D-086).
3. **Export** the registered attributes and the geometry, in EPSG:4326, with
   ``ogr2ogr`` from PostgreSQL to GeoJSONSeq in a temp dir. The statement is
   composed with ``psycopg.sql`` (rule 14), so no name is ever interpolated.
4. **tippecanoe** with the fixed preset of D-078.
5. Read the PMTiles header: zoom range, bounds, tile compression.
6. **Upload** to ``builds/<layer id>/<build id>.pmtiles``, a key never used
   before (rule 7).
7. One transaction (D-049): lock the layer, check again that it has no row
   rules (this check is the one that counts), insert the build, supersede the
   previous one, point the layer at the new one with ``mode = 'published'``,
   notify the catalog and complete the job. The revision is not bumped.

A failed or cancelled build changes nothing in the catalog; the file it may
have uploaded is deleted (best effort; the cleanup task removes orphans too).

How the tiles match live tiles (``apps/karta-app/server/src/tiles/live.ts``):

- Layer name: the layer slug.
- Feature id: an integer primary key (smallint, integer, bigint), not
  repeated as a property. tippecanoe needs a non-negative integer for an id.
- Properties: every registered attribute, by name. Integers, floats, booleans
  and text-like columns keep their JSON type; every other type goes through its
  text output (numeric ``'12.50'``, dates, ``uuid``, arrays ``'{a,b}'``),
  json/jsonb as their JSON text, dates in ISO form and timestamps in UTC (set
  for the session, as karta-app does). Null values are left out, as ``ST_AsMVT`` does.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import tempfile
import time
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import timedelta
from pathlib import Path
from typing import Any

import psycopg
from hatchet_sdk import ConcurrencyStrategy, Context, Hatchet
from hatchet_sdk.runnables.workflow import BaseWorkflow
from psycopg import sql

from karta_job_types import VectorTileBuildJob
from karta_worker import gdal, layer_sql, messages, pmtiles
from karta_worker.db import Database
from karta_worker.jobs import JobNotRunning, JobRecord, safe_error
from karta_worker.slots import MAX_REASSIGNMENTS, heavy_slot_cost
from karta_worker.storage import Storage
from karta_worker.waiting import WAIT_LIMIT

log = logging.getLogger(__name__)

TASK_NAME = "vector_tile_build"
TIMEOUT_ENV = "KARTA_BUILD_TIMEOUT_SECONDS"
DEFAULT_TIMEOUT_SECONDS = 2 * 3600
# Hatchet's own timeout is the job timeout; the tools stop a little earlier, so
# the task can still clean up and record the failure itself.
CLEANUP_MARGIN_SECONDS = 60
MAX_BUILD_ZOOM = 16

PUBLISHABLE_SOURCES = ("postgis_table", "upload")
CONTENT_TYPE = "application/vnd.pmtiles"

# Names in the export that no registered column can take: the feature id and
# the geometry. Registered columns are never renamed.
FID = "__karta_fid"
GEOM = "__karta_geom"

# Progress: export, then tippecanoe, then the upload.
EXPORT_DONE = 0.3
TILES_DONE = 0.9


class BuildError(Exception):
    """A failure with a message for people (stored in jobs.error)."""


class Stopped(Exception):
    """The job was cancelled in the app, or the task runner stopped the task."""


def build_key(layer_id: uuid.UUID | str, build_id: uuid.UUID | str) -> str:
    """The storage key of a build, relative to the prefix (rule 5, 7)."""
    return f"builds/{layer_id}/{build_id}.pmtiles"


NOTHING_TO_PUBLISH = (
    "The layer has no points, lines or areas, so there is nothing to publish. Add some first."
)
READ_TOO_SLOW = (
    "Reading the layer took too long and was stopped. If it happens again, "
    f"{messages.more_time(TIMEOUT_ENV)}."
)
TOO_SLOW = (
    "Building the tiles took too long and was stopped. Publish again with a lower maximum "
    f"zoom, or {messages.more_time(TIMEOUT_ENV)}."
)


def unreadable_message(schema: str, table: str) -> str:
    return (
        f"The worker cannot read {schema}.{table}. "
        "The database owner must grant SELECT on it to karta_worker."
    )


def build_timeout_seconds(env: Mapping[str, str] | None = None) -> int:
    value = (os.environ if env is None else env).get(TIMEOUT_ENV, "")
    try:
        seconds = int(value) if value.strip() else DEFAULT_TIMEOUT_SECONDS
    except ValueError as e:
        raise ValueError(f"{TIMEOUT_ENV} must be a whole number of seconds") from e
    if seconds < 60:
        raise ValueError(f"{TIMEOUT_ENV} must be at least 60")
    return seconds


# --- The export statement ------------------------------------------------------------


def feature_id_column(layer: Mapping[str, Any]) -> str | None:
    """The primary key, when it can be the feature id (an integer type), as live tiles do."""
    pk = layer.get("primary_key")
    if not pk:
        return None
    for attr in layer.get("attributes") or []:
        if attr.get("name") == pk:
            return pk if attr.get("type") in layer_sql.INTEGER_TYPES else None
    return None


def export_sql(layer: Mapping[str, Any]) -> sql.Composed:
    """The statement ``ogr2ogr`` runs: registered attributes, id, geometry in EPSG:4326.

    The SQL itself is shared with exports (:mod:`karta_worker.layer_sql`).
    """
    id_column = feature_id_column(layer)
    try:
        return layer_sql.select_sql(
            layer,
            srid=4326,
            id_column=id_column,
            id_alias=FID if id_column else None,
            geometry_alias=GEOM,
            skip_empty_geometry=True,
        )
    except layer_sql.LayerSqlError as e:
        raise BuildError("The layer has no source table to build from.") from e


# --- Tool arguments ------------------------------------------------------------------


def ogr2ogr_args(conninfo: str, statement: str, out: Path) -> list[str]:
    return [
        "ogr2ogr",
        "-if",
        "PostgreSQL",
        "-f",
        "GeoJSONSeq",
        str(out),
        f"PG:{conninfo}",
        "-sql",
        statement,
        "-nln",
        "features",
        # Text that looks like JSON ('{"a": 1}', '[1, 2]') stays a string, as in
        # live tiles; GDAL would otherwise write it as a JSON value. GeoJSONSeq
        # shares the GeoJSON writer, which honours it (GDAL warns that the
        # driver does not list it; the build integration test checks it).
        "-lco",
        "AUTODETECT_JSON_STRINGS=NO",
    ]


def tippecanoe_args(
    *, source: Path, out: Path, tmp: Path, slug: str, min_zoom: int, max_zoom: int, fid: bool
) -> list[str]:
    args = [
        "tippecanoe",
        f"--output={out}",
        f"--layer={slug}",
        f"--minimum-zoom={min_zoom}",
        f"--maximum-zoom={max_zoom}",
        # Without it tippecanoe keeps only 1 point in 2.5 per zoom level below the
        # maximum, however few there are (D-078). Tiles over its size limit are
        # still thinned, by --drop-densest-as-needed.
        "--drop-rate=1",
        "--drop-densest-as-needed",
        "--extend-zooms-if-still-dropping",
        "--force",
        f"--temporary-directory={tmp}",
        "--read-parallel",
        "--json-progress",
        "--progress-interval=1",
    ]
    if fid:
        args.append(f"--use-attribute-for-id={FID}")
    args.append(str(source))
    return args


class TippecanoeProgress:
    """Reads tippecanoe's ``--json-progress`` lines (``{"progress": 34.3}``) as 0..1."""

    def __init__(self) -> None:
        self._tail = ""
        self.value: float | None = None

    def feed(self, text: str) -> float | None:
        lines = (self._tail + text).split("\n")
        self._tail = lines.pop()[-200:]
        for line in lines:
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                value = json.loads(line).get("progress")
            except ValueError, AttributeError:
                continue
            if isinstance(value, int | float) and 0 <= value <= 100:
                self.value = value / 100
        return self.value


def tippecanoe_message(stderr: str) -> str:
    """The last line of tippecanoe's stderr that is not progress, for the log."""
    lines = [
        line.strip()
        for line in stderr.replace("\r", "\n").splitlines()
        if line.strip() and not line.strip().startswith("{")
    ]
    return lines[-1] if lines else ""


def count_lines(path: Path) -> int:
    """Features in a GeoJSONSeq file: one per line."""
    n = 0
    with path.open("rb") as f:
        while chunk := f.read(1 << 20):
            n += chunk.count(b"\n")
    return n


# --- The task ------------------------------------------------------------------------


@dataclass(slots=True)
class BuildDeps:
    db: Database
    storage: Storage
    timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS
    environ: dict[str, str] = field(default_factory=lambda: dict(os.environ))
    tmp_root: str | None = None

    @classmethod
    def from_env(cls) -> BuildDeps:
        return cls(
            db=Database.from_env(),
            storage=Storage.from_env(),
            timeout_seconds=build_timeout_seconds(),
        )


# Row rules apply in live mode only (rule 12, D-086): a build of a layer that
# has one fails. The API removes them before it queues a build; a rule found
# here was added anyway.
ROW_RULES_SQL = (
    "SELECT 1 FROM karta.permissions WHERE layer_id = %s AND row_filter IS NOT NULL LIMIT 1"
)
ROW_RULES_MESSAGE = (
    "The layer has row rules, which apply in live mode only. Remove them, then publish again."
)


def check_row_rules(conn: psycopg.Connection, layer_id: str) -> None:
    """Raise :class:`BuildError` when the layer has a row rule (D-086)."""
    if conn.execute(ROW_RULES_SQL, (layer_id,)).fetchone() is not None:
        raise BuildError(ROW_RULES_MESSAGE)


LAYER_SQL = """
SELECT id, slug, kind, source_type, source_schema, source_table, geometry_column,
       primary_key, attributes, min_zoom, max_zoom, current_build_id
FROM karta.layers WHERE id = %s
"""


class _Build:
    def __init__(
        self,
        payload: VectorTileBuildJob,
        deps: BuildDeps,
        stop: Callable[[], bool],
        run_id: str | None = None,
    ) -> None:
        self.payload = payload
        self.deps = deps
        self.db = deps.db
        self.job_id = str(payload.job_id)
        self.layer_id = str(payload.layer_id)
        self.job = JobRecord(payload.job_id, lambda: deps.db.connect())
        self.hatchet_stop = stop
        self.run_id = run_id
        self.deadline = time.monotonic() + max(30.0, deps.timeout_seconds - CLEANUP_MARGIN_SECONDS)
        self.build_id = str(uuid.uuid4())
        self.key = build_key(self.layer_id, self.build_id)
        self.uploaded = False

    def should_stop(self) -> bool:
        return self.hatchet_stop() or self.job.cancelled

    def check_stop(self) -> None:
        if self.should_stop() or not self.job.heartbeat():
            raise Stopped

    def remaining(self) -> float:
        left = self.deadline - time.monotonic()
        if left <= 0:
            raise BuildError(TOO_SLOW)
        return left

    def run(self) -> dict[str, Any]:
        if self.job.start(self.run_id) is None:
            log.info("job %s is not queued or running; nothing to do", self.job_id)
            return {"status": "skipped"}
        tmp = Path(tempfile.mkdtemp(prefix="karta-build-", dir=self.deps.tmp_root))
        try:
            return self._run(tmp)
        except Stopped, JobNotRunning:
            return self._stopped()
        except BuildError as e:
            self._discard()
            self.job.fail(str(e))
            raise
        except Exception as e:
            log.exception("vector_tile_build %s failed", self.job_id)
            self._discard()
            self.job.fail(messages.internal_error("The map tiles could not be built."))
            raise BuildError("internal error") from e
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def _run(self, tmp: Path) -> dict[str, Any]:
        layer = self._layer()
        min_zoom = int(layer["min_zoom"])
        max_zoom = int(self.payload.max_zoom)
        upper = min(int(layer["max_zoom"]), MAX_BUILD_ZOOM)
        if not min_zoom <= max_zoom <= upper:
            raise BuildError(f"The maximum zoom must be between {min_zoom} and {upper}.")
        self._check_readable(layer)
        self.check_stop()

        source = tmp / "features.geojsonl"
        self._export(layer, source)
        features = count_lines(source)
        if features == 0:
            raise BuildError(NOTHING_TO_PUBLISH)
        self.job.progress(EXPORT_DONE, force=True)
        self.check_stop()

        out = tmp / "out.pmtiles"
        self._tile(layer, source, out, tmp, min_zoom, max_zoom)
        source.unlink(missing_ok=True)  # free the space before the upload
        header = pmtiles.read(out)
        size = out.stat().st_size
        self.job.progress(TILES_DONE, force=True)
        self.check_stop()

        self.uploaded = True  # before the call: a partial multipart upload is discarded too
        self.deps.storage.put_file(self.key, out, CONTENT_TYPE)
        self.check_stop()

        result = {
            "build_id": self.build_id,
            "size": size,
            "min_zoom": header.min_zoom,
            "max_zoom": header.max_zoom,
            "features": features,
        }
        self._complete(header, size, str(layer["source_table"]), result)
        log.info(
            "job %s: built %s (%d features, %d bytes, zooms %d-%d)",
            self.job_id,
            self.key,
            features,
            size,
            header.min_zoom,
            header.max_zoom,
        )
        return result

    # --- Steps ---

    def _layer(self) -> dict[str, Any]:
        with self.db.connect() as conn:
            layer = conn.execute(LAYER_SQL, (self.layer_id,)).fetchone()
            if layer is None:
                raise BuildError("The layer no longer exists.")
            if layer["kind"] != "vector" or layer["source_type"] not in PUBLISHABLE_SOURCES:
                raise BuildError("Only vector layers from a table or an upload can be published.")
            # Early, so a rule does not cost a whole tippecanoe run; _complete checks again.
            check_row_rules(conn, self.layer_id)
        return layer

    def _check_readable(self, layer: dict[str, Any]) -> None:
        """Fail early, with the grant message, when the worker cannot read the table."""
        schema, table = layer["source_schema"], layer["source_table"]
        statement = sql.SQL("SELECT * FROM ({}) q LIMIT 0").format(export_sql(layer))
        try:
            with self.db.connect() as conn:
                conn.execute(statement)
        except psycopg.errors.InsufficientPrivilege as e:
            raise BuildError(unreadable_message(schema, table)) from e
        except psycopg.errors.UndefinedTable as e:
            log.warning("job %s: the table %s.%s is gone", self.job_id, schema, table)
            raise BuildError(messages.TABLE_GONE) from e
        except psycopg.errors.UndefinedColumn as e:
            log.warning("job %s: %s.%s has lost a column", self.job_id, schema, table)
            raise BuildError(messages.COLUMN_GONE) from e

    def _export(self, layer: dict[str, Any], out: Path) -> None:
        conninfo, pg_env = self.db.libpq_for_tools()
        # Timestamps as text in UTC, as karta-app's sessions render them.
        pg_env = layer_sql.utc_pgoptions(pg_env)
        env = gdal.tool_environment(None, pg_env, base=self.deps.environ)
        statement = export_sql(layer).as_string()
        try:
            gdal.run_tool(
                ogr2ogr_args(conninfo, statement, out),
                env=env,
                timeout=self.remaining(),
                should_stop=lambda: self.should_stop() or not self.job.heartbeat(),
            )
        except gdal.ToolFailed as e:
            stderr = e.result.stderr
            if "permission denied" in stderr.lower():
                raise BuildError(
                    unreadable_message(layer["source_schema"], layer["source_table"])
                ) from e
            log.warning("job %s: ogr2ogr: %s", self.job_id, safe_error(stderr[-2000:], 2000))
            raise BuildError(messages.internal_error("The map tiles could not be built.")) from e
        except gdal.ToolTimeout as e:
            raise BuildError(READ_TOO_SLOW) from e
        except gdal.ToolCancelled as e:
            raise Stopped from e

    def _tile(
        self,
        layer: dict[str, Any],
        source: Path,
        out: Path,
        tmp: Path,
        min_zoom: int,
        max_zoom: int,
    ) -> None:
        def on_progress(value: float) -> None:
            self.job.progress(EXPORT_DONE + (TILES_DONE - EXPORT_DONE) * value)

        args = tippecanoe_args(
            source=source,
            out=out,
            tmp=tmp,
            slug=str(layer["slug"]),
            min_zoom=min_zoom,
            max_zoom=max_zoom,
            fid=feature_id_column(layer) is not None,
        )
        try:
            gdal.run_tool(
                args,
                env=gdal.tool_environment(None, None, base=self.deps.environ),
                timeout=self.remaining(),
                on_progress=on_progress,
                should_stop=lambda: self.should_stop() or not self.job.heartbeat(),
                parser=TippecanoeProgress(),
                progress_stream="stderr",
            )
        except gdal.ToolFailed as e:
            log.warning("job %s: tippecanoe: %s", self.job_id, tippecanoe_message(e.result.stderr))
            if "did not read any valid geometries" in e.result.stderr.lower():
                raise BuildError(NOTHING_TO_PUBLISH) from e
            raise BuildError(messages.internal_error("The map tiles could not be built.")) from e
        except gdal.ToolTimeout as e:
            raise BuildError(TOO_SLOW) from e
        except gdal.ToolCancelled as e:
            raise Stopped from e

    def _complete(
        self, header: pmtiles.PMTilesHeader, size: int, source_table: str, result: dict[str, Any]
    ) -> None:
        """``source_table``: the one that was read; the layer may have another by now (D-186)."""
        with self.db.transaction() as conn:
            layer = conn.execute(
                "SELECT id, kind, source_type, current_build_id FROM karta.layers "
                "WHERE id = %s FOR UPDATE",
                (self.layer_id,),
            ).fetchone()
            if layer is None:
                raise BuildError("The layer was deleted while it was being built.")
            if layer["kind"] != "vector" or layer["source_type"] not in PUBLISHABLE_SOURCES:
                raise BuildError("Only vector layers from a table or an upload can be published.")
            # The layer is locked, so this is the check that counts (D-086). Raising
            # rolls the transaction back; run() deletes the upload and fails the job.
            check_row_rules(conn, self.layer_id)
            conn.execute(
                "INSERT INTO karta.builds "
                "(id, layer_id, format, storage_key, size, min_zoom, max_zoom, bounds, job_id, "
                "source_table) VALUES (%s, %s, 'pmtiles', %s, %s, %s, %s, %s, %s, %s)",
                (
                    self.build_id,
                    self.layer_id,
                    self.key,
                    size,
                    header.min_zoom,
                    header.max_zoom,
                    list(header.bounds),
                    self.job_id,
                    source_table,
                ),
            )
            previous = layer["current_build_id"]
            if previous is not None:
                conn.execute(
                    "UPDATE karta.builds SET superseded_at = now() "
                    "WHERE id = %s AND superseded_at IS NULL",
                    (str(previous),),
                )
            conn.execute(
                "UPDATE karta.layers SET current_build_id = %s, mode = 'published', "
                "updated_at = now() WHERE id = %s",
                (self.build_id, self.layer_id),
            )
            conn.execute(
                "SELECT pg_notify('karta_catalog', %s)",
                (json.dumps({"entity": "layer", "id": self.layer_id, "action": "update"}),),
            )
            self.job.complete(conn, result, self.layer_id)
        self.uploaded = False  # it belongs to the build now

    # --- Endings ---

    def _discard(self) -> None:
        """Delete the uploaded file of a build that did not complete (best effort)."""
        if not self.uploaded:
            return
        self.uploaded = False
        try:
            self.deps.storage.delete(self.key)
        except Exception:
            log.exception("job %s: could not delete %s; cleanup removes it", self.job_id, self.key)

    def _stopped(self) -> dict[str, Any]:
        self._discard()
        if self.job.cancelled or not self.job.is_running():
            self.job.cancelled = True
            log.info("job %s was cancelled; cleaned up", self.job_id)
            return {"status": "cancelled"}
        # Hatchet stopped the run (its timeout, or a cancel there) while the row
        # is still running: record it, so the job does not stay "running".
        self.job.fail(messages.stopped())
        return {"status": "stopped"}


def run(
    payload: VectorTileBuildJob,
    *,
    run_id: str | None = None,
    stop: Callable[[], bool] = lambda: False,
    deps: BuildDeps | None = None,
) -> dict[str, Any]:
    """Run one build. Raises :class:`BuildError` after recording a failure."""
    return _Build(payload, deps or BuildDeps.from_env(), stop, run_id).run()


def register(hatchet: Hatchet, env: Mapping[str, str] | None = None) -> list[BaseWorkflow]:
    @hatchet.task(
        name=TASK_NAME,
        input_validator=VectorTileBuildJob,
        execution_timeout=timedelta(seconds=build_timeout_seconds(env)),
        schedule_timeout=WAIT_LIMIT,
        retries=0,  # a retry is a new run started from the API (contract)
        slot_cost=heavy_slot_cost(env),
        max_reassignments_allowed=MAX_REASSIGNMENTS,
        # One build per layer at a time (D-078).
        concurrency=ConcurrencyStrategy(
            expression="input.layer_id", max_runs=1, strategy="GROUP_ROUND_ROBIN"
        ),
    )
    def vector_tile_build(payload: VectorTileBuildJob, ctx: Context) -> dict[str, Any]:
        return run(payload, run_id=ctx.workflow_run_id, stop=lambda: ctx.is_cancelled)

    return [vector_tile_build]


__all__ = [
    "TASK_NAME",
    "BuildDeps",
    "BuildError",
    "build_key",
    "build_timeout_seconds",
    "check_row_rules",
    "export_sql",
    "feature_id_column",
    "register",
    "run",
    "tippecanoe_args",
    "unreadable_message",
]
