"""vector_ingest: load an uploaded file into new tables in the data schema (D-048, D-059).

Flow (M2 contract):

1. Mark the job ``running`` (guarded); a cancelled or finished job returns at once.
2. Mark the upload ``processing``.
3. Drop tables an earlier attempt of the same job left behind.
4. Detect the vector tables with ``ogrinfo -json``, through ``/vsis3/`` (or
   ``/vsizip//vsis3/``), with only the allowed driver and the hardening in
   :mod:`karta_worker.gdal`.
5. Load each table with ``ogr2ogr`` into ``<data schema>.<clean name>_<4 hex>``.
6. One transaction (D-049): grants, ``karta.register_layer`` per table, upload
   ``done``, job ``succeeded``. If the job was cancelled meanwhile, it rolls back.

On failure or cancel the tables of this attempt are dropped, the job is marked
``failed`` (unless the app already cancelled it) and the upload ``failed``.
"""

from __future__ import annotations

import hashlib
import io
import json
import logging
import os
import re
import time
import unicodedata
import zipfile
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import timedelta
from pathlib import PurePosixPath
from typing import Any

import psycopg
from hatchet_sdk import Context, Hatchet
from hatchet_sdk.runnables.workflow import BaseWorkflow
from psycopg import sql

from karta_job_types import VectorIngestJob
from karta_worker import gdal
from karta_worker.brand import APP_NAME
from karta_worker.db import Database
from karta_worker.jobs import JobNotRunning, JobRecord, safe_error
from karta_worker.storage import Storage
from karta_worker.styles import load_starting_styles

log = logging.getLogger(__name__)

TASK_NAME = "vector_ingest"
DEFAULT_TIMEOUT_SECONDS = 2 * 3600
# ogrinfo only reads headers and metadata; it never needs long.
PROBE_TIMEOUT_SECONDS = 600
# Hatchet's own timeout is the job timeout; the tools stop a little earlier, so
# the task can still clean up and record the failure itself.
CLEANUP_MARGIN_SECONDS = 60
# A zip may not expand to more than this (shapefile members only).
MAX_UNZIPPED_BYTES = 16 * 1024**3

# Upload extension -> the only GDAL driver allowed to open it (D-059).
INPUT_DRIVERS: dict[str, str] = {
    ".gpkg": "GPKG",
    ".geojson": "GeoJSON",
    ".json": "GeoJSON",
    ".fgb": "FlatGeobuf",
    ".zip": "ESRI Shapefile",
}
FORMAT_NAMES: dict[str, str] = {
    "GPKG": "GeoPackage",
    "GeoJSON": "GeoJSON",
    "FlatGeobuf": "FlatGeobuf",
    "ESRI Shapefile": "Shapefile",
}
UNSUPPORTED_FORMAT = (
    f"{APP_NAME} cannot load this kind of file. Upload a GeoPackage (.gpkg), GeoJSON "
    "(.geojson, .json), FlatGeobuf (.fgb) or a zipped Shapefile (.zip)."
)

# Progress: detecting layers, then loading (by feature count), then completing.
PROBE_DONE = 0.05
LOAD_DONE = 0.95


class IngestError(Exception):
    """A failure with a message for people (stored in jobs.error and uploads.error)."""


class Stopped(Exception):
    """The job was cancelled in the app, or the task runner stopped the task."""


# --- Names and titles ----------------------------------------------------------------


def clean_name(text: str) -> str:
    """A table-name base: lower-case ``[a-z0-9_]``, starts with a letter, at most 58 chars."""
    text = unicodedata.normalize("NFKD", text)
    text = "".join(c for c in text if not unicodedata.combining(c)).lower()
    text = re.sub(r"[^a-z0-9]+", "_", text).strip("_")
    if not text:
        text = "layer"
    elif not text[0].isalpha():
        text = f"layer_{text}"
    # 58 + "_" + 4 hex = 63, PostgreSQL's identifier limit.
    return text[:58].rstrip("_")


