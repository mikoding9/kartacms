"""vector_ingest: load an uploaded file into new tables in the data schema (D-048, D-059).

Flow (M2 contract):

1. Mark the job ``running`` (guarded); a cancelled or finished job returns at once.
2. Mark the upload ``processing``.
3. Drop tables an earlier attempt of the same job left behind.
4. Detect the vector tables with ``ogrinfo -json``, through ``/vsis3/`` (or
   ``/vsizip//vsis3/``), with only the allowed driver and the hardening in
   :mod:`karta_worker.gdal`.
5. Load each table with ``ogr2ogr`` into ``<data schema>.<clean name>_<12 hex>``.
6. One transaction (D-049): grants, ``karta.register_layer`` per table, upload
   ``done``, job ``succeeded``. If the job was cancelled meanwhile, it rolls back.

On failure or cancel the tables of this attempt are dropped, the job is marked
``failed`` (unless the app already cancelled it) and the upload ``failed``.

Re-ingest (``layer_id`` set, D-116, D-117): the layer must be an uploaded vector
layer. One table of the file is chosen (``source_table``, else the only one),
loaded into a new table beside the layer's, and swapped in by
``_complete_replace`` in one transaction: lock the layer, check the geometry
family and what depends on the old columns (row rules, the feature-id column,
the time attribute; refused unless ``allow_dropped_columns``), point the layer
at the new table with a new revision, retire the old table (dropped later by
``cleanup``), and for a published layer record a rebuild (D-118), enqueued
through :mod:`karta_worker.queue` after commit.

CSV, KML and KMZ (D-119): a CSV is read with fixed open options (coordinate
columns by name, WKT by name, types detected); its coordinate system is WGS84
unless the payload's ``source_srid`` names another, and with the default an
extent outside longitude and latitude is refused. After the load, rows without
geometry are deleted and counted (``skipped_features`` in the result), and a WKT
column gets the one type its rows have. A CSV that is not UTF-8 is loaded from a
UTF-8 copy in the worker's temporary files (:mod:`karta_worker.text_encoding`), and
``read_as`` in the result names the encoding when it was guessed. KML is loaded in 2D,
one table per folder; a KMZ is read through ``/vsizip/`` on its ``doc.kml``.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import tempfile
import time
import unicodedata
from collections.abc import Callable, Iterable, Iterator, Mapping
from dataclasses import dataclass, field
from datetime import timedelta
from pathlib import Path, PurePosixPath
from typing import Any

import psycopg
from hatchet_sdk import Context, Hatchet
from hatchet_sdk.runnables.workflow import BaseWorkflow
from psycopg import sql

from karta_job_types import VectorIngestJob
from karta_worker import (
    attachment_imports,
    attachments,
    gdal,
    grants,
    loads,
    messages,
    teams,
    text_encoding,
)
from karta_worker.brand import APP_NAME
from karta_worker.db import Database
from karta_worker.field_names import rule_attributes, style_columns
from karta_worker.jobs import JobNotRunning, JobRecord, safe_error
from karta_worker.plain_tables import why_not_plain
from karta_worker.queue import JobQueue, RunTask, hatchet_runner
from karta_worker.rebuild import record_rebuild
from karta_worker.rules import rule_problems
from karta_worker.storage import Storage
from karta_worker.styles import load_starting_styles
from karta_worker.untrusted_zip import Member, ZipRefused, list_members
from karta_worker.waiting import LOAD_WAIT_LIMIT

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
    ".csv": "CSV",
    ".kml": "KML",
    ".kmz": "KML",  # through /vsizip/, on its doc.kml (D-119)
}
FORMAT_NAMES: dict[str, str] = {
    "GPKG": "GeoPackage",
    "GeoJSON": "GeoJSON",
    "FlatGeobuf": "FlatGeobuf",
    "ESRI Shapefile": "Shapefile",
    "CSV": "CSV",
    "KML": "KML",
}
UNSUPPORTED_FORMAT = (
    f"{APP_NAME} cannot load this kind of file. Upload a GeoPackage (.gpkg), GeoJSON "
    "(.geojson, .json), FlatGeobuf (.fgb), a zipped Shapefile (.zip), a CSV file (.csv) "
    "or a KML file (.kml, .kmz)."
)

# Input open options for CSV (D-119), on ogrinfo and ogr2ogr alike: coordinate
# columns found without case and not kept, types detected, empty text is null.
CSV_OPEN_OPTIONS = (
    "X_POSSIBLE_NAMES=lon*,lng,long*,x,easting",
    "Y_POSSIBLE_NAMES=lat*,y,northing",
    "GEOM_POSSIBLE_NAMES=wkt,geom*,the_geom",
    "KEEP_GEOM_COLUMNS=NO",
    "AUTODETECT_TYPE=YES",
    "EMPTY_STRING_AS_NULL=YES",
)
CSV_NO_COORDINATES = (
    'No coordinate columns were found in "{file}". Name them lat and lon (or '
    "latitude/longitude, x/y, easting/northing), or put WKT geometries in a column named wkt."
)
CSV_PROJECTED = (
    "The coordinates look projected, not longitude and latitude. Upload the file again and "
    "choose its coordinate system."
)
CSV_NO_ROWS = (
    "No row of the file has coordinates. Check its coordinate columns, then upload it again."
)
TOO_SLOW = (
    "Loading took too long and was stopped. Split the file into smaller ones, or "
    f"{messages.more_time('KARTA_INGEST_TIMEOUT_SECONDS')}."
)
READ_TOO_SLOW = (
    "Reading the file took too long and was stopped. Retry the job. If that takes too long "
    "again, split the file into smaller ones."
)
UNPACKS_TOO_LARGE = (
    f"Unpacked, this file is larger than {APP_NAME} accepts "
    f"({messages.size_text(MAX_UNZIPPED_BYTES)}). Split the data into smaller files."
)
KMZ_NO_DOCUMENT = "The KMZ file has no KML document (doc.kml) in it."
NOT_UTF8 = "The file is not UTF-8 text. Save it as UTF-8 (in Excel: CSV UTF-8) and upload it again."
# PostgreSQL's refusal of bad text, and GDAL's PostgreSQL driver's (it checks first).
_NOT_UTF8 = re.compile(r'invalid byte sequence for encoding "UTF8"|Non UTF-8 content found', re.I)

# Progress: detecting layers, then loading (by feature count), then completing.
PROBE_DONE = 0.05
LOAD_DONE = 0.95


class IngestError(Exception):
    """A failure with a message for people (stored in jobs.error and uploads.error)."""


class Stopped(Exception):
    """The job was cancelled in the app, or the task runner stopped the task."""


# --- Names and titles ----------------------------------------------------------------


def clean_name(text: str) -> str:
    """A table-name base: lower-case ``[a-z0-9_]``, starts with a letter, at most 50 chars."""
    text = unicodedata.normalize("NFKD", text)
    text = "".join(c for c in text if not unicodedata.combining(c)).lower()
    text = re.sub(r"[^a-z0-9]+", "_", text).strip("_")
    if not text:
        text = "layer"
    elif not text[0].isalpha():
        text = f"layer_{text}"
    # 50 + "_" + 12 hex = 63, PostgreSQL's identifier limit.
    return text[:50].rstrip("_")


def readable_title(text: str) -> str:
    """``country_borders-2024`` -> ``Country borders 2024``."""
    words = " ".join(re.sub(r"[_-]+", " ", text).split())
    if not words:
        return "Layer"
    return words[0].upper() + words[1:]


def table_suffix(job_id: str, index: int, attempt: int = 0) -> str:
    """12 hex characters, the same for every retry of the job (contract).

    Long enough that the name of a dropped table never comes back: the edit
    history knows the data an edit was made in by its table's name (D-181). A
    name from before, with 4, can't come back either: its fifth character from
    the end is ``_``, which no hex suffix has there.
    """
    key = f"{job_id}/{index}" if attempt == 0 else f"{job_id}/{index}/{attempt}"
    return hashlib.sha256(key.encode()).hexdigest()[:12]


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


def _safe_members(names: Iterable[str]) -> list[str]:
    """Member names that cannot escape the zip, without macOS resource files."""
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
    return usable


def kmz_document(names: list[str]) -> str:
    """The KML document of a KMZ: ``doc.kml`` at the root, else its only ``.kml`` there."""
    root = [n for n in _safe_members(names) if "/" not in n and n.lower().endswith(".kml")]
    for name in root:
        if name.lower() == "doc.kml":
            return name
    if len(root) == 1:
        return root[0]
    raise IngestError(KMZ_NO_DOCUMENT)


def zip_shapefiles(names: list[str]) -> list[str]:
    """The ``.shp`` members of a zip that have their ``.shx`` and ``.dbf`` beside them.

    Member names that could escape the zip (``..``, absolute paths, backslashes,
    control characters) and macOS resource files are ignored.
    """
    usable = _safe_members(names)
    by_lower = {n.lower(): n for n in usable}
    found = []
    for name in usable:
        if not name.lower().endswith(".shp"):
            continue
        stem = name[:-4]
        if f"{stem}.shx".lower() in by_lower and f"{stem}.dbf".lower() in by_lower:
            found.append(name)
    return sorted(found)


def unreadable(driver: str) -> str:
    return (
        f"The file could not be read as {FORMAT_NAMES[driver]}. It may be damaged, or of "
        "another kind. Save it again, for example as GeoPackage, and upload that."
    )


def list_zip(storage: Storage, key: str) -> list[Member]:
    """The members of a zip in storage: reads only its directory, and not more than is sane."""
    try:
        return list_members(storage, key)
    except ZipRefused as e:
        raise IngestError(str(e)) from e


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
    skipped: int = 0
    """CSV: rows without coordinates, deleted after the load."""
    title: str = ""
    table: str = ""
    read_as: str | None = None
    """CSV: the encoding guessed for a file that is not UTF-8 (``windows-1252``)."""
    drop_defaults: bool = False
    """The table is made without the defaults of the file's columns."""


