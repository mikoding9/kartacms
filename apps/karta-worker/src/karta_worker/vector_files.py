"""Vector files that GDAL reads or writes for a table: what both ``vector_ingest`` and
``recipe_run`` check and ask of them.

First the checks of a file somebody gave us: its driver, its layers, their coordinate
systems. Then the files on the worker's disk between two steps of a recipe: a working table
as a GeoPackage, for a tool of GDAL's or a custom one, and a GeoPackage as a table again. A
custom tool's result is as untrusted as an upload (D-260): only the GeoPackage driver opens
it, and it can make GDAL reach nothing else.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, ClassVar, NamedTuple

from karta_worker import gdal
from karta_worker.jobs import safe_error
from karta_worker.qgis_style import MAX_QML

log = logging.getLogger(__name__)

FORMAT_NAMES: dict[str, str] = {
    "GPKG": "GeoPackage",
    "GeoJSON": "GeoJSON",
    "FlatGeobuf": "FlatGeobuf",
    "ESRI Shapefile": "Shapefile",
    "CSV": "CSV",
    "KML": "KML",
}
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
NO_SYSTEM = (
    "{what} doesn't say which coordinate system it uses. Choose it, and the file is loaded again."
)
NOT_DEGREES = (
    "The coordinates can't be longitude and latitude. Choose the file's coordinate system, and "
    "it is loaded again."
)


class IngestError(Exception):
    """A failure with a message for people (stored in jobs.error and uploads.error)."""


class SystemUnknown(IngestError):
    """The load goes through once a person chooses the coordinate system (D-281)."""

    result: ClassVar[dict[str, Any]] = {"problem": "coordinate_system"}
    """For jobs.result: the panel offers the choice."""


class ChosenSystem(NamedTuple):
    """The coordinate system a person chose for a file (D-281)."""

    srs: str
    """``EPSG:3857``, or WKT."""
    geographic: bool
    """In longitude and latitude."""


def unreadable(driver: str) -> str:
    return (
        f"The file could not be read as {FORMAT_NAMES[driver]}. It may be damaged, or of "
        "another kind. Save it again, for example as GeoPackage, and upload that."
    )


# --- Layers ---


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
    json_as_text: bool = False
    """Fields that GDAL takes for JSON become text: they have values that are not JSON."""
    fields: list[str] = field(default_factory=list)
    """The names in the file, in its order. In the table they are others (case, signs)."""


def flat_geometry_type(geometry_type: str) -> str:
    """The 2D type: ``PointZ`` -> ``Point``, ``LineString25D`` -> ``LineString``."""
    return re.sub(r"\s*(?:ZM|Z|M|25D)$", "", geometry_type) or geometry_type


def looks_projected(extent: Any, lon: float = 180, lat: float = 90) -> bool:
    """An extent ``[minx, miny, maxx, maxy]`` outside longitude and latitude ranges."""
    if not isinstance(extent, list) or len(extent) != 4:
        return False
    try:
        minx, miny, maxx, maxy = (float(v) for v in extent)
    except TypeError, ValueError:
        return False
    return (
        min(minx, maxx) < -lon
        or max(minx, maxx) > lon
        or min(miny, maxy) < -lat
        or max(miny, maxy) > lat
    )


def not_degrees(extent: Any) -> bool:
    """An extent that can't be longitude and latitude, not even counted from 0 to 360 and
    with cells that reach a little over the edge."""
    return looks_projected(extent, 360.5, 90.5)


def _geographic(crs: Mapping[str, Any]) -> bool:
    """Whether a system in an ``ogrinfo -json`` report is in longitude and latitude."""
    return (crs.get("projjson") or {}).get("type") == "GeographicCRS"


def without_undefined(info: dict[str, Any]) -> dict[str, Any]:
    """A report where a layer of undefined system has none. A GeoPackage has two entries for
    that, and GDAL gives them as systems with these names."""
    for layer in info.get("layers") or []:
        for geom in layer.get("geometryFields") or []:
            crs = geom.get("coordinateSystem") or {}
            if (crs.get("projjson") or {}).get("name") in (
                "Undefined geographic SRS",
                "Undefined Cartesian SRS",
            ):
                geom["coordinateSystem"] = None
    return info


def plan_layers(
    info: dict[str, Any],
    *,
    source: str,
    driver: str,
    filename: str = "",
    chosen: ChosenSystem | None = None,
    several: bool = False,
) -> list[LayerPlan]:
    """The layers with geometry in an ``ogrinfo -json`` report, checked (D-059, D-119).

    ``chosen`` goes before what the file says, for every layer (D-281); without it a CSV is
    longitude and latitude. ``several``: the upload has more layers than this report.
    """
    if info.get("driverShortName") != driver:
        raise IngestError(f"The file is not a {FORMAT_NAMES.get(driver, driver)} file.")
    plans = []
    layers = info.get("layers") or []
    several = several or sum(bool(layer.get("geometryFields")) for layer in layers) > 1
    for layer in layers:
        name = str(layer.get("name") or "")
        fields = layer.get("geometryFields") or []
        if not fields:
            if driver == "CSV":
                raise IngestError(CSV_NO_COORDINATES.format(file=filename or name))
            continue  # an attribute table without geometry cannot be a layer
        geom = fields[0]
        extent = geom.get("extent")
        crs = geom.get("coordinateSystem") or {}
        named = bool(crs.get("wkt") or crs.get("projjson"))
        assign = None
        if chosen is not None:
            if chosen.geographic and not_degrees(extent):
                raise SystemUnknown(NOT_DEGREES)
            assign = chosen.srs
        elif driver == "GeoJSON":
            # WGS84 by definition (RFC 7946), and GDAL says so of every file that names no
            # other system. Only the coordinates tell that it isn't.
            if (not named or _geographic(crs)) and not_degrees(extent):
                raise SystemUnknown(NOT_DEGREES)
            if not named:
                assign = "EPSG:4326"
        elif driver == "CSV" and not named:
            if looks_projected(extent):
                raise SystemUnknown(NOT_DEGREES)
            assign = "EPSG:4326"
        elif not named:
            what = f'Layer "{name}"' if several else "This file"
            raise SystemUnknown(NO_SYSTEM.format(what=what))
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
                fields=[str(f.get("name")) for f in layer.get("fields") or []],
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


# --- Styles from QGIS (D-282) ---

STYLES_TABLE = "layer_styles"
"""Where QGIS keeps the styles of a GeoPackage's layers. It has no geometry."""
_STYLE_COLUMNS = ("f_table_name", "styleQML")
MAX_STYLE_ROWS = 400


