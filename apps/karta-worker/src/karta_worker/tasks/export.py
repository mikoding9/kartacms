"""export: write one layer to a download file (D-097 to D-100).

Flow (M11 contract, section 1):

1. Mark the job ``running`` (guarded); a cancelled or finished job returns at once.
2. Load the export row, then its layer: it must still exist and be a vector
   layer from a table or an upload. The requested attributes must all be
   registered; the feature id is always written, under its own name.
3. Build one ``SELECT`` (:mod:`karta_worker.layer_sql`, shared with builds):
   the attributes, the geometry reprojected by PostGIS to the export's system,
   and the payload's rules compiled by :mod:`karta_worker.rules` and joined
   with AND (D-098). The payload never carries SQL.
4. Checks: the grant (``LIMIT 0``), the system (in ``spatial_ref_sys``), and
   ``count(*)`` against ``KARTA_EXPORT_MAX_FEATURES``.
5. ``ogr2ogr -if PostgreSQL -sql …`` writes the file. A Shapefile of a layer
   whose geometry type is generic is written once per geometry family present,
   then zipped.
6. The size is checked against ``KARTA_EXPORT_MAX_BYTES``, then the file goes to
   the export's own storage key, ``exports/<export id>/<filename>`` (rule 7).
7. One transaction (D-049): the export row gets its size and feature count, and
   the job completes.

A failed or cancelled export uploads nothing or deletes what it uploaded.
Messages are plain words, never SQL or connection settings.
"""

from __future__ import annotations

import logging
import os
import re
import shutil
import tempfile
import time
import zipfile
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import timedelta
from pathlib import Path
from typing import Any

import psycopg
from hatchet_sdk import ConcurrencyStrategy, Context, Hatchet
from hatchet_sdk.runnables.workflow import BaseWorkflow
from psycopg import sql

from karta_job_types import ExportJob
from karta_worker import gdal, layer_sql, messages
from karta_worker.db import Database
from karta_worker.jobs import JobNotRunning, JobRecord, safe_error
from karta_worker.rules import RuleError, RuleLayer, compile_rules
from karta_worker.storage import Storage
from karta_worker.tasks.vector_tile_build import unreadable_message
from karta_worker.waiting import WAIT_LIMIT

log = logging.getLogger(__name__)

TASK_NAME = "export"
EXPORTABLE_SOURCES = ("postgis_table", "upload")
# Hatchet's timeout is the export timeout; the tools stop a little earlier, so
# the task can still clean up and record the failure itself.
CLEANUP_MARGIN_SECONDS = 60

TIMEOUT_ENV = "KARTA_EXPORT_TIMEOUT_SECONDS"
CONCURRENCY_ENV = "KARTA_EXPORT_CONCURRENCY"
MAX_FEATURES_ENV = "KARTA_EXPORT_MAX_FEATURES"
MAX_BYTES_ENV = "KARTA_EXPORT_MAX_BYTES"

# A Shapefile's .shp and .dbf use 32-bit offsets.
SHAPEFILE_PART_LIMIT = 2 * 1024**3

# Progress: the count, then writing, then the upload.
COUNTED = 0.10
WRITTEN = 0.85


@dataclass(frozen=True, slots=True)
class Format:
    driver: str
    extension: str
    content_type: str


FORMATS: dict[str, Format] = {
    "gpkg": Format("GPKG", "gpkg", "application/geopackage+sqlite3"),
    "geojson": Format("GeoJSON", "geojson", "application/geo+json"),
    "csv": Format("CSV", "csv", "text/csv"),
    "shapefile": Format("ESRI Shapefile", "zip", "application/zip"),
    "flatgeobuf": Format("FlatGeobuf", "fgb", "application/flatgeobuf"),
    "kml": Format("KML", "kml", "application/vnd.google-earth.kml+xml"),
}
WGS84_ONLY = frozenset({"geojson", "kml"})