def flat_geometry_type(geometry_type: str) -> str:
    """The 2D type: ``PointZ`` -> ``Point``, ``LineString25D`` -> ``LineString``."""
    return re.sub(r"\s*(?:ZM|Z|M|25D)$", "", geometry_type) or geometry_type


def looks_projected(extent: Any) -> bool:
    """An extent ``[minx, miny, maxx, maxy]`` outside longitude and latitude ranges."""
    if not isinstance(extent, list) or len(extent) != 4:
        return False
    try:
        minx, miny, maxx, maxy = (float(v) for v in extent)
    except TypeError, ValueError:
        return False
    return (
        min(minx, maxx) < -180
        or max(minx, maxx) > 180
        or min(miny, maxy) < -90
        or (max(miny, maxy) > 90)
    )


def plan_layers(
    info: dict[str, Any],
    *,
    source: str,
    driver: str,
    filename: str = "",
    csv_srs: str | None = None,
) -> list[LayerPlan]:
    """The layers with geometry in an ``ogrinfo -json`` report, checked (D-059, D-119).

    ``csv_srs`` is the coordinate system the uploader chose for a CSV file
    (``EPSG:3857``); without it a CSV is longitude and latitude.
    """
    if info.get("driverShortName") != driver:
        raise IngestError(f"The file is not a {FORMAT_NAMES.get(driver, driver)} file.")
    plans = []
    for layer in info.get("layers") or []:
        name = str(layer.get("name") or "")
        fields = layer.get("geometryFields") or []
        if not fields:
            if driver == "CSV":
                raise IngestError(CSV_NO_COORDINATES.format(file=filename or name))
            continue  # an attribute table without geometry cannot be a layer
        geom = fields[0]
        crs = geom.get("coordinateSystem")
        assign = None
        if not crs or not (crs.get("wkt") or crs.get("projjson")):
            if driver == "CSV":
                if csv_srs is None and looks_projected(geom.get("extent")):
                    raise IngestError(CSV_PROJECTED)
                assign = csv_srs or "EPSG:4326"
            elif driver == "GeoJSON":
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
        geometry_type = str(geom.get("type") or "Unknown")
        if driver == "KML":
            geometry_type = flat_geometry_type(geometry_type)  # loaded with -dim XY
        plans.append(
            LayerPlan(
                source=source,
                source_layer=None if driver == "ESRI Shapefile" else name,
                driver=driver,
                name=name,
                geometry_type=geometry_type,
                feature_count=count if isinstance(count, int) and count >= 0 else None,
                assign_srs=assign,
                drop_defaults=boolean_default(layer),
            )
        )
    return plans