def readable_title(text: str) -> str:
    """``country_borders-2024`` -> ``Country borders 2024``."""
    words = " ".join(re.sub(r"[_-]+", " ", text).split())
    if not words:
        return "Layer"
    return words[0].upper() + words[1:]


def table_suffix(job_id: str, index: int, attempt: int = 0) -> str:
    """4 hex characters, the same for every retry of the job (contract)."""
    key = f"{job_id}/{index}" if attempt == 0 else f"{job_id}/{index}/{attempt}"
    return hashlib.sha256(key.encode()).hexdigest()[:4]


def table_name(base: str, job_id: str, index: int, attempt: int = 0) -> str:
    return f"{clean_name(base)}_{table_suffix(job_id, index, attempt)}"


def table_comment(upload_id: str, job_id: str) -> str:
    """Stored on each table; how a retry finds the tables an earlier attempt left."""
    return f"kartaCMS: loaded from upload {upload_id} by job {job_id}"


def file_stem(filename: str) -> str:
    name = PurePosixPath(filename.replace("\\", "/")).name
    return name.rsplit(".", 1)[0] if "." in name else name


# --- Input format --------------------------------------------------------------------


def input_driver(filename: str) -> str:
    """The allowed GDAL driver for an upload, from its extension; refuses anything else."""
    suffix = PurePosixPath(filename.lower()).suffix
    driver = INPUT_DRIVERS.get(suffix)
    if driver is None:
        raise IngestError(UNSUPPORTED_FORMAT)
    return driver


_SAFE_MEMBER = re.compile(r"^[^\x00-\x1f\x7f\\]+$")


def zip_shapefiles(names: list[str]) -> list[str]:
    """The ``.shp`` members of a zip that have their ``.shx`` and ``.dbf`` beside them.

    Member names that could escape the zip (``..``, absolute paths, backslashes,
    control characters) and macOS resource files are ignored.
    """
    usable = []
    for name in names:
        if name.endswith("/") or not _SAFE_MEMBER.match(name) or name.startswith("/"):
            continue
        parts = name.split("/")
        if any(p in ("", ".", "..") for p in parts) or parts[0] == "__MACOSX":
            continue
        if parts[-1].startswith("._"):
            continue
        usable.append(name)
    by_lower = {n.lower(): n for n in usable}
    found = []
    for name in usable:
        if not name.lower().endswith(".shp"):
            continue
        stem = name[:-4]
        if f"{stem}.shx".lower() in by_lower and f"{stem}.dbf".lower() in by_lower:
            found.append(name)
    return sorted(found)


class _RangeFile(io.RawIOBase):
    """A read-only, seekable file over one storage object, read with range GETs."""

    def __init__(self, storage: Storage, key: str) -> None:
        self._storage, self._key = storage, key
        self._size = int(storage.head(key)["size"])
        self._pos = 0

    def readable(self) -> bool:
        return True

    def seekable(self) -> bool:
        return True

    def tell(self) -> int:
        return self._pos

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        base = {io.SEEK_SET: 0, io.SEEK_CUR: self._pos, io.SEEK_END: self._size}[whence]
        self._pos = max(0, base + offset)
        return self._pos

    def readinto(self, buffer: Any) -> int:
        end = min(self._size, self._pos + len(buffer))
        if end <= self._pos:
            return 0
        data = self._storage.get_range(self._key, self._pos, end)
        buffer[: len(data)] = data
        self._pos += len(data)
        return len(data)


def list_zip(storage: Storage, key: str) -> list[zipfile.ZipInfo]:
    """The members of a zip in storage: reads only its central directory."""
    with io.BufferedReader(_RangeFile(storage, key), buffer_size=64 * 1024) as f:
        try:
            with zipfile.ZipFile(f) as z:
                return z.infolist()
        except zipfile.BadZipFile as e:
            raise IngestError("The file is not a valid zip file.") from e


