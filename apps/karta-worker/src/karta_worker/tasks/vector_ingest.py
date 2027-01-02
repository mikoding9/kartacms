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
``TableRun.swap`` (:mod:`karta_worker.layer_data`) in one transaction: lock the
layer, check the geometry family and what depends on the old columns (row rules,
the feature-id column, the time attribute; refused unless
``allow_dropped_columns``), point the layer
at the new table with a new revision, retire the old table (dropped later by
``cleanup``), and for a published layer add a rebuild (D-118).

The coordinate system (D-281): the payload's ``source_srid`` goes before what the
file says, for every layer and every format but KML. It only says how to read the
coordinates. When the file names none, or its coordinates can't be what it says, the
job fails with a ``result`` that lets the person choose and retry.

Styles from QGIS (D-282): a GeoPackage may have a table of them, ``layer_styles``. New
layers start with theirs, as far as Karta can draw it (:mod:`karta_worker.qgis_style`), and
the result's ``styles`` says what was left out. A style never stops a load: with any fault
in one the layer gets the starting style.

CSV, KML and KMZ (D-119): a CSV is read with fixed open options (coordinate
columns by name, WKT by name, types detected); its coordinate system is WGS84
unless a person chose another. After the load, rows without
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
import traceback
import unicodedata
from collections.abc import Iterable, Iterator, Mapping
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any

import psycopg
from psycopg import sql

from karta_job_types import VectorIngestJob
from karta_worker import (
    gdal,
    grants,
    messages,
    qgis_style,
    teams,
    text_encoding,
    uploads,
)
from karta_worker.brand import APP_NAME
from karta_worker.db import Database
from karta_worker.field_names import rule_attributes, style_columns  # noqa: F401 (tests)
from karta_worker.job_run import Stopped
from karta_worker.jobs import JobNotRunning
from karta_worker.layer_data import (  # noqa: F401 (what a re-ingest says, by its old names)
    EMPTY_REFUSED,
    REPLACE_HINT,
    ROW_RULES_KEPT,
    Misfit,
    NewData,
    TableRun,
    attachments_message,
    check_fit,
    column_changes,
    family_mismatch_message,
    misfit_message,
    style_warnings,
)
from karta_worker.storage import Storage
from karta_worker.styles import FAMILIES, load_starting_styles
from karta_worker.untrusted_zip import Member, ZipRefused, list_members
from karta_worker.vector_files import (  # noqa: F401 (some for the tests, by their old names)
    CSV_NO_COORDINATES,
    CSV_OPEN_OPTIONS,
    FORMAT_NAMES,
    NOT_DEGREES,
    ChosenSystem,
    IngestError,
    LayerPlan,
    SystemUnknown,
    boolean_default,
    flat_geometry_type,
    gdal_message,
    looks_projected,
    ogrinfo_args,
    open_option_args,
    plan_layers,
    source_layer_args,
    style_columns_of,
    styles_args,
    styles_by_layer,
    unreadable,
    without_undefined,
)

log = logging.getLogger(__name__)