def boolean_default(layer: Mapping[str, Any]) -> bool:
    """Whether a true/false column has a default. GDAL writes it as the file has it, and
    PostgreSQL refuses ``BOOLEAN DEFAULT 1``. The rows have their values without it."""
    return any(
        field.get("subType") == "Boolean" and field.get("defaultValue") is not None
        for field in layer.get("fields") or []
    )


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


def generic_geometry(geometry_type: str) -> bool:
    """A type that names no family (``Unknown (any)``, ``Geometry``): a CSV's WKT column."""
    return re.search(r"point|line|polygon", geometry_type, re.I) is None


# GeometryType() values -> the multi type of their family.
_NARROW = {
    "POINT": "MultiPoint",
    "MULTIPOINT": "MultiPoint",
    "LINESTRING": "MultiLineString",
    "MULTILINESTRING": "MultiLineString",
    "POLYGON": "MultiPolygon",
    "MULTIPOLYGON": "MultiPolygon",
}


def narrowed_type(found: Iterable[str]) -> str | None:
    """The column type for the geometry types a generic column holds, or None (mixed).

    Points stay ``Point`` unless some are multi; lines and polygons become multi,
    as ``PROMOTE_TO_MULTI`` makes them for other files.
    """
    found = {t.upper() for t in found}
    kinds = {_NARROW.get(t) for t in found}
    if len(kinds) != 1 or None in kinds:
        return None
    (multi,) = kinds
    return "Point" if found == {"POINT"} else multi


# --- Re-ingest (D-117) ------------------------------------------------------------------

REPLACE_HINT = "To go ahead, replace again and allow removing what no longer fits."
# karta.style_family -> plain words (singular, plural).
_FAMILY_WORDS = {
    "point": ("point", "points"),
    "line": ("line", "lines"),
    "polygon": ("polygon", "polygons"),
    "geometry": ("mixed", "mixed geometries"),
}


def choose_plan(plans: list[LayerPlan], source_table: str | None) -> LayerPlan:
    """The one table of the file a re-ingest loads (D-117).

    ``source_table`` names it (exact first, then ignoring case); without it the
    file must hold one table.
    """
    names = ", ".join(p.name for p in plans)
    if source_table is not None:
        for plan in plans:
            if plan.name == source_table:
                return plan
        folded = [p for p in plans if p.name.casefold() == source_table.casefold()]
        if len(folded) == 1:
            return folded[0]
        raise IngestError(f'The file has no table named "{source_table}". It holds: {names}.')
    if len(plans) == 1:
        return plans[0]
    raise IngestError(f"The file holds several tables ({names}). Choose the one to load.")


def family_mismatch_message(new_family: str, old_family: str) -> str:
    new_one, _ = _FAMILY_WORDS.get(new_family, (new_family, new_family))
    old_one, old_many = _FAMILY_WORDS.get(old_family, (old_family, old_family))
    return (
        f"The new data has {new_one} geometries; this layer draws {old_many}. Upload a file "
        f"with {old_one} geometries, or add the file as a new layer."
    )


@dataclass(slots=True)
class Misfit:
    """What on a layer no longer fits its new columns (D-117)."""

    permissions: list[dict[str, Any]] = field(default_factory=list)
    """Permissions whose row rule no longer validates: ``id``, ``team_id``, ``action``."""
    missing: list[str] = field(default_factory=list)
    """Columns the layer still uses that the new data lacks."""
    feature_id_column: str | None = None
    """The feature-id column, when it is gone."""
    time_attribute: str | None = None
    """The time attribute, when it is gone."""

    def __bool__(self) -> bool:
        return bool(self.permissions or self.feature_id_column or self.time_attribute)

    @property
    def reset(self) -> list[str]:
        out = []
        if self.feature_id_column:
            out.append("feature_id_column")
        if self.time_attribute:
            out.append("time_attribute")
        return out


def check_fit(
    layer: Mapping[str, Any],
    permissions: Iterable[Mapping[str, Any]],
    attributes: list[dict[str, Any]],
) -> Misfit:
    """Row rules (any action), the feature-id column and the time attribute against new columns."""
    names = {str(a["name"]) for a in attributes}
    misfit = Misfit()
    missing: set[str] = set()
    for permission in permissions:
        rule = permission.get("row_filter")
        if rule is None:
            continue
        if rule_problems(rule, attributes):
            misfit.permissions.append(
                {
                    "id": str(permission["id"]),
                    "team_id": str(permission["team_id"]),
                    "action": str(permission["action"]),
                }
            )
            missing |= rule_attributes(rule) - names
    fid = layer.get("feature_id_column")
    if fid and fid != "karta_fid" and fid not in names:
        misfit.feature_id_column = str(fid)
        missing.add(str(fid))
    time_attribute = layer.get("time_attribute")
    if time_attribute and time_attribute not in names:
        misfit.time_attribute = str(time_attribute)
        missing.add(str(time_attribute))
    misfit.missing = sorted(missing)
    return misfit


ROW_RULES_KEPT = (
    "The new data lacks columns that a row rule on this layer uses. "
    "Only an admin can remove a row rule, so ask an admin to replace the data."
)


EMPTY_REFUSED = "The new file has no rows, but this layer's data has some, so the data was kept."


def attachments_message(count: int) -> str:
    """A replace nobody agreed to: attachments belong to the old data's features (D-186)."""
    has = "1 photo or file" if count == 1 else f"{count} photos and files"
    return (
        f"Features of this layer have {has}, which would be removed with the data, "
        "so the data was kept. To go ahead, replace again and agree to remove them."
    )