# --- Layers ----------------------------------------------------------------------------


@dataclass(slots=True)
class LayerPlan:
    source: str
    """The GDAL path to open, e.g. ``/vsis3/b/k`` or ``/vsizip//vsis3/b/k/x.shp``."""
    source_layer: str | None
    driver: str
    name: str
    """The layer name in the file."""
    geometry_type: str
    feature_count: int | None
    assign_srs: str | None = None
    base: str = ""
    title: str = ""
    table: str = ""


def plan_layers(info: dict[str, Any], *, source: str, driver: str) -> list[LayerPlan]:
    """The layers with geometry in an ``ogrinfo -json`` report, checked (D-059)."""
    if info.get("driverShortName") != driver:
        raise IngestError(f"The file is not a {FORMAT_NAMES.get(driver, driver)} file.")
    plans = []
    for layer in info.get("layers") or []:
        name = str(layer.get("name") or "")
        fields = layer.get("geometryFields") or []
        if not fields:
            continue  # an attribute table without geometry cannot be a layer
        geom = fields[0]
        crs = geom.get("coordinateSystem")
        assign = None
        if not crs or not (crs.get("wkt") or crs.get("projjson")):
            if driver == "GeoJSON":
                assign = "EPSG:4326"  # GeoJSON is WGS84 by definition (RFC 7946)
            elif driver == "ESRI Shapefile":
                raise IngestError(
                    f'Layer "{name}" has no coordinate reference system: put the '
                    "Shapefile's .prj file in the zip and upload it again."
                )
            else:
                raise IngestError(
                    f'Layer "{name}" has no coordinate reference system. Set one in the '
                    "file and upload it again."
                )
        count = layer.get("featureCount")
        plans.append(
            LayerPlan(
                source=source,
                source_layer=None if driver == "ESRI Shapefile" else name,
                driver=driver,
                name=name,
                geometry_type=str(geom.get("type") or "Unknown"),
                feature_count=count if isinstance(count, int) and count >= 0 else None,
                assign_srs=assign,
            )
        )
    return plans


def name_layers(plans: list[LayerPlan], filename: str) -> None:
    """Base names and titles: from the file name for one layer, else from each layer's name."""
    single = len(plans) == 1
    for plan in plans:
        origin = file_stem(filename) if single else plan.name or file_stem(filename)
        plan.base = clean_name(origin)
        plan.title = readable_title(origin)


def promote_to_multi(geometry_type: str) -> bool:
    """PROMOTE_TO_MULTI for lines and polygons (contract), not for points."""
    return "point" not in geometry_type.lower()


# --- Tool arguments ---------------------------------------------------------------------


def ogrinfo_args(source: str, driver: str, config: dict[str, str]) -> list[str]:
    return [
        "ogrinfo",
        *gdal.config_args(config),
        "-if",
        driver,
        "-ro",
        "-json",
        "-so",
        "-nomd",
        source,
    ]


def ogr2ogr_args(
    plan: LayerPlan,
    *,
    config: dict[str, str],
    conninfo: str,
    schema: str,
    comment: str,
) -> list[str]:
    # GDAL's own keys after libpq's: only the data schema is listed and used.
    pg = f"PG:{conninfo} schemas={schema} active_schema={schema}"
    args = [
        "ogr2ogr",
        *gdal.config_args(config),
        "--config",
        "PG_USE_COPY",
        "YES",
        "-if",
        plan.driver,
        "-f",
        "PostgreSQL",
        pg,
        plan.source,
    ]
    if plan.source_layer is not None:
        args.append(plan.source_layer)
    args += [
        "-nln",
        plan.table,
        "-lco",
        f"SCHEMA={schema}",
        "-lco",
        "FID=karta_fid",
        "-lco",
        "FID64=YES",
        "-lco",
        "GEOMETRY_NAME=geom",
        "-lco",
        "SPATIAL_INDEX=GIST",
        "-lco",
        f"DESCRIPTION={comment}",
        "-gt",
        "65536",
        "-progress",
    ]
    if promote_to_multi(plan.geometry_type):
        args += ["-nlt", "PROMOTE_TO_MULTI"]
    if plan.assign_srs:
        args += ["-a_srs", plan.assign_srs]
    return args