# OGR names of the geometry types a layer may declare (D-018's registry values,
# upper-cased, without Z or M: geometries are written 2D).
SPECIFIC_TYPES = frozenset(
    {"POINT", "MULTIPOINT", "LINESTRING", "MULTILINESTRING", "POLYGON", "MULTIPOLYGON"}
)
# Shapefile parts for a generic geometry column: suffix -> GeometryType() values.
FAMILIES: dict[str, tuple[str, ...]] = {
    "points": ("POINT", "MULTIPOINT", "POINTM", "MULTIPOINTM"),
    "lines": ("LINESTRING", "MULTILINESTRING", "LINESTRINGM", "MULTILINESTRINGM"),
    "polygons": ("POLYGON", "MULTIPOLYGON", "POLYGONM", "MULTIPOLYGONM"),
}

_CRS = re.compile(r"^EPSG:(\d{1,9})$")


NOT_MADE = messages.internal_error("The export could not be made.", messages.NEW_EXPORT)
TOO_SLOW = (
    "The export took too long and was stopped. Export a smaller area or add a filter, or "
    f"{messages.more_time(TIMEOUT_ENV)}."
)


class ExportError(Exception):
    """A failure with a message for people (stored in jobs.error)."""


class Stopped(Exception):
    """The job was cancelled in the app, or the task runner stopped the task."""


# --- Settings ------------------------------------------------------------------------


def _int_setting(env: Mapping[str, str], name: str, default: int, low: int) -> int:
    value = env.get(name, "").strip()
    try:
        number = int(value) if value else default
    except ValueError as e:
        raise ValueError(f"{name} must be a whole number") from e
    if number < low:
        raise ValueError(f"{name} must be at least {low}")
    return number


@dataclass(frozen=True, slots=True)
class ExportSettings:
    timeout_seconds: int = 3600
    concurrency: int = 2
    max_features: int = 1_000_000
    max_bytes: int = 2 * 1024**3

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> ExportSettings:
        env = os.environ if env is None else env
        return cls(
            timeout_seconds=_int_setting(env, TIMEOUT_ENV, 3600, 60),
            concurrency=_int_setting(env, CONCURRENCY_ENV, 2, 1),
            max_features=_int_setting(env, MAX_FEATURES_ENV, 1_000_000, 1),
            max_bytes=_int_setting(env, MAX_BYTES_ENV, 2 * 1024**3, 1),
        )


# --- Pure helpers --------------------------------------------------------------------


def parse_crs(crs: str) -> int:
    """``EPSG:<code>`` -> the code."""
    match = _CRS.match(str(crs).strip())
    if not match:
        raise ExportError(f"The coordinate system “{crs}” is not an EPSG code.")
    return int(match.group(1))


def specific_type(geometry_type: str | None) -> str | None:
    """The layer's OGR geometry type when it names one kind (``Point``), else None."""
    t = (geometry_type or "").strip().upper()
    for suffix in ("ZM", "Z", "M"):
        if t.endswith(suffix) and t[: -len(suffix)] in SPECIFIC_TYPES:
            t = t[: -len(suffix)]
            break
    return t if t in SPECIFIC_TYPES else None


def feature_id(layer: Mapping[str, Any]) -> str | None:
    """The feature id column (D-089): the chosen column, else the primary key."""
    return layer.get("feature_id_column") or layer.get("primary_key") or None


def export_columns(
    layer: Mapping[str, Any], requested: Sequence[str] | None
) -> tuple[list[dict[str, Any]], list[str]]:
    """The registered attributes to write, in registry order, and extra id columns.

    The feature id is always written under its own name: added to the
    attributes when it is registered, else read as an extra column.
    """
    registered = [dict(a) for a in layer.get("attributes") or []]
    names = {str(a["name"]) for a in registered}
    if requested is not None:
        unknown = [n for n in requested if n not in names]
        if unknown:
            raise ExportError(f"The attribute “{unknown[0]}” is no longer registered on the layer.")
    fid = feature_id(layer)
    wanted = set(requested) if requested is not None else names
    if fid in names:
        wanted.add(fid)
    attributes = [a for a in registered if a["name"] in wanted]
    extra = [fid] if fid and fid not in names else []
    return attributes, extra


def gpkg_description(layer: Mapping[str, Any]) -> str:
    description = str(layer.get("description") or "").strip()
    attribution = str(layer.get("attribution") or "").strip()
    if attribution:
        line = f"Attribution: {attribution}"
        description = f"{description}\n\n{line}" if description else line
    return description