def style_columns_of(info: Mapping[str, Any]) -> list[str]:
    """The columns of QGIS's table of styles in an ``ogrinfo -json`` report; none without it."""
    for layer in info.get("layers") or []:
        if layer.get("name") == STYLES_TABLE and not layer.get("geometryFields"):
            names = [str(f.get("name")) for f in layer.get("fields") or []]
            return names if all(name in names for name in _STYLE_COLUMNS) else []
    return []


def styles_args(source: str, columns: Sequence[str], config: dict[str, str]) -> list[str]:
    """What reads the styles, those to use first: the default one of a layer, then the newest.

    Fixed text: no name from the file is in it. A style that is too long comes as null, and
    so does one that is no text: GDAL would take the whole column for binary.
    """
    order = [f'"{name}" DESC' for name in ("useAsDefault", "update_time") if name in columns]
    query = (
        'SELECT "f_table_name" AS layer, CASE WHEN typeof("styleQML") = \'text\' '  # noqa: S608
        f'AND length("styleQML") <= {MAX_QML} '
        f'THEN "styleQML" END AS qml FROM "{STYLES_TABLE}" '
        'WHERE "f_table_name" IS NOT NULL AND "styleQML" IS NOT NULL '
        + (f"ORDER BY {', '.join(order)} " if order else "")
        + f"LIMIT {MAX_STYLE_ROWS}"
    )
    return [
        "ogrinfo",
        *gdal.config_args(config),
        "-if",
        "GPKG",
        "-ro",
        "-json",
        "-features",
        "-nomd",
        "-sql",
        query,
        source,
    ]


def styles_by_layer(info: Mapping[str, Any]) -> dict[str, str]:
    """The style of each layer that has one, from the answer to ``styles_args``. Empty text
    for one that can't be read."""
    found: dict[str, str] = {}
    for layer in (info.get("layers") or [])[:1]:
        for feature in layer.get("features") or []:
            row = feature.get("properties") or {}
            name, qml = row.get("layer"), row.get("qml")
            if isinstance(name, str):
                found.setdefault(name, qml if isinstance(qml, str) else "")
    return found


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


# --- Files between two steps ---------------------------------------------------------------

LOCAL_CONFIG = {
    # No remote object at all: a file here names none that it may open.
    "CPL_VSIL_CURL_ALLOWED_FILENAME": "/vsis3/none",
    "GDAL_ALLOW_REMOTE_RESOURCE_TO_ACCESS_LOCAL_FILE": "NO",
    "OGR_SQLITE_ALLOW_EXTERNAL_ACCESS": "NO",
    "GDAL_VRT_ENABLE_PYTHON": "NO",
    "GDAL_VRT_ENABLE_RAWRASTERBAND": "NO",
    "GDAL_PAM_ENABLED": "NO",
    "GDAL_CACHEMAX": "256",
}
"""For files on the worker's disk."""
FILE_KEY = "karta_fid"
FILE_GEOMETRY = "karta_geom"
"""Not ``geom``: a layer that a tool gets may have a field of that name."""