_GDAL_ERROR = re.compile(r"^ERROR \d+:\s*(.+)$", re.MULTILINE)
_REMOTE_PATH = re.compile(r"/vsi(?:zip|s3)/\S*")


def gdal_message(stderr: str, filename: str) -> str:
    """The first GDAL error line, without storage paths, for people."""
    match = _GDAL_ERROR.search(stderr)
    text = match.group(1) if match else (stderr.strip().splitlines() or [""])[-1]
    text = _REMOTE_PATH.sub(filename, text).strip(" `'")
    return safe_error(text, limit=300)


# --- The task --------------------------------------------------------------------------


@dataclass(slots=True)
class IngestDeps:
    db: Database
    storage: Storage
    styles: dict[str, dict[str, Any]]
    timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS
    environ: dict[str, str] = field(default_factory=lambda: dict(os.environ))

    @classmethod
    def from_env(cls) -> IngestDeps:
        return cls(
            db=Database.from_env(),
            storage=Storage.from_env(),
            styles=load_starting_styles(),
            timeout_seconds=ingest_timeout_seconds(),
        )


def ingest_timeout_seconds(env: dict[str, str] | None = None) -> int:
    value = (env if env is not None else os.environ).get("KARTA_INGEST_TIMEOUT_SECONDS", "")
    try:
        seconds = int(value) if value.strip() else DEFAULT_TIMEOUT_SECONDS
    except ValueError as e:
        raise ValueError("KARTA_INGEST_TIMEOUT_SECONDS must be a whole number of seconds") from e
    if seconds < 60:
        raise ValueError("KARTA_INGEST_TIMEOUT_SECONDS must be at least 60")
    return seconds