# Linux refuses one argument over 128 KiB; a longer statement goes in a file.
MAX_STATEMENT_ARGUMENT = 100_000
_QUOTED = re.compile(
    r"""(?P<escaped>\bE'(?:[^'\\]|\\.|'')*')|(?P<text>'(?:[^']|'')*')|(?P<name>"(?:[^"]|"")*")""",
    re.DOTALL,
)


def one_line(statement: str) -> str:
    """The same statement without a line break, inside a constant or out.

    ogr2ogr turns the line breaks of a statement read from a file into spaces,
    which would change a rule's constant and so the rows it lets out.
    """

    def quoted(match: re.Match[str]) -> str:
        token = match[0]
        if "\n" not in token and "\r" not in token:
            return token
        if match["name"]:
            raise ExportError("A table or column name has a line break; it cannot be exported.")
        if match["text"]:
            token = "E" + token.replace("\\", "\\\\")
        return token.replace("\n", "\\n").replace("\r", "\\r")

    out: list[str] = []
    end = 0
    for match in _QUOTED.finditer(statement):
        out += [re.sub(r"[\r\n]", " ", statement[end : match.start()]), quoted(match)]
        end = match.end()
    out.append(re.sub(r"[\r\n]", " ", statement[end:]))
    return "".join(out)


def sql_argument(statement: str, folder: Path) -> str:
    """``-sql``'s value: the statement, or ``@file`` when it is too long for an argument.

    The union of several teams' rules, each with a large area, can be (D-166).
    """
    if len(statement.encode()) <= MAX_STATEMENT_ARGUMENT:
        return statement
    path = folder / "statement.sql"
    path.write_text(one_line(statement), encoding="utf-8")
    return f"@{path}"


def ogr2ogr_args(
    fmt: str,
    *,
    conninfo: str,
    statement: str,
    out: Path,
    layer_name: str,
    srid: int,
    layer: Mapping[str, Any],
    nlt: str | None = None,
    spatial_index: bool = True,
) -> list[str]:
    """``ogr2ogr`` from PostgreSQL to one export format. No shell: one argument each.

    ``spatial_index=False`` is for a FlatGeobuf with rows without geometry,
    which its spatial index cannot hold.
    """
    spec = FORMATS[fmt]
    args = [
        "ogr2ogr",
        "-if",
        "PostgreSQL",
        "-f",
        spec.driver,
        str(out),
        f"PG:{conninfo}",
        "-sql",
        statement,
        "-nln",
        layer_name,
        "-a_srs",
        f"EPSG:{srid}",
        "-progress",
    ]
    geometry = specific_type(layer.get("geometry_type"))
    if nlt is None and fmt in ("gpkg", "flatgeobuf", "shapefile"):
        nlt = geometry
    if nlt:
        args += ["-nlt", nlt]
    match fmt:
        case "gpkg":
            args += ["-lco", f"IDENTIFIER={layer.get('title') or layer_name}"]
            description = gpkg_description(layer)
            if description:
                args += ["-lco", f"DESCRIPTION={description}"]
        case "geojson":
            # Text that looks like JSON stays a string, as in tiles and builds.
            args += ["-lco", "RFC7946=YES", "-lco", "AUTODETECT_JSON_STRINGS=NO"]
        case "csv":
            as_xy = geometry == "POINT"
            args += ["-lco", f"GEOMETRY={'AS_XY' if as_xy else 'AS_WKT'}"]
        case "shapefile":
            args += ["-lco", "ENCODING=UTF-8"]
        case "flatgeobuf" if not spatial_index:
            args += ["-lco", "SPATIAL_INDEX=NO"]
    return args


def family_sql(geometry: sql.Composable) -> sql.Composed:
    """``CASE`` naming a row's Shapefile part: points, lines, polygons, other (or null)."""
    whens = [
        sql.SQL("WHEN GeometryType({}) IN ({}) THEN {}").format(
            geometry,
            sql.SQL(", ").join(sql.Literal(t) for t in types),
            sql.Literal(family),
        )
        for family, types in FAMILIES.items()
    ]
    return sql.SQL("CASE WHEN {} IS NULL THEN NULL {} ELSE 'other' END").format(
        geometry, sql.SQL(" ").join(whens)
    )