def misfit_message(misfit: Misfit) -> str:
    """One message for a refused replace: what is missing and what it affects."""
    parts = []
    if misfit.missing:
        listed = ", ".join(f'"{name}"' for name in misfit.missing)
        word = "column" if len(misfit.missing) == 1 else "columns"
        parts.append(f"The new data lacks the {word} {listed}, which this layer uses.")
    count = len(misfit.permissions)
    if count:
        parts.append(
            "1 row rule no longer fits." if count == 1 else f"{count} row rules no longer fit."
        )
    if misfit.feature_id_column:
        parts.append(f'The feature-id column "{misfit.feature_id_column}" is gone.')
    if misfit.time_attribute:
        parts.append(f'The time attribute "{misfit.time_attribute}" is gone.')
    parts.append(REPLACE_HINT)
    return " ".join(parts)


def style_warnings(
    styles: Iterable[Mapping[str, Any]], attributes: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Styles that read columns the new data lacks: ``style_id``, ``style_name``, ``columns``."""
    names = {str(a["name"]) for a in attributes}
    out = []
    for style in styles:
        gone = sorted(style_columns(style.get("spec")) - names)
        if gone:
            out.append(
                {"style_id": str(style["id"]), "style_name": str(style["name"]), "columns": gone}
            )
    return out


def column_changes(
    old: Iterable[Mapping[str, Any]], new: Iterable[Mapping[str, Any]]
) -> tuple[list[str], list[str]]:
    """(added, removed) column names, each in its table's order."""
    old_names = [str(a["name"]) for a in old]
    new_names = [str(a["name"]) for a in new]
    added = [n for n in new_names if n not in set(old_names)]
    removed = [n for n in old_names if n not in set(new_names)]
    return added, removed


# --- Tool arguments ---------------------------------------------------------------------


def open_option_args(driver: str) -> list[str]:
    """``-oo`` input open options for the driver (CSV only)."""
    if driver != "CSV":
        return []
    return [arg for option in CSV_OPEN_OPTIONS for arg in ("-oo", option)]


def ogrinfo_args(source: str, driver: str, config: dict[str, str]) -> list[str]:
    return [
        "ogrinfo",
        *gdal.config_args(config),
        "-if",
        driver,
        *open_option_args(driver),
        "-ro",
        "-json",
        "-so",
        "-nomd",
        source,
    ]


def source_layer_args(name: str) -> list[str]:
    """What tells ogr2ogr to read one layer of the source.

    The name comes from the file. ogr2ogr takes a word that starts with a dash as an
    option, and has no ``--`` to end them, so such a layer is named inside a query, which
    gives the same features, fields and geometry type.
    """
    if not name.startswith("-"):
        return [name]
    quoted = name.replace("\\", "\\\\").replace('"', '\\"')
    return ["-dialect", "OGRSQL", "-sql", f'SELECT * FROM "{quoted}"']  # noqa: S608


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
        *open_option_args(plan.driver),
        "-f",
        "PostgreSQL",
        pg,
        plan.source,
    ]
    if plan.source_layer is not None:
        args += source_layer_args(plan.source_layer)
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
        "SPATIAL_INDEX=NONE",  # made after the rows, in one go (_load)
        "-lco",
        f"DESCRIPTION={comment}",
        "-gt",
        "65536",
        "-progress",
    ]
    if plan.driver == "KML":
        args += ["-dim", "XY"]  # KML altitudes are dropped (D-119)
    # A CSV's WKT column has no type until loaded; it is narrowed afterwards.
    narrow_later = plan.driver == "CSV" and generic_geometry(plan.geometry_type)
    if promote_to_multi(plan.geometry_type) and not narrow_later:
        args += ["-nlt", "PROMOTE_TO_MULTI"]
    if plan.assign_srs:
        args += ["-a_srs", plan.assign_srs]
    if plan.drop_defaults:
        args.append("-unsetDefault")  # of all columns: GDAL can't leave out one
    return args


_GDAL_ERROR = re.compile(r"^ERROR \d+:\s*(.+)$", re.MULTILINE)
_REMOTE_PATH = re.compile(r"/vsi(?:zip|s3)/\S*")