class _Ingest:
    def __init__(
        self, payload: VectorIngestJob, deps: IngestDeps, stop: Callable[[], bool]
    ) -> None:
        self.payload = payload
        self.deps = deps
        self.db = deps.db
        self.schema = deps.db.data_schema
        self.job_id = str(payload.job_id)
        self.upload_id = str(payload.upload_id)
        self.job = JobRecord(payload.job_id, lambda: deps.db.connect())
        self.hatchet_stop = stop
        self.deadline = time.monotonic() + max(30.0, deps.timeout_seconds - CLEANUP_MARGIN_SECONDS)
        self.created: list[str] = []
        self.filename = ""
        self.comment = table_comment(self.upload_id, self.job_id)

    # Stop checks: the app's cancel (through the job row) or Hatchet's.
    def should_stop(self) -> bool:
        return self.hatchet_stop() or self.job.cancelled

    def check_stop(self) -> None:
        if self.should_stop() or not self.job.heartbeat():
            raise Stopped

    def remaining(self, cap: float | None = None) -> float:
        left = self.deadline - time.monotonic()
        if left <= 0:
            raise IngestError("Loading took too long and was stopped.")
        return min(left, cap) if cap else left

    def run(self) -> dict[str, Any]:
        if self.job.start() is None:
            log.info("job %s is not queued or running; nothing to do", self.job_id)
            return {"status": "skipped"}
        try:
            result = self._run()
        except Stopped:
            return self._stopped()
        except JobNotRunning:
            return self._stopped()
        except IngestError as e:
            self._failed(str(e))
            raise
        except Exception as e:
            log.exception("vector_ingest %s failed", self.job_id)
            self._failed("Loading failed because of an internal error; see the worker log.")
            raise IngestError("internal error") from e
        return result

    def _run(self) -> dict[str, Any]:
        if self.payload.layer_id is not None:
            raise IngestError("Replacing a layer's data (re-ingest) is not supported yet.")
        upload = self._claim_upload()
        self.filename = str(upload["filename"])
        key = str(upload["storage_key"])
        self.drop_leftovers()
        self.check_stop()

        plans = self._probe(key)
        self.job.progress(PROBE_DONE, force=True)
        self.check_stop()
        self._choose_tables(plans)
        self._load(plans)
        return self._complete(plans)

    # --- Steps ---

    def _claim_upload(self) -> dict[str, Any]:
        with self.db.connect() as conn:
            row = conn.execute(
                """
                UPDATE karta.uploads SET status = 'processing', error = NULL, updated_at = now()
                WHERE id = %s AND status IN ('uploaded', 'processing', 'failed')
                RETURNING storage_key, filename, content_type
                """,
                (self.upload_id,),
            ).fetchone()
            if row is not None:
                return row
            current = conn.execute(
                "SELECT status FROM karta.uploads WHERE id = %s", (self.upload_id,)
            ).fetchone()
        if current is None:
            raise IngestError("The upload was not found.")
        raise IngestError(f"The upload is {current['status']}; it cannot be loaded now.")

    def drop_leftovers(self) -> list[str]:
        """Drop tables an earlier attempt of this job created (found by their comment)."""
        with self.db.connect() as conn:
            rows = conn.execute(
                """
                SELECT c.relname AS name
                FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = %s AND c.relkind IN ('r', 'p')
                  AND obj_description(c.oid, 'pg_class') = %s
                  AND NOT EXISTS (
                    SELECT 1 FROM karta.layers l
                    WHERE l.source_schema = n.nspname AND l.source_table = c.relname)
                """,
                (self.schema, self.comment),
            ).fetchall()
            names = [r["name"] for r in rows]
            for name in names:
                log.info("job %s: dropping leftover table %s.%s", self.job_id, self.schema, name)
                conn.execute(
                    sql.SQL("DROP TABLE IF EXISTS {}").format(sql.Identifier(self.schema, name))
                )
        return names

    def _gdal_config(self, key: str) -> dict[str, str]:
        return gdal.hardened_read_config(self.deps.storage, self.deps.storage.vsis3_path(key))

    def _probe(self, key: str) -> list[LayerPlan]:
        driver = input_driver(self.filename)
        remote = self.deps.storage.vsis3_path(key)
        config = self._gdal_config(key)
        env = gdal.tool_environment(config, base=self.deps.environ)
        if driver == "ESRI Shapefile":
            members = list_zip(self.deps.storage, key)
            shapefiles = zip_shapefiles([m.filename for m in members])
            if not shapefiles:
                raise IngestError(
                    "The zip file has no Shapefile in it (a .shp with its .shx and .dbf)."
                )
            wanted = {s[:-4].lower() for s in shapefiles}
            unzipped = sum(
                m.file_size for m in members if m.filename.rsplit(".", 1)[0].lower() in wanted
            )
            if unzipped > MAX_UNZIPPED_BYTES:
                raise IngestError(f"The zip file expands to more than {APP_NAME} accepts.")
            sources = [f"/vsizip/{remote}/{member}" for member in shapefiles]
        else:
            sources = [remote]
        plans: list[LayerPlan] = []
        for source in sources:
            try:
                result = gdal.run_tool(
                    ogrinfo_args(source, driver, config),
                    env=env,
                    timeout=self.remaining(PROBE_TIMEOUT_SECONDS),
                    should_stop=self.should_stop,
                )
            except gdal.ToolFailed as e:
                raise IngestError(
                    f"The file could not be read as {FORMAT_NAMES[driver]}: "
                    f"{gdal_message(e.result.stderr, self.filename)}"
                ) from e
            except gdal.ToolTimeout as e:
                raise IngestError("Reading the file took too long and was stopped.") from e
            except gdal.ToolCancelled as e:
                raise Stopped from e
            try:
                info = json.loads(result.stdout)
            except ValueError as e:
                raise IngestError(f"The file could not be read as {FORMAT_NAMES[driver]}.") from e
            plans += plan_layers(info, source=source, driver=driver)
        if not plans:
            raise IngestError("The file has no tables with geometry.")
        name_layers(plans, self.filename)
        return plans

    def _choose_tables(self, plans: list[LayerPlan]) -> None:
        """Deterministic names; skip a suffix only if another table already has it."""
        taken: set[str] = set()
        with self.db.connect() as conn:
            for index, plan in enumerate(plans):
                for attempt in range(100):
                    name = table_name(plan.base, self.job_id, index, attempt)
                    if name in taken:
                        continue
                    exists = conn.execute(
                        "SELECT to_regclass(%s) IS NOT NULL AS exists",
                        (sql.Identifier(self.schema, name).as_string(conn),),
                    ).fetchone()["exists"]
                    if not exists:
                        break
                else:  # pragma: no cover (100 collisions)
                    raise IngestError("No free table name was found.")
                plan.table = name
                taken.add(name)

    def _load(self, plans: list[LayerPlan]) -> None:
        conninfo, pg_env = self.db.libpq_for_tools()
        weights = [max(p.feature_count or 0, 1) for p in plans]
        total = float(sum(weights))
        done = 0.0
        for plan, weight in zip(plans, weights, strict=True):
            key_config = self._gdal_config_for(plan)
            env = gdal.tool_environment(key_config, pg_env, base=self.deps.environ)
            start = PROBE_DONE + (LOAD_DONE - PROBE_DONE) * done / total
            span = (LOAD_DONE - PROBE_DONE) * weight / total

            def on_progress(value: float, start: float = start, span: float = span) -> None:
                self.job.progress(start + span * value)

            # Recorded before the run, so a partial table is dropped on failure.
            self.created.append(plan.table)
            try:
                gdal.run_tool(
                    ogr2ogr_args(
                        plan,
                        config=key_config,
                        conninfo=conninfo,
                        schema=self.schema,
                        comment=self.comment,
                    ),
                    env=env,
                    timeout=self.remaining(),
                    on_progress=on_progress,
                    should_stop=lambda: self.should_stop() or not self.job.heartbeat(),
                )
            except gdal.ToolFailed as e:
                message = gdal_message(e.result.stderr, self.filename)
                if "spatial_ref_sys" in e.result.stderr:
                    message = "its coordinate reference system is not known to PostGIS"
                raise IngestError(f'Loading layer "{plan.name}" failed: {message}') from e
            except gdal.ToolTimeout as e:
                raise IngestError("Loading took too long and was stopped.") from e
            except gdal.ToolCancelled as e:
                raise Stopped from e
            with self.db.connect(load=True) as conn:
                conn.execute(sql.SQL("ANALYZE {}").format(sql.Identifier(self.schema, plan.table)))
            done += weight
            self.job.progress(PROBE_DONE + (LOAD_DONE - PROBE_DONE) * done / total)
            self.check_stop()

    def _gdal_config_for(self, plan: LayerPlan) -> dict[str, str]:
        return gdal.hardened_read_config(self.deps.storage, _vsis3_object(plan.source))

    def _complete(self, plans: list[LayerPlan]) -> dict[str, Any]:
        styles = json.dumps(self.deps.styles)
        layer_ids: list[str] = []
        tables = [p.table for p in plans]
        try:
            with self.db.transaction() as conn:
                app_role = conn.execute(
                    "SELECT 1 FROM pg_roles WHERE rolname = 'karta_app'"
                ).fetchone()
                for plan in plans:
                    if app_role is not None:  # D-050: only if the role exists
                        conn.execute(
                            sql.SQL("GRANT SELECT ON {} TO karta_app").format(
                                sql.Identifier(self.schema, plan.table)
                            )
                        )
                    row = conn.execute(
                        "SELECT karta.register_layer('upload', %s, %s, 'geom', NULL, %s, "
                        "%s::jsonb, %s) AS id",
                        (self.schema, plan.table, plan.title, styles, self.upload_id),
                    ).fetchone()
                    layer_ids.append(str(row["id"]))
                updated = conn.execute(
                    "UPDATE karta.uploads SET status = 'done', error = NULL, updated_at = now() "
                    "WHERE id = %s AND status = 'processing'",
                    (self.upload_id,),
                ).rowcount
                if updated == 0:
                    raise IngestError("The upload changed while it was being loaded.")
                result = {"layer_ids": layer_ids, "tables": tables}
                self.job.complete(conn, result, layer_ids[0])
        except psycopg.Error as e:
            diag = getattr(e, "diag", None)
            if diag is not None and diag.sqlstate == "KA001" and diag.message_primary:
                raise IngestError(f"Registering the layer failed: {diag.message_primary}") from e
            raise
        self.created.clear()  # they belong to layers now
        log.info("job %s: loaded %s", self.job_id, ", ".join(tables))
        return result

    # --- Endings ---

    def _cleanup(self) -> None:
        names = list(self.created)
        self.created.clear()
        try:
            with self.db.connect() as conn:
                for name in names:
                    conn.execute(
                        sql.SQL("DROP TABLE IF EXISTS {}").format(sql.Identifier(self.schema, name))
                    )
            # Also anything a killed tool left before we knew its name.
            self.drop_leftovers()
        except Exception:
            log.exception("job %s: could not drop tables %s", self.job_id, names)

    def _mark_upload_failed(self, message: str) -> None:
        try:
            with self.db.connect() as conn:
                conn.execute(
                    "UPDATE karta.uploads SET status = 'failed', error = %s, updated_at = now() "
                    "WHERE id = %s AND status = 'processing'",
                    (safe_error(message), self.upload_id),
                )
        except Exception:
            log.exception("job %s: could not mark upload %s failed", self.job_id, self.upload_id)

    def _failed(self, message: str) -> None:
        self._cleanup()
        self.job.fail(message)
        self._mark_upload_failed(message)

    def _stopped(self) -> dict[str, Any]:
        self._cleanup()
        if self.job.cancelled or not self.job.is_running():
            message = "Loading was cancelled."
            self.job.cancelled = True
            self._mark_upload_failed(message)
            log.info("job %s was cancelled; cleaned up", self.job_id)
            return {"status": "cancelled"}
        # Hatchet stopped the run (its timeout, or a cancel there) while the row
        # is still running: record it, so the job does not stay "running".
        message = "The task runner stopped the job (timed out or cancelled)."
        self.job.fail(message)
        self._mark_upload_failed(message)
        return {"status": "stopped"}


def _vsis3_object(source: str) -> str:
    """The ``/vsis3/`` object behind a GDAL path (the zip itself for ``/vsizip/``)."""
    if source.startswith("/vsizip/"):
        inner = source.removeprefix("/vsizip/")
        index = inner.lower().find(".zip/")
        return inner[: index + 4] if index >= 0 else inner
    return source


def run(
    payload: VectorIngestJob,
    *,
    stop: Callable[[], bool] = lambda: False,
    deps: IngestDeps | None = None,
) -> dict[str, Any]:
    """Run one ingest. Raises :class:`IngestError` after recording a failure."""
    return _Ingest(payload, deps or IngestDeps.from_env(), stop).run()


def register(hatchet: Hatchet) -> list[BaseWorkflow]:
    @hatchet.task(
        name=TASK_NAME,
        input_validator=VectorIngestJob,
        execution_timeout=timedelta(seconds=ingest_timeout_seconds()),
        retries=0,  # a retry is a new run started from the API (contract)
    )
    def vector_ingest(payload: VectorIngestJob, ctx: Context) -> dict[str, Any]:
        return run(payload, stop=lambda: ctx.is_cancelled)

    return [vector_ingest]