def zip_folder(folder: Path, out: Path) -> None:
    """Zip a Shapefile folder (deflate); the files sit at the archive's root."""
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as z:
        for path in sorted(folder.iterdir()):
            if path.is_file():
                z.write(path, arcname=path.name)


def check_shapefile_sizes(folder: Path) -> None:
    for path in folder.iterdir():
        if path.suffix.lower() in (".shp", ".dbf") and path.stat().st_size > SHAPEFILE_PART_LIMIT:
            raise ExportError(
                "The Shapefile would be larger than 2 GB, which the format cannot hold. "
                "Choose GeoPackage or FlatGeobuf, or narrow the export."
            )


def _size(n: int) -> str:
    """Bytes in plain words: ``512 bytes``, ``3.4 MB``."""
    if n < 1024:
        return f"{n} bytes"
    value = float(n)
    for unit in ("KB", "MB", "GB"):
        value /= 1024
        if value < 1024 or unit == "GB":
            break
    return f"{value:.1f} {unit}"


# --- The task ------------------------------------------------------------------------


@dataclass(slots=True)
class ExportDeps:
    db: Database
    storage: Storage
    settings: ExportSettings = field(default_factory=ExportSettings)
    environ: dict[str, str] = field(default_factory=lambda: dict(os.environ))
    tmp_root: str | None = None

    @classmethod
    def from_env(cls) -> ExportDeps:
        return cls(
            db=Database.from_env(),
            storage=Storage.from_env(),
            settings=ExportSettings.from_env(),
        )


EXPORT_SQL = """
SELECT id, layer_id, job_id, format, crs, attributes, storage_key, filename
FROM karta.exports WHERE id = %s
"""
LAYER_SQL = """
SELECT id, slug, kind, source_type, source_schema, source_table, geometry_column,
       geometry_type, srid, primary_key, feature_id_column, attributes, title,
       description, attribution
FROM karta.layers WHERE id = %s
"""
SRS_SQL = "SELECT 1 FROM spatial_ref_sys WHERE srid = %s AND upper(auth_name) = 'EPSG'"


@dataclass(slots=True)
class _Part:
    name: str
    where: list[sql.Composable]
    nlt: str | None = None