def gdal_message(stderr: str, filename: str, local: str | None = None) -> str:
    """The first GDAL error line, without storage paths or the worker's own, for people."""
    match = _GDAL_ERROR.search(stderr)
    text = match.group(1) if match else (stderr.strip().splitlines() or [""])[-1]
    if local:
        text = text.replace(local, filename)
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
    queue: JobQueue | None = None
    """Enqueues the rebuild a re-ingest of a published layer records (D-118)."""
    tmp_root: str | None = None
    """Where the UTF-8 copy of a CSV in another encoding goes; the system's by default."""

    @classmethod
    def from_env(cls, run_task: RunTask | None = None) -> IngestDeps:
        db = Database.from_env()
        return cls(
            db=db,
            storage=Storage.from_env(),
            styles=load_starting_styles(),
            timeout_seconds=ingest_timeout_seconds(),
            queue=JobQueue(lambda: db.connect(), run_task),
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
        self,
        payload: VectorIngestJob,
        deps: IngestDeps,
        stop: Callable[[], bool],
        run_id: str | None = None,
    ) -> None:
        self.payload = payload
        self.deps = deps
        self.db = deps.db
        self.schema = deps.db.data_schema
        self.job_id = str(payload.job_id)
        self.upload_id = str(payload.upload_id)
        self.layer_id = str(payload.layer_id) if payload.layer_id is not None else None
        self.job = JobRecord(payload.job_id, lambda: deps.db.connect())
        self.hatchet_stop = stop
        self.run_id = run_id
        self.deadline = time.monotonic() + max(30.0, deps.timeout_seconds - CLEANUP_MARGIN_SECONDS)
        self.created: list[str] = []
        self.filename = ""
        self.key = ""
        self.tmp: Path | None = None
        """A directory of this run, for the UTF-8 copy of a CSV; removed at the end."""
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
            raise IngestError(TOO_SLOW)
        return min(left, cap) if cap else left

    def run(self) -> dict[str, Any]:
        if self.job.start(self.run_id) is None:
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
            self._failed(messages.internal_error("The file could not be loaded."))
            raise IngestError("internal error") from e
        finally:
            self._remove_tmp()
        return result

    def _remove_tmp(self) -> None:
        if self.tmp is not None:
            shutil.rmtree(self.tmp, ignore_errors=True)
            self.tmp = None

    def _run(self) -> dict[str, Any]:
        if self.layer_id is not None:
            with self.db.connect() as conn:
                self._check_layer(self._read_layer(conn))
        upload = self._claim_upload()
        self.filename = str(upload["filename"])
        key = self.key = str(upload["storage_key"])
        self.drop_leftovers()
        self.check_stop()

        plans = self._probe(key)
        if self.layer_id is not None:
            plans = [choose_plan(plans, self.payload.source_table)]
        self.job.progress(PROBE_DONE, force=True)
        self.check_stop()
        self._choose_tables(plans)
        self._load(plans)
        if self.layer_id is None:
            return self._complete(plans)
        result, rebuild = self._complete_replace(plans[0])
        if rebuild is not None:
            self._enqueue(rebuild)
        return result

    # --- Re-ingest (D-117) ---

    def _read_layer(self, conn: psycopg.Connection, *, lock: bool = False) -> dict[str, Any] | None:
        query = (
            "SELECT id, kind, source_type, source_schema, source_table, geometry_type, "
            "attributes, mode, current_build_id, feature_id_column, time_attribute "
            "FROM karta.layers WHERE id = %s"
        )
        return conn.execute(query + (" FOR UPDATE" if lock else ""), (self.layer_id,)).fetchone()

    def _check_layer(self, layer: Mapping[str, Any] | None) -> Mapping[str, Any]:
        if layer is None:
            raise IngestError("The layer no longer exists.")
        if (
            layer["kind"] != "vector"
            or layer["source_type"] != "upload"
            or layer["source_schema"] != self.schema
            or not layer["source_table"]
        ):
            raise IngestError("Only an uploaded vector layer can have its data replaced.")
        return layer

    def _reltuples(self, conn: psycopg.Connection, table: str) -> int | None:
        """The planner's row count after ANALYZE, or None when unknown."""
        row = conn.execute(
            "SELECT c.reltuples FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
            "WHERE n.nspname = %s AND c.relname = %s",
            (self.schema, table),
        ).fetchone()
        if row is None or row["reltuples"] is None or row["reltuples"] < 0:
            return None
        return int(row["reltuples"])

    def _has_rows(self, conn: psycopg.Connection, table: str) -> bool:
        query = sql.SQL("SELECT EXISTS (SELECT 1 FROM {}) AS found")
        row = conn.execute(query.format(sql.Identifier(self.schema, table))).fetchone()
        return bool(row["found"])

    def _notify(self, conn: psycopg.Connection, entity: str, entity_id: str, action: str) -> None:
        conn.execute(
            "SELECT pg_notify('karta_catalog', %s)",
            (json.dumps({"entity": entity, "id": entity_id, "action": action}),),
        )

    def _complete_replace(self, plan: LayerPlan) -> tuple[dict[str, Any], dict[str, Any] | None]:
        """Swap the new table in, in one transaction (D-117). Returns (result, rebuild job)."""
        layer_id = str(self.layer_id)
        table = plan.table
        rebuild: dict[str, Any] | None = None
        try:
            with self.db.transaction() as conn:
                layer = self._check_layer(self._read_layer(conn, lock=True))
                old_table = str(layer["source_table"])
                self._hold_table(conn, table)
                self._require_plain(conn, table)
                # Adding or restoring one takes the layer's lock too, so none is missed.
                attached = attachments.count_live(conn, layer_id)
                if attached and not self.payload.drop_attachments:
                    raise IngestError(attachments_message(attached))
                # Before the geometries are compared: an empty file has none.
                if (
                    self.payload.refuse_empty
                    and not self._has_rows(conn, table)
                    and self._has_rows(conn, old_table)
                ):
                    raise IngestError(EMPTY_REFUSED)
                if grants.app_role_exists(conn):  # D-050, D-127
                    grants.grant_table_for_editing(conn, self.schema, table)
                new = conn.execute(
                    "SELECT geometry_type, srid, attributes, extent "
                    "FROM karta.describe_source(%s, %s, 'geom')",
                    (self.schema, table),
                ).fetchone()
                attributes = list(new["attributes"] or [])
                families = conn.execute(
                    "SELECT karta.style_family(%s) AS old, karta.style_family(%s) AS new",
                    (layer["geometry_type"], new["geometry_type"]),
                ).fetchone()
                if families["old"] != families["new"]:
                    raise IngestError(family_mismatch_message(families["new"], families["old"]))

                permissions = conn.execute(
                    "SELECT id, team_id, action::text AS action, row_filter FROM karta.permissions "
                    "WHERE layer_id = %s AND row_filter IS NOT NULL ORDER BY created_at, id",
                    (layer_id,),
                ).fetchall()
                misfit = check_fit(layer, permissions, attributes)
                if misfit.permissions and self.payload.keep_row_rules:
                    raise IngestError(ROW_RULES_KEPT)
                if misfit and not self.payload.allow_dropped_columns:
                    raise IngestError(misfit_message(misfit))
                for permission in misfit.permissions:
                    # Export and write need read (D-099, D-125): they go with it (D-168).
                    conn.execute(
                        "DELETE FROM karta.permissions WHERE id = %s "
                        "OR (%s = 'read' AND layer_id = %s AND team_id = %s)",
                        (permission["id"], permission["action"], layer_id, permission["team_id"]),
                    )
                    self._notify(conn, "permission", permission["id"], "delete")

                styles = conn.execute(
                    "SELECT id, name, spec FROM karta.styles WHERE layer_id = %s "
                    "ORDER BY created_at, id",
                    (layer_id,),
                ).fetchall()
                warnings = style_warnings(styles, attributes)
                added, removed = column_changes(layer["attributes"] or [], attributes)
                features_before = self._reltuples(conn, old_table)
                features_after = self._reltuples(conn, table)

                conn.execute(
                    """
                    UPDATE karta.layers SET source_table = %s, attributes = %s::jsonb,
                      geometry_type = %s, srid = %s, extent = %s, upload_id = %s,
                      feature_id_column = CASE WHEN %s THEN NULL ELSE feature_id_column END,
                      time_attribute = CASE WHEN %s THEN NULL ELSE time_attribute END,
                      revision = revision + 1, updated_at = now()
                    WHERE id = %s
                    """,
                    (
                        table,
                        json.dumps(attributes),
                        new["geometry_type"],
                        new["srid"],
                        new["extent"],
                        self.upload_id,
                        misfit.feature_id_column is not None,
                        misfit.time_attribute is not None,
                        layer_id,
                    ),
                )
                attachments.delete_with_data(conn, layer_id, self.job_id)
                attachment_imports.end_by_replace(conn, layer_id)
                conn.execute(
                    "INSERT INTO karta.retired_tables (schema_name, table_name, layer_id, job_id) "
                    "VALUES (%s, %s, %s, %s) ON CONFLICT DO NOTHING",
                    (self.schema, old_table, layer_id, self.job_id),
                )
                updated = conn.execute(
                    "UPDATE karta.uploads SET status = 'done', error = NULL, updated_at = now() "
                    "WHERE id = %s AND status = 'processing'",
                    (self.upload_id,),
                ).rowcount
                if updated == 0:
                    raise IngestError(messages.UPLOAD_CHANGED)

                rebuild_job_id: str | None = None
                if layer["mode"] == "published":
                    rebuild_job_id, rebuild = record_rebuild(conn, layer, self.job_id)
                self._notify(conn, "layer", layer_id, "update")
                result = {
                    "layer_ids": [layer_id],
                    "tables": [table],
                    "replaced_table": old_table,
                    "columns_added": added,
                    "columns_removed": removed,
                    "features_before": features_before,
                    "features_after": features_after,
                    "removed_permissions": misfit.permissions,
                    "reset": misfit.reset,
                    "style_warnings": warnings,
                    "attachments_removed": attached,
                    "rebuild_job_id": rebuild_job_id,
                    **skipped_result([plan]),
                }
                self.job.complete(conn, result, layer_id)
        except psycopg.Error as e:
            diag = getattr(e, "diag", None)
            if diag is not None and diag.sqlstate == "KA001" and diag.message_primary:
                log.warning("job %s: describe_table: %s", self.job_id, diag.message_primary)
                raise IngestError(
                    messages.internal_error("The layer could not take the new data.")
                ) from e
            raise
        self.created.clear()  # the layer points at it now
        log.info("job %s: layer %s now reads %s (was %s)", self.job_id, layer_id, table, old_table)
        return result, rebuild

    def _enqueue(self, job: dict[str, Any]) -> None:
        """After commit (D-061, D-118); a failure is recorded on the rebuild job."""
        queue = self.deps.queue or JobQueue(lambda: self.db.connect(), None)
        run_id = queue.enqueue(job)
        if run_id is None:
            log.warning("job %s: rebuild %s could not be enqueued", self.job_id, job["id"])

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
        log.warning("job %s: upload %s is %s", self.job_id, self.upload_id, current["status"])
        raise IngestError(messages.UPLOAD_NOT_WAITING)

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
        return [r["name"] for r in rows if self._drop_table(r["name"])]

    def _drop_table(self, name: str) -> bool:
        """Drop a table of this job unless a layer points at it. True when it was dropped.

        A table's name comes from the job, so another run of the job may be
        registering this very table. It holds the table's lock until it commits
        (:meth:`_hold_table`): the layers are checked again once we have ours.
        """
        table = sql.Identifier(self.schema, name)

        def in_use() -> bool:
            query = "SELECT 1 FROM karta.layers WHERE source_schema = %s AND source_table = %s"
            return conn.execute(query, (self.schema, name)).fetchone() is not None

        try:
            with self.db.transaction() as conn:
                if not in_use():  # never lock a layer's table for nothing
                    conn.execute(sql.SQL("LOCK TABLE {} IN ACCESS EXCLUSIVE MODE").format(table))
                    if not in_use():
                        conn.execute(sql.SQL("DROP TABLE {}").format(table))
                        log.info("job %s: dropped table %s.%s", self.job_id, self.schema, name)
                        return True
        except psycopg.errors.UndefinedTable:
            return False  # never created, or already gone
        log.warning("job %s: kept %s.%s, a layer uses it", self.job_id, self.schema, name)
        return False

    def _hold_table(self, conn: psycopg.Connection, name: str) -> None:
        """Keep the table from being dropped until this transaction ends (_drop_table)."""
        table = sql.Identifier(self.schema, name)
        conn.execute(sql.SQL("LOCK TABLE {} IN ACCESS SHARE MODE").format(table))

    def _require_plain(self, conn: psycopg.Connection, name: str) -> None:
        """karta_app uses a layer's table with its own rights: only a plain one (D-223)."""
        reason = why_not_plain(conn, self.schema, name)
        if reason is not None:
            log.error("job %s: refused %s.%s: it %s", self.job_id, self.schema, name, reason)
            raise IngestError(messages.internal_error("The file could not be loaded safely."))

    def _gdal_config(self, key: str) -> dict[str, str]:
        return gdal.hardened_read_config(self.deps.storage, self.deps.storage.vsis3_path(key))

    def _csv_srs(self) -> str | None:
        """The coordinate system chosen for a CSV upload, as ``auth:code`` (or WKT)."""
        srid = self.payload.source_srid
        if srid is None:
            return None
        with self.db.connect() as conn:
            row = conn.execute(
                "SELECT auth_name, auth_srid, srtext FROM spatial_ref_sys WHERE srid = %s",
                (srid,),
            ).fetchone()
        if row is None:
            raise IngestError(f"PostGIS does not know the coordinate system with SRID {srid}.")
        if row["auth_name"] and row["auth_srid"] is not None:
            return f"{row['auth_name']}:{row['auth_srid']}"
        if row["srtext"]:
            return str(row["srtext"])
        raise IngestError(f"PostGIS has no definition for the coordinate system with SRID {srid}.")

    def _as_utf8(self, key: str) -> tuple[str, str] | None:
        """A CSV that is not UTF-8: its encoding and the path of a UTF-8 copy, else None.

        The file is read from storage a chunk at a time, once to find the encoding (up to
        the first byte that is not UTF-8) and once more to write the copy. The copy is in
        this run's temporary directory, which ``run`` removes.
        """
        storage = self.deps.storage
        size = int(storage.head(key)["size"])

        def chunks() -> Iterator[bytes]:
            for chunk in text_encoding.read_chunks(
                lambda start, end: storage.get_range(key, start, end), size
            ):
                self.check_stop()
                self.remaining()
                yield chunk

        encoding = text_encoding.detect(chunks())
        if encoding == text_encoding.UTF8:
            return None
        self.tmp = Path(tempfile.mkdtemp(prefix="karta-ingest-", dir=self.deps.tmp_root))
        # GDAL names a CSV's table after its file: keep the name the upload has in storage.
        path = self.tmp / local_name(key)
        with path.open("wb") as out:
            written = text_encoding.convert(chunks(), encoding, out)
        log.info(
            "job %s: %s read as %s (%d bytes as UTF-8)",
            self.job_id,
            self.filename,
            encoding,
            written,
        )
        return encoding, str(path)

    def _local(self) -> str | None:
        return str(self.tmp) if self.tmp is not None else None

    def _probe(self, key: str) -> list[LayerPlan]:
        driver = input_driver(self.filename)
        remote = self.deps.storage.vsis3_path(key)
        config = self._gdal_config(key)
        env = gdal.tool_environment(config, base=self.deps.environ)
        csv_srs = None
        read_as = None
        if driver == "CSV":
            csv_srs = self._csv_srs()
        elif self.payload.source_srid is not None:
            log.info(
                "job %s: source_srid %s ignored for %s (not a CSV file)",
                self.job_id,
                self.payload.source_srid,
                self.filename,
            )
        if PurePosixPath(self.filename.lower()).suffix == ".kmz":
            members = list_zip(self.deps.storage, key)
            document = kmz_document([m.filename for m in members])
            size = next(m.file_size for m in members if m.filename == document)
            if size > MAX_UNZIPPED_BYTES:
                raise IngestError(UNPACKS_TOO_LARGE)
            sources = [f"/vsizip/{remote}/{document}"]
        elif driver == "ESRI Shapefile":
            members = list_zip(self.deps.storage, key)
            shapefiles = zip_shapefiles([m.filename for m in members])
            if not shapefiles:
                raise IngestError(
                    "The zip has no Shapefile in it. Put its .shp, .shx, .dbf and .prj files in "
                    "one zip and upload that."
                )
            wanted = {s[:-4].lower() for s in shapefiles}
            unzipped = sum(
                m.file_size for m in members if m.filename.rsplit(".", 1)[0].lower() in wanted
            )
            if unzipped > MAX_UNZIPPED_BYTES:
                raise IngestError(UNPACKS_TOO_LARGE)
            sources = [f"/vsizip/{remote}/{member}" for member in shapefiles]
        elif driver == "CSV" and (recoded := self._as_utf8(key)) is not None:
            read_as, local = recoded
            sources = [local]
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
                details = gdal_message(e.result.stderr, self.filename, self._local())
                raise IngestError(f"{unreadable(driver)} Details: {details}") from e
            except gdal.ToolTimeout as e:
                raise IngestError(READ_TOO_SLOW) from e
            except gdal.ToolCancelled as e:
                raise Stopped from e
            try:
                info = json.loads(result.stdout)
            except ValueError as e:
                raise IngestError(unreadable(driver)) from e
            plans += plan_layers(
                info, source=source, driver=driver, filename=self.filename, csv_srs=csv_srs
            )
        if not plans:
            raise IngestError(
                "The file has no points, lines or areas in it. Check that you chose the right file."
            )
        name_layers(plans, self.filename)
        if read_as == text_encoding.FALLBACK:  # a guess; UTF-16 and UTF-32 say what they are
            for plan in plans:
                plan.read_as = read_as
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
                if _NOT_UTF8.search(e.result.stderr):
                    raise IngestError(NOT_UTF8) from e
                message = gdal_message(e.result.stderr, self.filename, self._local())
                if "spatial_ref_sys" in e.result.stderr:
                    message = "its coordinate reference system is not known to PostGIS"
                raise IngestError(f'Loading layer "{plan.name}" failed: {message}') from e
            except gdal.ToolTimeout as e:
                raise IngestError(TOO_SLOW) from e
            except gdal.ToolCancelled as e:
                raise Stopped from e
            with self.db.connect(load=True) as conn:
                if plan.driver == "CSV":
                    self._drop_rows_without_geometry(conn, plan)
                    if generic_geometry(plan.geometry_type):
                        self._narrow_geometry(conn, plan)
                conn.execute(
                    sql.SQL("CREATE INDEX ON {} USING gist (geom)").format(
                        sql.Identifier(self.schema, plan.table)
                    )
                )
                conn.execute(sql.SQL("ANALYZE {}").format(sql.Identifier(self.schema, plan.table)))
            done += weight
            self.job.progress(PROBE_DONE + (LOAD_DONE - PROBE_DONE) * done / total)
            self.check_stop()

    def _drop_rows_without_geometry(self, conn: psycopg.Connection, plan: LayerPlan) -> None:
        """CSV rows without coordinates are skipped and counted (D-119)."""
        table = sql.Identifier(self.schema, plan.table)
        plan.skipped = conn.execute(
            sql.SQL("DELETE FROM {} WHERE geom IS NULL").format(table)
        ).rowcount
        if conn.execute(sql.SQL("SELECT 1 FROM {} LIMIT 1").format(table)).fetchone() is None:
            raise IngestError(CSV_NO_ROWS)
        if plan.skipped:
            log.info(
                "job %s: skipped %d rows without coordinates in %s",
                self.job_id,
                plan.skipped,
                plan.table,
            )

    def _narrow_geometry(self, conn: psycopg.Connection, plan: LayerPlan) -> None:
        """Give a CSV's WKT column the one type its rows have, so the layer is not mixed."""
        table = sql.Identifier(self.schema, plan.table)
        found = [
            r["t"]
            for r in conn.execute(
                sql.SQL("SELECT DISTINCT GeometryType(geom) AS t FROM {}").format(table)
            ).fetchall()
        ]
        target = narrowed_type(found)
        if target is None:
            return
        srid = conn.execute(
            "SELECT postgis_typmod_srid(a.atttypmod) AS srid FROM pg_attribute a "
            "WHERE a.attrelid = to_regclass(%s) AND a.attname = 'geom'",
            (table.as_string(conn),),
        ).fetchone()["srid"]
        using = sql.SQL("geom") if target == "Point" else sql.SQL("ST_Multi(geom)")
        conn.execute(
            sql.SQL("ALTER TABLE {} ALTER COLUMN geom TYPE geometry({}, {}) USING {}").format(
                table, sql.SQL(target), sql.Literal(int(srid)), using
            )
        )
        plan.geometry_type = target

    def _gdal_config_for(self, plan: LayerPlan) -> dict[str, str]:
        if not plan.source.startswith("/vsi"):
            # The UTF-8 copy on the worker's disk: the upload stays the only remote object.
            return self._gdal_config(self.key)
        return gdal.hardened_read_config(self.deps.storage, _vsis3_object(plan.source))

    def _complete(self, plans: list[LayerPlan]) -> dict[str, Any]:
        styles = json.dumps(self.deps.styles)
        layer_ids: list[str] = []
        tables = [p.table for p in plans]
        try:
            with self.db.transaction() as conn:
                app_role = grants.app_role_exists(conn)
                for plan in plans:
                    self._hold_table(conn, plan.table)
                    self._require_plain(conn, plan.table)
                    if app_role:  # D-050, D-127: only if the role exists
                        grants.grant_table_for_editing(conn, self.schema, plan.table)
                    row = conn.execute(
                        "SELECT karta.register_layer('upload', %s, %s, 'geom', NULL, %s, "
                        "%s::jsonb, %s) AS id",
                        (self.schema, plan.table, plan.title, styles, self.upload_id),
                    ).fetchone()
                    layer_ids.append(str(row["id"]))
                team_id = self.payload.team_id
                team_gone = team_id is not None and not teams.give_new_layers(
                    conn, team_id, layer_ids, teams.VECTOR_ACTIONS
                )
                updated = conn.execute(
                    "UPDATE karta.uploads SET status = 'done', error = NULL, updated_at = now() "
                    "WHERE id = %s AND status = 'processing'",
                    (self.upload_id,),
                ).rowcount
                if updated == 0:
                    raise IngestError(messages.UPLOAD_CHANGED)
                result: dict[str, Any] = {"layer_ids": layer_ids, "tables": tables}
                result.update(skipped_result(plans))
                if team_gone:
                    result["team_gone"] = True
                self.job.complete(conn, result, layer_ids[0])
        except psycopg.Error as e:
            diag = getattr(e, "diag", None)
            if diag is not None and diag.sqlstate == "KA001" and diag.message_primary:
                log.warning("job %s: register_layer: %s", self.job_id, diag.message_primary)
                raise IngestError(
                    messages.internal_error("No layer could be made from the file.")
                ) from e
            raise
        self.created.clear()  # they belong to layers now
        log.info("job %s: loaded %s", self.job_id, ", ".join(tables))
        return result

    # --- Endings ---

    def _cleanup(self) -> None:
        names = list(self.created)
        self.created.clear()
        try:
            for name in names:
                self._drop_table(name)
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
        message = messages.stopped()
        self.job.fail(message)
        self._mark_upload_failed(message)
        return {"status": "stopped"}