def write_args(
    out: Path, layer: str, *, conninfo: str, statement: str, geometry_type: str, srs: str
) -> list[str]:
    """``ogr2ogr``: a query with ``karta_fid`` and ``karta_geom`` (WGS84) as a GeoPackage."""
    return [
        "ogr2ogr",
        *gdal.config_args(LOCAL_CONFIG),
        "-if",
        "PostgreSQL",
        "-f",
        "GPKG",
        str(out),
        f"PG:{conninfo}",
        "-sql",
        statement,
        "-nln",
        layer,
        "-nlt",
        geometry_type,
        "-s_srs",
        "EPSG:4326",
        "-t_srs",
        srs,
        # Its numbers are kept because the field and the file's own number share a name.
        # -preserve_fid would write 0, 1, 2 over them: a query's rows have none of their own.
        "-lco",
        f"FID={FILE_KEY}",
        "-lco",
        f"GEOMETRY_NAME={FILE_GEOMETRY}",
    ]


def _corners(cells: Sequence[float]) -> list[str]:
    x, x_right, x_down, y, y_right, y_down = cells
    args = []
    for right, down in ((0, 0), (1000, 0), (0, 1000), (1000, 1000)):
        place = (x + right * x_right + down * x_down, y + right * y_right + down * y_down)
        args += ["-gcp", str(right), str(-down), *map(repr, place)]
    return args


def _quoted(name: str) -> str:
    """A name in OGR's SQL."""
    return '"' + name.replace("\\", "\\\\").replace('"', '\\"') + '"'


def read_args(
    path: Path,
    layer: str,
    columns: Sequence[tuple[str, str]],
    *,
    conninfo: str,
    schema: str,
    table: str,
    comment: str,
    cells: Sequence[float] | None = None,
    wrap: bool = False,
) -> list[str]:
    """``ogr2ogr``: one layer of a GeoPackage as a new table, in WGS84.

    ``columns`` are its fields and the names they get, which are ours; no other field is
    read. ``cells``: the coordinates count the cells of a raster, to the right and up from its
    upper left corner, and this is its geotransform. Every corner of a cell on an edge
    becomes a point, in whole numbers and so without any rounding. Areas side by side thus
    have the very same points on the edge they share, also in longitude and latitude.
    ``wrap``: a shape across 180 degrees is cut there, instead of reaching around the world.
    """
    fields = ", ".join(f"{_quoted(name)} AS {column}" for name, column in columns) or "FID"
    return [
        "ogr2ogr",
        *gdal.config_args(LOCAL_CONFIG),
        "--config",
        "PG_USE_COPY",
        "YES",
        "-if",
        "GPKG",
        "-f",
        "PostgreSQL",
        f"PG:{conninfo} schemas={schema} active_schema={schema}",
        str(path),
        "-dialect",
        "OGRSQL",
        "-sql",
        f"SELECT {fields} FROM {_quoted(layer)}",  # noqa: S608 (OGR's SQL, names quoted)
        "-nln",
        table,
        "-nlt",
        "GEOMETRY",
        "-t_srs",
        "EPSG:4326",
        "-preserve_fid",
        *([] if cells is None else ["-segmentize", "1", "-order", "1", *_corners(cells)]),
        *(["-wrapdateline"] if wrap else []),
        "-unsetDefault",
        "-unsetFieldWidth",
        "-lco",
        f"SCHEMA={schema}",
        "-lco",
        "UNLOGGED=YES",
        "-lco",
        f"FID={FILE_KEY}",
        "-lco",
        "FID64=YES",
        "-lco",
        "GEOMETRY_NAME=geom",
        "-lco",
        "SPATIAL_INDEX=NONE",
        "-lco",
        f"DESCRIPTION={comment}",
        "-gt",
        "65536",
    ]


# A type of a tool's field -> the types in a GeoPackage that hold it, as ogrinfo names them.
_FILE_TYPES: dict[str, frozenset[str]] = {
    "text": frozenset({"String"}),
    "integer": frozenset({"Integer", "Integer64"}),
    "number": frozenset({"Real", "Integer", "Integer64"}),
    "boolean": frozenset({"Boolean"}),
    "date": frozenset({"Date"}),
    "timestamp": frozenset({"DateTime"}),
}


def misfits(info: Mapping[str, Any], fields: Mapping[str, str]) -> str | None:
    """Why the one layer of an ``ogrinfo -json`` report lacks what ``fields`` (name to type of
    a tool's field) says; None when it is all there. Which field it is goes to the log only:
    it can be one of a layer that whoever reads this may not see."""
    found = {}
    for item in info["layers"][0].get("fields") or []:
        kind = "Boolean" if item.get("subType") == "Boolean" else str(item.get("type"))
        found[str(item["name"]).lower()] = kind
    # A tool that writes the field "fid" without a thought makes the file's own numbers of it.
    number = str(info["layers"][0].get("fidColumnName") or "fid").lower()
    found.setdefault(number, "Integer64")
    for name, kind in fields.items():
        there = found.get(name.lower())
        if there is None:
            log.warning("the field %r is missing", name)
            return "a field is missing."
        if there not in _FILE_TYPES[kind]:
            log.warning("the field %r is %s, not %s", name, there, kind)
            return "a field has the wrong type."
    return None