TASK_NAME = "vector_ingest"
# ogrinfo only reads headers and metadata; it never needs long.
PROBE_TIMEOUT_SECONDS = 600
# The styles of a GeoPackage are a small table. Without them the layers look as others do.
STYLES_TIMEOUT_SECONDS = 60
MAX_STYLES_LISTED = 200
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
UNSUPPORTED_FORMAT = (
    f"{APP_NAME} cannot load this kind of file. Upload a GeoPackage (.gpkg), GeoJSON "
    "(.geojson, .json), FlatGeobuf (.fgb), a zipped Shapefile (.zip), a CSV file (.csv) "
    "or a KML file (.kml, .kmz)."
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
NOT_ON_EARTH = (
    "The coordinates don't fit their coordinate system. Choose the right one, and the file is "
    "loaded again."
)
SYSTEM_NOT_KNOWN = (
    "The file's coordinate system isn't one that PostGIS knows. Choose one, and the file is "
    "loaded again."
)
KMZ_NO_DOCUMENT = "The KMZ file has no KML document (doc.kml) in it."
NOT_UTF8 = "The file is not UTF-8 text. Save it as UTF-8 (in Excel: CSV UTF-8) and upload it again."
# PostgreSQL's refusal of bad text, and GDAL's PostgreSQL driver's (it checks first).
_NOT_UTF8 = re.compile(r'invalid byte sequence for encoding "UTF8"|Non UTF-8 content found', re.I)
# GDAL calls a field JSON when its values are of several types, numbers and text for example,
# and writes the text without quotes. The word is the same in every language of PostgreSQL.
_NOT_JSON = re.compile(r"\bjson\b")

# Progress: detecting layers, then loading (by feature count), then completing.
PROBE_DONE = 0.05
LOAD_DONE = 0.95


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


def list_zip(storage: Storage, key: str) -> list[Member]:
    """The members of a zip in storage: reads only its directory, and not more than is sane."""
    try:
        return list_members(storage, key)
    except ZipRefused as e:
        raise IngestError(str(e)) from e


# --- Layers ----------------------------------------------------------------------------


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
    """A type that names no family (``Unknown (any)``, ``Geometry``).

    A CSV's WKT column has it, and a GeoJSON file with both polygons and multipolygons.
    """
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


# --- Tool arguments ---------------------------------------------------------------------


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
    if plan.json_as_text:
        args += ["-mapFieldType", "String(JSON)=String"]
    return args


@dataclass(slots=True)
class QgisStyle:
    """What a layer's style in the file came to (D-282)."""

    spec: str | None
    """As JSON; None: the starting style."""
    notes: list[str]


# The loaded table's columns in their order, as the fields of the file are, with the family
# of its geometry. Binary ones too: the order would be lost without them.
_COLUMNS_SQL = """
SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
  CASE WHEN a.attname = 'geom' THEN karta.style_family(postgis_typmod_type(a.atttypmod)) END
    AS family
FROM pg_attribute a
WHERE a.attrelid = to_regclass(%s) AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attnum
"""


# --- The task --------------------------------------------------------------------------


@dataclass(slots=True)
class IngestDeps:
    db: Database
    storage: Storage
    styles: dict[str, dict[str, Any]]
    environ: dict[str, str] = field(default_factory=lambda: dict(os.environ))
    tmp_root: str | None = None
    """Where the UTF-8 copy of a CSV in another encoding goes; the system's by default."""

    @classmethod
    def from_env(cls) -> IngestDeps:
        return cls(
            db=Database.from_env(),
            storage=Storage.from_env(),
            styles=load_starting_styles(),
        )


class _Ingest(TableRun):
    name = TASK_NAME
    error = IngestError
    fault = messages.internal_error("The file could not be loaded.")
    too_slow = TOO_SLOW
    was_cancelled = "Loading was cancelled."
    not_plain = "The file could not be loaded safely."

    def __init__(self, payload: VectorIngestJob, deps: IngestDeps, **run: Any) -> None:
        super().__init__(
            payload.job_id,
            db=deps.db,
            storage=deps.storage,
            tmp_root=deps.tmp_root,
            **run,
        )
        self.payload = payload
        self.deps = deps
        self.schema = deps.db.data_schema
        self.upload_id = str(payload.upload_id)
        self.layer_id = str(payload.layer_id) if payload.layer_id is not None else None
        self.created = []
        self.filename = ""
        self.key = ""
        self.tmp: Path | None = None
        self.style_columns: list[str] = []
        """Of the file's table of QGIS styles, where it has one and the layers are new."""
        self.keeps_mixed = False
        """New data for a layer of mixed geometries: its styles draw any, so it stays so."""
        self.comment = table_comment(self.upload_id, self.job_id)

    def release(self, conn: psycopg.Connection, message: str) -> None:
        uploads.mark_failed(conn, self.upload_id, message)

    def work(self, tmp: Path) -> dict[str, Any]:
        self.tmp = tmp
        if self.layer_id is not None:
            with self.db.connect() as conn:
                layer = self._check_layer(self._read_layer(conn, self.layer_id))
            self.keeps_mixed = generic_geometry(layer["geometry_type"] or "")
        upload = uploads.claim(self, self.upload_id)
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
        try:
            if self.layer_id is None:
                return self._complete(plans)
            return self._complete_replace(plans[0])
        except psycopg.errors.InternalError_ as e:
            # PostGIS can't convert the table's extent for the map.
            if "transform: " in str(e):
                raise SystemUnknown(NOT_ON_EARTH) from e
            raise

    # --- Re-ingest (D-117) ---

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

    def _complete_replace(self, plan: LayerPlan) -> dict[str, Any]:
        """Swap the new table in, in one transaction (D-117)."""
        layer_id = str(self.layer_id)
        new_data = NewData(
            plan.table,
            upload_id=self.upload_id,
            drop_attachments=bool(self.payload.drop_attachments),
            refuse_empty=bool(self.payload.refuse_empty),
            keep_row_rules=bool(self.payload.keep_row_rules),
            allow_dropped_columns=bool(self.payload.allow_dropped_columns),
        )
        with (
            self.described("describe_table", "The layer could not take the new data."),
            self.db.transaction() as conn,
        ):
            layer = self._check_layer(self._read_layer(conn, layer_id, lock=True))
            result = self.swap(conn, layer, new_data)
            self._finish_upload(conn)
            result.update(skipped_result([plan]))
            self.job.complete(conn, result, layer_id)
        self.created.clear()  # the layer points at it now
        log.info(
            "job %s: layer %s now reads %s (was %s)",
            self.job_id,
            layer_id,
            plan.table,
            result["replaced_table"],
        )
        return result

    def _finish_upload(self, conn: psycopg.Connection) -> None:
        updated = conn.execute(
            "UPDATE karta.uploads SET status = 'done', error = NULL, updated_at = now() "
            "WHERE id = %s AND status = 'processing'",
            (self.upload_id,),
        ).rowcount
        if updated == 0:
            raise IngestError(messages.UPLOAD_CHANGED)

    # --- Steps ---

    def _gdal_config(self, key: str) -> dict[str, str]:
        return gdal.hardened_read_config(self.deps.storage, self.deps.storage.vsis3_path(key))

    def _chosen_system(self) -> ChosenSystem | None:
        """The coordinate system the person chose for the file, if any."""
        srid = self.payload.source_srid
        if srid is None:
            return None
        with self.db.connect() as conn:
            row = conn.execute(
                "SELECT auth_name, auth_srid, srtext, "
                "proj4text LIKE '%%+proj=longlat%%' AS geographic "
                "FROM spatial_ref_sys WHERE srid = %s",
                (srid,),
            ).fetchone()
        if row is None:
            raise IngestError(f"PostGIS does not know the coordinate system with SRID {srid}.")
        if row["auth_name"] and row["auth_srid"] is not None:
            return ChosenSystem(f"{row['auth_name']}:{row['auth_srid']}", bool(row["geographic"]))
        if row["srtext"]:
            return ChosenSystem(str(row["srtext"]), bool(row["geographic"]))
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
        assert self.tmp is not None  # noqa: S101 (`work` sets it)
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
        chosen = None
        read_as = None
        if driver != "KML":
            chosen = self._chosen_system()
        elif self.payload.source_srid is not None:
            log.info(
                "job %s: source_srid %s ignored for %s (KML is always WGS84)",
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
            try:
                info = json.loads(result.stdout)
            except ValueError as e:
                raise IngestError(unreadable(driver)) from e
            if driver == "GPKG" and self.layer_id is None:
                self.style_columns = style_columns_of(info)
            plans += plan_layers(
                without_undefined(info),
                source=source,
                driver=driver,
                filename=self.filename,
                chosen=chosen,
                several=len(sources) > 1,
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
                for n in range(100):
                    # An earlier attempt may still be writing to its own table (D-246).
                    name = table_name(plan.base, f"{self.job_id}#{self.job.attempt}", index, n)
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
            while True:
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
                        should_stop=self.should_stop,
                    )
                    break
                except gdal.ToolFailed as e:
                    if _NOT_JSON.search(e.result.stderr) and not plan.json_as_text:
                        plan.json_as_text = True
                        self._drop_table(plan.table)  # with the rows before the one that failed
                        continue
                    if _NOT_UTF8.search(e.result.stderr):
                        raise IngestError(NOT_UTF8) from e
                    # GDAL wants to add a system that PostGIS doesn't have, and may not.
                    if "spatial_ref_sys" in e.result.stderr:
                        raise SystemUnknown(SYSTEM_NOT_KNOWN) from e
                    message = gdal_message(e.result.stderr, self.filename, self._local())
                    raise IngestError(f'Loading layer "{plan.name}" failed: {message}') from e
            with self.db.connect(load=True) as conn:
                if plan.driver == "CSV":
                    self._drop_rows_without_geometry(conn, plan)
                if generic_geometry(plan.geometry_type) and not self.keeps_mixed:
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
        """Give a column of any type the one type its rows have, so the layer is not mixed."""
        table = sql.Identifier(self.schema, plan.table)
        found = [
            r["t"]
            for r in conn.execute(
                sql.SQL(
                    "SELECT DISTINCT GeometryType(geom) AS t FROM {} WHERE geom IS NOT NULL"
                ).format(table)
            ).fetchall()
        ]
        target = narrowed_type(found)
        if target is None:
            return
        column = conn.execute(
            "SELECT postgis_typmod_srid(a.atttypmod) AS srid, "
            "postgis_typmod_type(a.atttypmod) AS type FROM pg_attribute a "
            "WHERE a.attrelid = to_regclass(%s) AND a.attname = 'geom'",
            (table.as_string(conn),),
        ).fetchone()
        # Heights and measures stay: `GeometryZ` becomes `MultiPolygonZ`.
        column_type = target + column["type"].removeprefix("Geometry")
        using = sql.SQL("geom") if target == "Point" else sql.SQL("ST_Multi(geom)")
        conn.execute(
            sql.SQL("ALTER TABLE {} ALTER COLUMN geom TYPE geometry({}, {}) USING {}").format(
                table, sql.SQL(column_type), sql.Literal(int(column["srid"])), using
            )
        )
        plan.geometry_type = target

    def _gdal_config_for(self, plan: LayerPlan) -> dict[str, str]:
        if not plan.source.startswith("/vsi"):
            # The UTF-8 copy on the worker's disk: the upload stays the only remote object.
            return self._gdal_config(self.key)
        return gdal.hardened_read_config(self.deps.storage, _vsis3_object(plan.source))

    # --- Styles from QGIS (D-282) ---

    def _qgis_styles(self, plans: list[LayerPlan]) -> dict[str, QgisStyle]:
        """The styles of the file by table, for the layers that have one. Never a failure."""
        if not self.style_columns:
            return {}
        styles: dict[str, QgisStyle] = {}
        try:
            source = plans[0].source
            config = self._gdal_config(self.key)
            answer = gdal.run_tool(
                styles_args(source, self.style_columns, config),
                env=gdal.tool_environment(config, base=self.deps.environ),
                timeout=self.remaining(STYLES_TIMEOUT_SECONDS),
                should_stop=self.should_stop,
            )
            by_layer = styles_by_layer(json.loads(answer.stdout))
            if not any(plan.name in by_layer for plan in plans):
                return {}
            with self.db.connect() as conn:
                for plan in plans:
                    if plan.name in by_layer:
                        styles[plan.table] = self._qgis_style(conn, plan, by_layer[plan.name])
        except Stopped, JobNotRunning, gdal.ToolCancelled:
            raise
        except Exception as e:
            self._log_style_fault(e)
        return styles

    def _qgis_style(self, conn: psycopg.Connection, plan: LayerPlan, qml: str) -> QgisStyle:
        try:
            rows = conn.execute(
                _COLUMNS_SQL, (sql.Identifier(self.schema, plan.table).as_string(conn),)
            ).fetchall()
            family = next(row["family"] for row in rows if row["name"] == "geom")
            columns = [row for row in rows if row["name"] not in ("geom", "karta_fid")]
            # Field by field. Only if GDAL left one out are they found by name.
            in_order = len(columns) == len(plan.fields)
            sources = plan.fields if in_order else [row["name"] for row in columns]
            spec, notes = qgis_style.translate(
                qml,
                family,
                [
                    {"name": row["name"], "type": row["type"], "source": source}
                    for row, source in zip(columns, sources, strict=True)
                    if row["type"] != "bytea"
                ],
            )
            if spec is None:
                return QgisStyle(None, notes)
            text = json.dumps(spec, allow_nan=False)
            # What PostgreSQL refuses must not come up in the transaction with the data.
            conn.execute("SELECT %s::jsonb IS NOT NULL", (text,))
            return QgisStyle(text, notes)
        except Exception as e:
            self._log_style_fault(e)
            return QgisStyle(None, ["unreadable"])

    def _log_style_fault(self, error: Exception) -> None:
        """Without the error's own words, which may hold some of the file."""
        where = "".join(traceback.format_tb(error.__traceback__))
        log.warning(
            "job %s: a QGIS style was not read (%s)\n%s", self.job_id, type(error).__name__, where
        )

    def _complete(self, plans: list[LayerPlan]) -> dict[str, Any]:
        styles = json.dumps(self.deps.styles)
        from_qgis = self._qgis_styles(plans)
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
                    own = from_qgis.get(plan.table)
                    row = conn.execute(
                        "SELECT karta.register_layer('upload', %s, %s, 'geom', NULL, %s, "
                        "%s::jsonb, %s) AS id",
                        (
                            self.schema,
                            plan.table,
                            plan.title,
                            _for_every_family(own.spec) if own and own.spec else styles,
                            self.upload_id,
                        ),
                    ).fetchone()
                    layer_ids.append(str(row["id"]))
                team_id = self.payload.team_id
                team_gone = team_id is not None and not teams.give_new_layers(
                    conn, team_id, layer_ids, teams.VECTOR_ACTIONS
                )
                self._finish_upload(conn)
                result: dict[str, Any] = {"layer_ids": layer_ids, "tables": tables}
                result.update(skipped_result(plans))
                if from_qgis:
                    result["styles"] = [
                        {
                            "layer_id": layer_id,
                            "title": plan.title,
                            "copied": own.spec is not None,
                            "notes": own.notes,
                        }
                        for layer_id, plan in zip(layer_ids, plans, strict=True)
                        if (own := from_qgis.get(plan.table)) is not None
                    ][:MAX_STYLES_LISTED]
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


def _for_every_family(spec: str) -> str:
    """A style as ``karta.register_layer`` takes the starting styles, which picks one."""
    return "{" + ", ".join(f'"{family}": {spec}' for family in FAMILIES) + "}"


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


def run(payload: VectorIngestJob, *, deps: IngestDeps | None = None, **run: Any) -> dict[str, Any]:
    """Run one ingest. Raises :class:`IngestError` after recording a failure."""
    return _Ingest(payload, deps or IngestDeps.from_env(), **run).run()