def skipped_result(plans: list[LayerPlan]) -> dict[str, Any]:
    """For a CSV upload (D-119): ``skipped_features``, and ``read_as`` when the encoding
    was guessed, which the panel tells the person. Nothing for other files."""
    if not any(p.driver == "CSV" for p in plans):
        return {}
    result: dict[str, Any] = {"skipped_features": sum(p.skipped for p in plans)}
    read_as = next((p.read_as for p in plans if p.read_as), None)
    if read_as:
        result["read_as"] = read_as
    return result


def local_name(key: str) -> str:
    """The file name for the copy of an upload on the worker's disk."""
    name = PurePosixPath(key).name
    if not name or name in {".", ".."} or "\x00" in name or len(name.encode()) > 200:
        return "data.csv"
    return name


_ZIP_MEMBER = re.compile(r"\.(?:zip|kmz)/", re.I)


def _vsis3_object(source: str) -> str:
    """The ``/vsis3/`` object behind a GDAL path (the zip or KMZ itself for ``/vsizip/``)."""
    if source.startswith("/vsizip/"):
        inner = source.removeprefix("/vsizip/")
        match = _ZIP_MEMBER.search(inner)
        return inner[: match.end() - 1] if match else inner
    return source


def run(
    payload: VectorIngestJob,
    *,
    run_id: str | None = None,
    stop: Callable[[], bool] = lambda: False,
    deps: IngestDeps | None = None,
) -> dict[str, Any]:
    """Run one ingest. Raises :class:`IngestError` after recording a failure."""
    return _Ingest(payload, deps or IngestDeps.from_env(), stop, run_id).run()


def register(hatchet: Hatchet) -> list[BaseWorkflow]:
    runner = hatchet_runner(hatchet)

    @hatchet.task(
        name=TASK_NAME,
        input_validator=VectorIngestJob,
        execution_timeout=timedelta(seconds=ingest_timeout_seconds()),
        schedule_timeout=LOAD_WAIT_LIMIT,
        retries=0,  # a retry is a new run started from the API (contract)
        concurrency=loads.per_person(),
    )
    def vector_ingest(payload: VectorIngestJob, ctx: Context) -> dict[str, Any]:
        deps = IngestDeps.from_env(run_task=runner)
        return run(payload, run_id=ctx.workflow_run_id, stop=lambda: ctx.is_cancelled, deps=deps)

    return [vector_ingest]