class _Export:
    def __init__(
        self,
        payload: ExportJob,
        deps: ExportDeps,
        stop: Callable[[], bool],
        run_id: str | None = None,
    ) -> None:
        self.payload = payload
        self.deps = deps
        self.db = deps.db
        self.job_id = str(payload.job_id)
        self.export_id = str(payload.export_id)
        self.job = JobRecord(payload.job_id, lambda: deps.db.connect())
        self.hatchet_stop = stop
        self.run_id = run_id
        self.deadline = time.monotonic() + max(
            30.0, deps.settings.timeout_seconds - CLEANUP_MARGIN_SECONDS
        )
        self.key: str | None = None
        self.uploaded = False
        self.layer_id: str | None = None

    def should_stop(self) -> bool:
        return self.hatchet_stop() or self.job.cancelled

    def check_stop(self) -> None:
        if self.should_stop() or not self.job.heartbeat():
            raise Stopped

    def remaining(self) -> float:
        left = self.deadline - time.monotonic()
        if left <= 0:
            raise ExportError(TOO_SLOW)
        return left

    def run(self) -> dict[str, Any]:
        if self.job.start(self.run_id) is None:
            log.info("job %s is not queued or running; nothing to do", self.job_id)
            return {"status": "skipped"}
        tmp = Path(tempfile.mkdtemp(prefix="karta-export-", dir=self.deps.tmp_root))
        try:
            return self._run(tmp)
        except Stopped, JobNotRunning:
            return self._stopped()
        except ExportError as e:
            self._discard()
            self.job.fail(str(e))
            raise
        except Exception as e:
            log.exception("export %s failed", self.job_id)
            self._discard()
            self.job.fail(NOT_MADE)
            raise ExportError("internal error") from e
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def _run(self, tmp: Path) -> dict[str, Any]:
        export, layer = self._load()
        fmt = str(export["format"])
        if fmt not in FORMATS:
            raise ExportError(f"The format “{fmt}” cannot be exported.")
        srid = parse_crs(export["crs"])
        if fmt in WGS84_ONLY and srid != 4326:
            raise ExportError("GeoJSON and KML exports are always in EPSG:4326.")
        attributes, extra = export_columns(layer, export["attributes"])
        try:
            where = compile_rules(
                list(self.payload.rules),
                RuleLayer(layer["attributes"] or [], layer["geometry_column"], layer["srid"]),
            )
        except RuleError as e:
            raise ExportError(str(e)) from e
        conditions = [where] if where is not None else []
        geometry_alias = str(layer["geometry_column"])
        if geometry_alias in {a["name"] for a in attributes} | set(extra):
            geometry_alias = "geometry"
        try:
            statement = layer_sql.select_sql(
                layer,
                attributes=attributes,
                srid=srid,
                extra_columns=extra,
                geometry_alias=geometry_alias,
                where=conditions,
            )
        except layer_sql.LayerSqlError as e:
            raise ExportError(str(e)) from e

        self._check_readable(layer, statement)
        self._check_srid(srid)
        features, without_geometry = self._count(layer, conditions)
        limit = self.deps.settings.max_features
        if features > limit:
            raise ExportError(
                f"The export has {features:,} features; the limit is {limit:,}. "
                "Narrow it with an area or filters."
            )
        self.job.progress(COUNTED, force=True)
        self.check_stop()

        out = tmp / str(export["filename"])
        slug = str(layer["slug"])
        if fmt == "shapefile":
            folder = tmp / "shapefile"
            folder.mkdir()
            parts = self._shapefile_parts(layer, slug, conditions)
            for i, part in enumerate(parts):
                part_statement = layer_sql.select_sql(
                    layer,
                    attributes=attributes,
                    srid=srid,
                    extra_columns=extra,
                    geometry_alias=geometry_alias,
                    where=[*conditions, *part.where],
                )
                start = COUNTED + (WRITTEN - COUNTED) * i / len(parts)
                end = COUNTED + (WRITTEN - COUNTED) * (i + 1) / len(parts)
                self._ogr2ogr(
                    fmt, layer, part_statement, folder, part.name, srid, start, end, part.nlt
                )
            check_shapefile_sizes(folder)
            zip_folder(folder, out)
            shutil.rmtree(folder, ignore_errors=True)
        else:
            self._ogr2ogr(
                fmt,
                layer,
                statement,
                out,
                slug,
                srid,
                COUNTED,
                WRITTEN,
                spatial_index=without_geometry == 0,
            )
        size = out.stat().st_size
        if size > self.deps.settings.max_bytes:
            raise ExportError(
                f"The export file is {_size(size)}; the limit is "
                f"{_size(self.deps.settings.max_bytes)}. Narrow it with an area or filters."
            )
        self.job.progress(WRITTEN, force=True)
        self.check_stop()

        self.key = str(export["storage_key"])
        self.uploaded = True  # before the call: a partial multipart upload is discarded too
        self.deps.storage.put_file(self.key, out, FORMATS[fmt].content_type)
        self.check_stop()

        result = {
            "export_id": self.export_id,
            "size_bytes": size,
            "feature_count": features,
            "format": fmt,
            "crs": f"EPSG:{srid}",
        }
        self._complete(size, features, result)
        log.info(
            "job %s: exported %s (%d features, %d bytes)", self.job_id, self.key, features, size
        )
        return result

    # --- Steps ---

    def _load(self) -> tuple[dict[str, Any], dict[str, Any]]:
        with self.db.connect() as conn:
            export = conn.execute(EXPORT_SQL, (self.export_id,)).fetchone()
            if export is None:
                raise ExportError("The export no longer exists.")
            if export["job_id"] is not None and str(export["job_id"]) != self.job_id:
                raise ExportError("The export belongs to another job.")
            if export["layer_id"] is None:
                raise ExportError("The layer no longer exists.")
            layer = conn.execute(LAYER_SQL, (str(export["layer_id"]),)).fetchone()
        if layer is None:
            raise ExportError("The layer no longer exists.")
        if layer["kind"] != "vector" or layer["source_type"] not in EXPORTABLE_SOURCES:
            raise ExportError("Only vector layers from a table or an upload can be exported.")
        self.layer_id = str(layer["id"])
        return dict(export), dict(layer)

    def _check_readable(self, layer: Mapping[str, Any], statement: sql.Composable) -> None:
        """Fail early, with the grant message, when the worker cannot read the table."""
        schema, table = layer["source_schema"], layer["source_table"]
        probe = sql.SQL("SELECT * FROM ({}) q LIMIT 0").format(statement)
        try:
            with self.db.connect() as conn:
                conn.execute(probe)
        except psycopg.errors.InsufficientPrivilege as e:
            raise ExportError(unreadable_message(schema, table)) from e
        except psycopg.errors.UndefinedTable as e:
            log.warning("job %s: the table %s.%s is gone", self.job_id, schema, table)
            raise ExportError(messages.TABLE_GONE) from e
        except psycopg.errors.UndefinedColumn as e:
            log.warning("job %s: %s.%s has lost a column", self.job_id, schema, table)
            raise ExportError(messages.COLUMN_GONE) from e

    def _check_srid(self, srid: int) -> None:
        with self.db.connect() as conn:
            if conn.execute(SRS_SQL, (srid,)).fetchone() is None:
                raise ExportError(f"The coordinate system EPSG:{srid} is not known to PostGIS.")

    def _from_where(
        self, layer: Mapping[str, Any], conditions: Sequence[sql.Composable]
    ) -> sql.Composed:
        statement = sql.SQL("FROM {} t").format(
            sql.Identifier(layer["source_schema"], layer["source_table"])
        )
        if conditions:
            statement = sql.SQL("{} WHERE {}").format(statement, sql.SQL(" AND ").join(conditions))
        return statement

    def _count(
        self, layer: Mapping[str, Any], conditions: Sequence[sql.Composable]
    ) -> tuple[int, int]:
        """The rows to export, and how many of them have no (or an empty) geometry."""
        geometry = sql.SQL("t.{}").format(sql.Identifier(layer["geometry_column"]))
        statement = sql.SQL(
            "SELECT count(*) AS n, count(*) FILTER (WHERE {} IS NULL OR ST_IsEmpty({})) AS empty {}"
        ).format(geometry, geometry, self._from_where(layer, conditions))
        try:
            with self.db.connect(load=True) as conn:
                row = conn.execute(statement).fetchone()
                return int(row["n"]), int(row["empty"])
        except psycopg.errors.QueryCanceled as e:
            raise ExportError(
                "Counting the features took too long. Export a smaller area, or add a filter."
            ) from e

    def _shapefile_parts(
        self, layer: Mapping[str, Any], slug: str, conditions: Sequence[sql.Composable]
    ) -> list[_Part]:
        """One part for a specific geometry type; one per family present for a generic one."""
        if specific_type(layer.get("geometry_type")) is not None:
            return [_Part(slug, [])]
        geometry = sql.SQL("t.{}").format(sql.Identifier(layer["geometry_column"]))
        family = family_sql(geometry)
        statement = sql.SQL(
            "SELECT {} AS family, bool_or(GeometryType({}) LIKE 'MULTI%') AS multi {} GROUP BY 1"
        ).format(family, geometry, self._from_where(layer, conditions))
        try:
            with self.db.connect(load=True) as conn:
                rows = conn.execute(statement).fetchall()
        except psycopg.errors.QueryCanceled as e:
            raise ExportError(
                "Looking through the layer took too long. Choose GeoPackage instead of Shapefile, "
                "or export a smaller area."
            ) from e
        found = {r["family"]: bool(r["multi"]) for r in rows}
        if "other" in found:
            raise ExportError(
                "The layer has geometry collections or curves, which a Shapefile cannot hold. "
                "Choose another format."
            )
        parts = [
            _Part(
                f"{slug}_{name}",
                [sql.SQL("{} = {}").format(family, sql.Literal(name))],
                "PROMOTE_TO_MULTI" if found[name] else None,
            )
            for name in FAMILIES
            if name in found
        ]
        if not parts:  # nothing but rows without geometry, or no rows at all
            return [_Part(slug, [])]
        if None in found:
            # Rows without geometry go with the first part; a Shapefile holds null shapes.
            first = parts[0]
            first.where = [
                sql.SQL("({} OR {} IS NULL)").format(first.where[0], geometry),
            ]
        return parts

    def _ogr2ogr(
        self,
        fmt: str,
        layer: Mapping[str, Any],
        statement: sql.Composable,
        out: Path,
        layer_name: str,
        srid: int,
        start: float,
        end: float,
        nlt: str | None = None,
        *,
        spatial_index: bool = True,
    ) -> None:
        conninfo, pg_env = self.db.libpq_for_tools()
        env = gdal.tool_environment(None, layer_sql.utc_pgoptions(pg_env), base=self.deps.environ)
        args = ogr2ogr_args(
            fmt,
            conninfo=conninfo,
            # Beside the output, never in a Shapefile's folder, which is zipped.
            statement=sql_argument(statement.as_string(), out.parent),
            out=out,
            layer_name=layer_name,
            srid=srid,
            layer=layer,
            nlt=nlt,
            spatial_index=spatial_index,
        )

        def on_progress(value: float) -> None:
            self.job.progress(start + (end - start) * value)

        try:
            gdal.run_tool(
                args,
                env=env,
                timeout=self.remaining(),
                on_progress=on_progress,
                should_stop=lambda: self.should_stop() or not self.job.heartbeat(),
            )
        except gdal.ToolFailed as e:
            stderr = e.result.stderr.lower()
            if "permission denied" in stderr:
                raise ExportError(
                    unreadable_message(layer["source_schema"], layer["source_table"])
                ) from e
            if "srs" in stderr and ("failed" in stderr or "unknown" in stderr):
                raise ExportError(f"The coordinate system EPSG:{srid} is not known to GDAL.") from e
            log.warning(
                "job %s: ogr2ogr: %s", self.job_id, safe_error(e.result.stderr[-2000:], 2000)
            )
            raise ExportError(NOT_MADE) from e
        except gdal.ToolTimeout as e:
            raise ExportError(TOO_SLOW) from e
        except gdal.ToolCancelled as e:
            raise Stopped from e

    def _complete(self, size: int, features: int, result: dict[str, Any]) -> None:
        with self.db.transaction() as conn:
            row = conn.execute(
                "SELECT id FROM karta.exports WHERE id = %s FOR UPDATE", (self.export_id,)
            ).fetchone()
            if row is None:
                raise ExportError("The export was deleted while it was being made.")
            conn.execute(
                "UPDATE karta.exports SET size_bytes = %s, feature_count = %s WHERE id = %s",
                (size, features, self.export_id),
            )
            self.job.complete(conn, result, self.layer_id)
        self.uploaded = False  # it belongs to the export now

    # --- Endings ---

    def _discard(self) -> None:
        """Delete the uploaded file of an export that did not complete (best effort)."""
        if not self.uploaded or self.key is None:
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
        self.job.fail(messages.stopped(messages.NEW_EXPORT))
        return {"status": "stopped"}


def run(
    payload: ExportJob,
    *,
    run_id: str | None = None,
    stop: Callable[[], bool] = lambda: False,
    deps: ExportDeps | None = None,
) -> dict[str, Any]:
    """Run one export. Raises :class:`ExportError` after recording a failure."""
    return _Export(payload, deps or ExportDeps.from_env(), stop, run_id).run()


def register(hatchet: Hatchet, env: Mapping[str, str] | None = None) -> list[BaseWorkflow]:
    settings = ExportSettings.from_env(env)

    @hatchet.task(
        name=TASK_NAME,
        input_validator=ExportJob,
        execution_timeout=timedelta(seconds=settings.timeout_seconds),
        schedule_timeout=WAIT_LIMIT,
        retries=0,  # a new export is a new request (D-100)
        # At most KARTA_EXPORT_CONCURRENCY exports at once, over all users (D-100).
        concurrency=ConcurrencyStrategy(
            expression="'export'", max_runs=settings.concurrency, strategy="GROUP_ROUND_ROBIN"
        ),
    )
    def export(payload: ExportJob, ctx: Context) -> dict[str, Any]:
        return run(payload, run_id=ctx.workflow_run_id, stop=lambda: ctx.is_cancelled)

    return [export]


__all__ = [
    "FORMATS",
    "TASK_NAME",
    "ExportDeps",
    "ExportError",
    "ExportSettings",
    "export_columns",
    "family_sql",
    "ogr2ogr_args",
    "parse_crs",
    "register",
    "run",
    "specific_type",
    "zip_folder",
]
