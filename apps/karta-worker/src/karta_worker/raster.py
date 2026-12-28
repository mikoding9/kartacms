"""Raster uploads (D-102 to D-106): opening, inspection, the proposal, the value
encoding and the GDAL commands of ``raster_build``.

Hardening, as for vector ingest (D-059, :mod:`karta_worker.gdal`):

- Each upload extension has one allowed input driver (``-if``), and the driver
  GDAL reports is checked again after opening. VRT and anything with
  subdatasets is refused (D-106).
- ``CPL_VSIL_CURL_ALLOWED_FILENAME`` is the one ``/vsis3/`` object, so no file
  can make GDAL reach another object or a URL.
- PAM is off for plain uploads, so ``-stats`` never writes an ``.aux.xml``
  beside the upload. Inside a zip, PAM and directory listing stay on: the
  sidecars (``.prj``, ``.tfw``, ``.aux.xml``, ``.ige``) are members of the same
  zip, the only object GDAL may read.

The value encoding of data rasters (contract, D-103): ``code = R·65536 + G·256
+ B``, code 0 is nodata, ``value = code · scale + offset``. ``offset`` (nodata)
lies a gap below ``min``, so float32 colour relief on the GPU can tell them
apart, and ``max`` is code 2^24 - 1. The encoding itself runs in
:mod:`karta_worker.dem_encode`, under the image's Python with the GDAL bindings.
"""

from __future__ import annotations

import json
import math
import os
import re
import sqlite3
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any, Literal

from karta_worker import gdal
from karta_worker.brand import APP_NAME

__all__ = [
    "ALLOWED_DRIVERS",
    "MAX_CODE",
    "RASTER_EXTENSIONS",
    "RasterError",
    "RasterLimits",
    "add_overviews_args",
    "cog_args",
    "decode",
    "dem_encoding",
    "encode",
    "encoding_gap",
    "extent_tiles",
    "inspect",
    "mbtiles_args",
    "mbtiles_to_pmtiles",
    "min_zoom_for",
    "native_zoom",
    "percentiles",
    "propose",
    "resolve_settings",
    "zoom_for_resolution",
]

# Upload extension -> the only driver allowed to open it (D-106).
RASTER_EXTENSIONS: dict[str, str] = {
    ".tif": "GTiff",
    ".tiff": "GTiff",
    ".jp2": "JP2OpenJPEG",
    ".img": "HFA",
    ".asc": "AAIGrid",
}
# What GDAL may report after opening. A COG opens as GTiff.
ALLOWED_DRIVERS = frozenset({"GTiff", "COG", "JP2OpenJPEG", "HFA", "AAIGrid"})
FORMAT_NAMES = {
    "GTiff": "GeoTIFF",
    "JP2OpenJPEG": "JPEG 2000",
    "HFA": "Erdas Imagine",
    "AAIGrid": "Arc/Info ASCII Grid",
}
UNSUPPORTED_FORMAT = (
    f"{APP_NAME} cannot process this kind of raster. Upload a GeoTIFF (.tif, .tiff), "
    "JPEG 2000 (.jp2), Erdas Imagine (.img) or Arc/Info ASCII Grid (.asc) file, alone "
    "or zipped with its sidecar files."
)

MAX_CODE = 2**24 - 1
# Web Mercator: metres per pixel at zoom 0 for 256-pixel tiles.
EARTH_CIRCUMFERENCE = 2 * math.pi * 6378137.0
ZOOM0_RESOLUTION = EARTH_CIRCUMFERENCE / 256
MERCATOR_MAX_LAT = 85.05112878

DEFAULT_MAX_PIXELS = 2_500_000_000
DEFAULT_MAX_ZOOM = 22
MAX_PIXELS_ENV = "KARTA_RASTER_MAX_PIXELS"
MAX_ZOOM_ENV = "KARTA_RASTER_MAX_ZOOM"

_ELEVATION_WORDS = re.compile(r"\b(elevation|height|altitude|dem|dtm|dsm)\b")
_ELEVATION_UNITS = {"m", "metre", "metres", "meter", "meters"}
_ELEVATION_NAMES = {"dem", "dtm", "dsm"}


class RasterError(Exception):
    """A failure with a message for people (stored in jobs.error and uploads.error)."""


@dataclass(frozen=True, slots=True)
class RasterLimits:
    max_pixels: int = DEFAULT_MAX_PIXELS
    max_zoom: int = DEFAULT_MAX_ZOOM

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> RasterLimits:
        env = os.environ if env is None else env

        def whole(name: str, default: int, low: int, high: int) -> int:
            value = env.get(name, "").strip()
            if not value:
                return default
            try:
                number = int(value)
            except ValueError as e:
                raise ValueError(f"{name} must be a whole number") from e
            if not low <= number <= high:
                raise ValueError(f"{name} must be between {low} and {high}")
            return number

        return cls(
            max_pixels=whole(MAX_PIXELS_ENV, DEFAULT_MAX_PIXELS, 1, 10**13),
            max_zoom=whole(MAX_ZOOM_ENV, DEFAULT_MAX_ZOOM, 0, 22),
        )


# --- Opening -------------------------------------------------------------------------


def input_driver(filename: str) -> str:
    """The allowed driver for a raster file name, from its extension."""
    driver = RASTER_EXTENSIONS.get(PurePosixPath(filename.lower()).suffix)
    if driver is None:
        raise RasterError(UNSUPPORTED_FORMAT)
    return driver


_SAFE_MEMBER = re.compile(r"^[^\x00-\x1f\x7f\\]+$")


def zip_raster(names: Sequence[str]) -> str:
    """The one raster in a zip (by extension); refuses none or several.

    Member names that could escape the zip and macOS resource files are ignored.
    """
    found = []
    for name in names:
        if name.endswith("/") or name.startswith("/") or not _SAFE_MEMBER.match(name):
            continue
        parts = name.split("/")
        if any(p in ("", ".", "..") for p in parts) or parts[0] == "__MACOSX":
            continue
        if parts[-1].startswith("._"):
            continue
        if PurePosixPath(name.lower()).suffix in RASTER_EXTENSIONS:
            found.append(name)
    if not found:
        raise RasterError(
            "The zip file has no raster in it (.tif, .tiff, .jp2, .img or .asc). "
            + "Zip one raster with its sidecar files."
        )
    if len(found) > 1:
        raise RasterError(
            "The zip file has more than one raster in it. Zip one raster with its sidecar files."
        )
    return found[0]


def read_config(base: Mapping[str, str], *, zipped: bool) -> dict[str, str]:
    """GDAL options for reading an upload: the hardened config, plus PAM per source."""
    config = dict(base)
    if zipped:
        # The sidecars are found by listing the zip's own directory (D-106).
        config["GDAL_DISABLE_READDIR_ON_OPEN"] = "FALSE"
        config["GDAL_PAM_ENABLED"] = "YES"
    else:
        config["GDAL_PAM_ENABLED"] = "NO"
    return config


LOCAL_CONFIG = {
    "GDAL_PAM_ENABLED": "NO",
    "GDAL_VRT_ENABLE_PYTHON": "NO",
    "GDAL_VRT_ENABLE_RAWRASTERBAND": "NO",
}


# --- Inspection ----------------------------------------------------------------------


Stats = Literal["approx", "exact"] | None


def gdalinfo_args(
    source: str, driver: str, config: Mapping[str, str], *, stats: Stats = None, hist: bool = False
) -> list[str]:
    """``approx`` looks at a part of the pixels, ``exact`` reads the whole file."""
    args = ["gdalinfo", *gdal.config_args(config), "-if", driver, "-json", "-nomd"]
    if stats is not None:
        args.append("-stats" if stats == "exact" else "-approx_stats")
    if hist:
        args.append("-hist")
    args.append(source)
    return args


def _crs_name(info: Mapping[str, Any]) -> str | None:
    epsg = (info.get("stac") or {}).get("proj:epsg")
    if isinstance(epsg, int):
        return f"EPSG:{epsg}"
    wkt = str((info.get("coordinateSystem") or {}).get("wkt") or "")
    match = re.match(r'^\s*[A-Z_]+\s*\[\s*"([^"]*)"', wkt)
    return match.group(1) if match else (wkt[:80] or None)


def _bbox(polygon: Mapping[str, Any]) -> list[float]:
    coords = [p for ring in polygon.get("coordinates") or [] for p in ring]
    xs = [float(p[0]) for p in coords]
    ys = [float(p[1]) for p in coords]
    return [min(xs), min(ys), max(xs), max(ys)]


def _number(value: Any) -> float | None:
    if isinstance(value, int | float) and math.isfinite(value):
        return float(value)
    if isinstance(value, str):
        try:
            number = float(value)
        except ValueError:
            return None
        return number if math.isfinite(number) else None
    return None


def _nodata(value: Any) -> float | str | None:
    """Nodata as a number, or ``"nan"`` (JSON has no NaN)."""
    if value is None:
        return None
    if isinstance(value, str) and value.lower() == "nan":
        return "nan"
    if isinstance(value, float) and math.isnan(value):
        return "nan"
    return _number(value)


def inspect(info: Mapping[str, Any], *, driver: str, limits: RasterLimits) -> dict[str, Any]:
    """Check ``gdalinfo -json`` with statistics (D-106); makes ``layers.raster.inspection``."""
    reported = str(info.get("driverShortName") or "")
    if reported not in ALLOWED_DRIVERS or (reported != driver and driver != "GTiff"):
        raise RasterError(f"The file is not a {FORMAT_NAMES.get(driver, driver)} file.")
    metadata = info.get("metadata") or {}
    if metadata.get("SUBDATASETS"):
        raise RasterError(
            "The file holds several rasters. Save the one you need as GeoTIFF and upload that."
        )
    width, height = (int(v) for v in info.get("size") or (0, 0))
    bands = info.get("bands") or []
    if width <= 0 or height <= 0 or not bands:
        raise RasterError(
            "The file has no picture or values in it. Check that you chose the right file."
        )
    if width * height > limits.max_pixels:
        raise RasterError(
            f"The raster has {width * height:,} pixels, and {APP_NAME} accepts at most "
            f"{limits.max_pixels:,}. Cut it into parts, or lower its resolution."
        )
    transform = info.get("geoTransform")
    crs = info.get("coordinateSystem") or {}
    if not transform or not (crs.get("wkt") or crs.get("projjson")):
        raise RasterError(
            "The raster has no georeferencing (a coordinate system and its position). "
            "Set them in the file, or zip it with its .prj and world file, and upload it again."
        )
    extent = info.get("wgs84Extent")
    if not extent:
        raise RasterError(
            "The raster's coordinate system can't be used on a web map. Check that it is the "
            "right one, or save the raster in EPSG:4326 or EPSG:3857, and upload it again."
        )
    w, s, e, n = _bbox(extent)
    if s >= MERCATOR_MAX_LAT or n <= -MERCATOR_MAX_LAT or not (w < e and s < n):
        raise RasterError(
            "The raster lies where a web map can't show it, too close to a pole. If that is "
            "wrong, check its coordinate system and position, then upload it again."
        )
    return {
        "driver": reported,
        "width": width,
        "height": height,
        "bands": [
            {
                "index": int(b.get("band") or i + 1),
                "type": str(b.get("type") or ""),
                "nodata": _nodata(b.get("noDataValue")),
                "min": _number(b.get("minimum")),
                "max": _number(b.get("maximum")),
                "mean": _number(b.get("mean")),
                "colorInterpretation": str(b.get("colorInterpretation") or "Undefined"),
                "hasColorTable": bool((b.get("colorTable") or {}).get("entries")),
                "description": str(b.get("description") or ""),
                "unit": str(b.get("unit") or ""),
            }
            for i, b in enumerate(bands)
        ],
        "crs": _crs_name(info),
        "resolution": [abs(float(transform[1])), abs(float(transform[5]))],
        "extent4326": [
            max(w, -180.0),
            max(s, -MERCATOR_MAX_LAT),
            min(e, 180.0),
            min(n, MERCATOR_MAX_LAT),
        ],
    }


def percentiles(
    band: Mapping[str, Any], low: float = 0.02, high: float = 0.98
) -> tuple[float, float]:
    """The ``low`` and ``high`` quantiles of a band from its ``gdalinfo -hist`` histogram."""
    hist = band.get("histogram") or {}
    buckets = [int(c) for c in hist.get("buckets") or []]
    lo, hi = _number(hist.get("min")), _number(hist.get("max"))
    total = sum(buckets)
    if not buckets or total == 0 or lo is None or hi is None:
        raise RasterError("The band has no values to stretch.")
    width = (hi - lo) / len(buckets)

    def quantile(q: float) -> float:
        target = q * total
        seen = 0
        for i, count in enumerate(buckets):
            if count and seen + count >= target:
                return lo + (i + (target - seen) / count) * width
            seen += count
        return hi

    return quantile(low), quantile(high)


# --- The proposal and the settings -------------------------------------------------------


def _is_rgb(bands: Sequence[Mapping[str, Any]]) -> bool:
    if len(bands) not in (3, 4) or any(b["type"] != "Byte" for b in bands):
        return False
    names = [b["colorInterpretation"] for b in bands]
    return names[:3] == ["Red", "Green", "Blue"] and (len(names) == 3 or names[3] == "Alpha")


def _is_palette(bands: Sequence[Mapping[str, Any]]) -> bool:
    return len(bands) == 1 and bands[0]["type"] == "Byte" and bool(bands[0]["hasColorTable"])


def looks_like_elevation(band: Mapping[str, Any], filename: str) -> bool:
    text = f"{band.get('description') or ''}".lower()
    if _ELEVATION_WORDS.search(text):
        return True
    if str(band.get("unit") or "").strip().lower() in _ELEVATION_UNITS:
        return True
    stem = PurePosixPath(filename.replace("\\", "/")).name.lower()
    return any(t in _ELEVATION_NAMES for t in re.split(r"[^a-z0-9]+", stem))


def looks_categorical(band: Mapping[str, Any]) -> bool:
    """One 8-bit band without a colour table: most likely class codes (land cover)."""
    return band.get("type") == "Byte" and not band.get("hasColorTable")


def propose(inspection: Mapping[str, Any], filename: str) -> dict[str, Any]:
    """The proposed settings (contract): imagery, data or multiband."""
    bands = inspection["bands"]
    if _is_rgb(bands) or _is_palette(bands):
        return {"kind": "imagery"}
    if len(bands) < 3:
        elevation = looks_like_elevation(bands[0], filename)
        proposal: dict[str, Any] = {"kind": "data", "band": 1, "elevation": elevation}
        if looks_categorical(bands[0]) and not elevation:
            proposal["categorical"] = True
        return proposal
    return {"kind": "multiband", "bands": [1, 2, 3], "stretch": "percent"}


def resolve_settings(
    given: Mapping[str, Any] | None, inspection: Mapping[str, Any], filename: str
) -> dict[str, Any]:
    """The settings the build uses: the given ones checked, with defaults, else the proposal."""
    settings = dict(given) if given else propose(inspection, filename)
    bands = inspection["bands"]
    count = len(bands)
    kind = settings.get("kind")
    out: dict[str, Any] = {"kind": kind}
    if kind == "imagery":
        if not (_is_rgb(bands) or _is_palette(bands)):
            raise RasterError(
                "Imagery needs three or four 8-bit bands (red, green, blue and alpha) or one "
                "8-bit band with a colour table. Process this raster as data or multiband."
            )
    elif kind == "data":
        band = int(settings.get("band") or 1)
        if not 1 <= band <= count:
            raise RasterError(f"Band {band} does not exist; the raster has {count}.")
        out["band"] = band
        elevation = settings.get("elevation")
        out["elevation"] = (
            looks_like_elevation(bands[band - 1], filename)
            if elevation is None
            else bool(elevation)
        )
        if settings.get("categorical"):
            if out["elevation"]:
                raise RasterError("A raster cannot be both elevation and categories.")
            out["categorical"] = True
    elif kind == "multiband":
        chosen = [int(b) for b in settings.get("bands") or [1, 2, 3]]
        if len(chosen) != 3:
            raise RasterError("Multiband needs three bands, for red, green and blue.")
        missing = [b for b in chosen if not 1 <= b <= count]
        if missing:
            raise RasterError(f"Band {missing[0]} does not exist; the raster has {count}.")
        out["bands"] = chosen
        out["stretch"] = settings.get("stretch") or "percent"
        if out["stretch"] not in ("minmax", "percent"):
            raise RasterError("The stretch must be minmax or percent.")
    else:
        raise RasterError("The raster kind must be imagery, data or multiband.")
    nodata = settings.get("nodata")
    if nodata is not None:
        out["nodata"] = float(nodata)
    return out


def image_mode(settings: Mapping[str, Any], inspection: Mapping[str, Any]) -> str:
    """``rgb``, ``rgba``, ``palette``, ``multiband`` or ``data``."""
    kind = settings["kind"]
    if kind != "imagery":
        return str(kind)
    bands = inspection["bands"]
    if _is_palette(bands):
        return "palette"
    return "rgba" if len(bands) == 4 else "rgb"


def has_nodata(inspection: Mapping[str, Any], settings: Mapping[str, Any]) -> bool:
    return settings.get("nodata") is not None or any(
        b["nodata"] is not None for b in inspection["bands"]
    )


# --- Zooms -----------------------------------------------------------------------------


def _mercator_x(lon: float) -> float:
    return math.radians(lon) * 6378137.0


def zoom_for_resolution(resolution: float) -> int:
    """The zoom whose pixel size is closest to ``resolution`` (metres), as GDAL's AUTO."""
    if resolution <= 0:
        return 0
    return max(0, round(math.log2(ZOOM0_RESOLUTION / resolution)))


def native_zoom(extent4326: Sequence[float], width: int) -> int:
    """An estimate of the native zoom before warping: the raster's width in Mercator metres."""
    w, _s, e, _n = extent4326
    return zoom_for_resolution((_mercator_x(e) - _mercator_x(w)) / max(width, 1))


def _tile_x(lon: float, z: int) -> int:
    n = 1 << z
    return min(n - 1, max(0, math.floor((lon + 180.0) / 360.0 * n)))


def _tile_y(lat: float, z: int) -> int:
    n = 1 << z
    lat = max(-MERCATOR_MAX_LAT, min(MERCATOR_MAX_LAT, lat))
    r = math.radians(lat)
    y = (1.0 - math.asinh(math.tan(r)) / math.pi) / 2.0 * n
    return min(n - 1, max(0, math.floor(y)))


def extent_tiles(extent4326: Sequence[float], z: int) -> int:
    """How many tiles of zoom ``z`` the extent touches."""
    w, s, e, n = extent4326
    # A hair inside, so an edge on a tile boundary does not count the next tile.
    eps = 1e-9
    xs = _tile_x(e - eps, z) - _tile_x(w + eps, z) + 1
    ys = _tile_y(s + eps, z) - _tile_y(n - eps, z) + 1
    return max(1, xs) * max(1, ys)


def min_zoom_for(extent4326: Sequence[float], max_zoom: int) -> int:
    """The highest zoom at which the whole raster fits in 4 tiles or fewer (contract)."""
    for z in range(max_zoom, -1, -1):
        if extent_tiles(extent4326, z) <= 4:
            return z
    return 0


# Below the levels GDAL writes: GDAL stops where the raster fits in one tile,
# so the worker cuts the lower levels itself, down to the zoom where the raster
# is still LOW_ZOOM_PIXELS across. Each level is one to four tiles.
LOW_ZOOM_PIXELS = 8
MERCATOR_HALF = EARTH_CIRCUMFERENCE / 2


def _mercator_y(lat: float) -> float:
    lat = max(-MERCATOR_MAX_LAT, min(MERCATOR_MAX_LAT, lat))
    return math.asinh(math.tan(math.radians(lat))) * 6378137.0


def low_zoom_floor(extent4326: Sequence[float]) -> int:
    """The lowest zoom at which the raster's larger side is ``LOW_ZOOM_PIXELS`` or more."""
    w, s, e, n = extent4326
    size = max(_mercator_x(e) - _mercator_x(w), _mercator_y(n) - _mercator_y(s))
    if size <= 0:
        return 0
    return max(0, math.ceil(math.log2(LOW_ZOOM_PIXELS * ZOOM0_RESOLUTION / size)))


def extent_tile_list(extent4326: Sequence[float], z: int) -> list[tuple[int, int]]:
    """The (x, y) of the zoom ``z`` tiles the extent touches, XYZ rows."""
    w, s, e, n = extent4326
    eps = 1e-9
    return [
        (x, y)
        for x in range(_tile_x(w + eps, z), _tile_x(e - eps, z) + 1)
        for y in range(_tile_y(n - eps, z), _tile_y(s + eps, z) + 1)
    ]


def tile_bounds_3857(z: int, x: int, y: int) -> tuple[float, float, float, float]:
    """A tile's upper left x, upper left y, lower right x, lower right y in EPSG:3857."""
    size = 2 * MERCATOR_HALF / (1 << z)
    return (
        -MERCATOR_HALF + x * size,
        MERCATOR_HALF - y * size,
        -MERCATOR_HALF + (x + 1) * size,
        MERCATOR_HALF - (y + 1) * size,
    )


def low_tile_args(
    mbtiles: Path,
    out: Path,
    *,
    z: int,
    x: int,
    y: int,
    tile_format: str,
    dem: bool,
    resampling: str,
) -> list[str]:
    """One tile below GDAL's levels, read from the MBTiles' own lowest level.

    Outside the raster the MBTiles reads as 0 with alpha 0: transparent for
    imagery, and code 0 (nodata) for dem, which keeps red, green and blue only.
    """
    args = ["gdal_translate", *gdal.config_args(LOCAL_CONFIG), "-of", tile_format.upper()]
    if dem:
        args += ["-b", "1", "-b", "2", "-b", "3"]
    if tile_format == "webp":
        args += ["-co", "QUALITY=90"]
    args += [
        "-r",
        resampling,
        "-projwin",
        *(repr(v) for v in tile_bounds_3857(z, x, y)),
        "-outsize",
        "256",
        "256",
        str(mbtiles),
        str(out),
    ]
    return args


def mbtiles_lowest_zoom(mbtiles: Path) -> int | None:
    conn = sqlite3.connect(f"file:{mbtiles}?mode=ro", uri=True)
    try:
        row = conn.execute("SELECT min(zoom_level) FROM tiles").fetchone()
    finally:
        conn.close()
    return None if row is None or row[0] is None else int(row[0])


def mbtiles_add_tiles(mbtiles: Path, tiles: Sequence[tuple[int, int, int, Path]]) -> None:
    """Inserts (z, x, y, file) tiles, y in XYZ, into the MBTiles (TMS rows)."""
    conn = sqlite3.connect(str(mbtiles))
    try:
        with conn:
            conn.executemany(
                "INSERT OR REPLACE INTO tiles (zoom_level, tile_column, tile_row, tile_data) "
                "VALUES (?, ?, ?, ?)",
                [(z, x, (1 << z) - 1 - y, path.read_bytes()) for z, x, y, path in tiles],
            )
            if tiles:
                low = min(t[0] for t in tiles)
                conn.execute("UPDATE metadata SET value = ? WHERE name = 'minzoom'", (str(low),))
    finally:
        conn.close()


# --- GDAL commands ------------------------------------------------------------------------


def nodata_vrt_args(
    source: str, driver: str, config: Mapping[str, str], nodata: float, out: Path
) -> list[str]:
    """A local VRT over the upload with the nodata override (our own file, read as VRT)."""
    return [
        "gdal_translate",
        *gdal.config_args(config),
        "-if",
        driver,
        "-of",
        "VRT",
        "-a_nodata",
        repr(float(nodata)),
        source,
        str(out),
    ]


def cog_args(
    *,
    source: str,
    driver: str,
    config: Mapping[str, str],
    out: Path,
    mode: str,
    settings: Mapping[str, Any],
    nodata: bool,
    zoom_level: int | None,
    stretch: Sequence[tuple[float, float]] | None = None,
    float_data: bool = False,
) -> list[str]:
    """Warp to EPSG:3857 and write the canonical COG (contract, step 1)."""
    args = ["gdal_translate", *gdal.config_args(config), "-if", driver]
    compress = ["-co", "COMPRESS=DEFLATE", "-co", "PREDICTOR=2"]
    warp = "bilinear"
    overview = "AVERAGE"
    if mode == "rgb" and not nodata:
        compress = ["-co", "COMPRESS=JPEG", "-co", "QUALITY=90"]
    elif mode == "palette":
        args += ["-expand", "rgba"]
        warp, overview = "nearest", "NEAREST"
    elif mode == "multiband":
        bands = list(settings["bands"])
        args += [
            "-b",
            str(bands[0]),
            "-b",
            str(bands[1]),
            "-b",
            str(bands[2]),
            "-b",
            f"mask,{bands[0]}",
        ]
        for i, (lo, hi) in enumerate(stretch or [], start=1):
            if hi <= lo:
                hi = lo + 1
            args += [f"-scale_{i}", repr(float(lo)), repr(float(hi)), "0", "255"]
        args += ["-ot", "Byte", "-a_nodata", "none", "-colorinterp", "red,green,blue,alpha"]
    elif mode == "data":
        args += ["-b", str(settings["band"])]
        if settings.get("categorical"):
            # Class codes: never blend two codes into a third (D-103).
            warp, overview = "nearest", "NEAREST"
        if float_data:
            compress = ["-co", "COMPRESS=DEFLATE", "-co", "PREDICTOR=3"]
    args += [
        "-of",
        "COG",
        "-co",
        "TILING_SCHEME=GoogleMapsCompatible",
        "-co",
        "BLOCKSIZE=256",
        "-co",
        "OVERVIEWS=AUTO",
        "-co",
        f"WARP_RESAMPLING={warp}",
        "-co",
        f"OVERVIEW_RESAMPLING={overview}",
        "-co",
        "BIGTIFF=IF_SAFER",
        "-co",
        "NUM_THREADS=ALL_CPUS",
        *compress,
    ]
    if zoom_level is not None:
        args += ["-co", f"ZOOM_LEVEL={zoom_level}"]
    args += [source, str(out)]
    return args


def mbtiles_args(
    *, source: Path, out: Path, tile_format: str, add_mask: bool, bounds: Sequence[float], name: str
) -> list[str]:
    """Display tiles at the COG's zoom (contract, step 3). The grids match, so nearest."""
    args = ["gdal_translate", *gdal.config_args(LOCAL_CONFIG), "-of", "MBTiles"]
    if add_mask:
        args += ["-b", "1", "-b", "2", "-b", "3", "-b", "mask"]
    args += [
        "-co",
        f"TILE_FORMAT={tile_format.upper()}",
        "-co",
        "RESAMPLING=NEAREST",
        "-co",
        "BLOCKSIZE=256",
        "-co",
        "BOUNDS=" + ",".join(f"{v:.8f}" for v in bounds),
        "-co",
        f"NAME={name}",
    ]
    if tile_format == "webp":
        args += ["-co", "QUALITY=90"]
    args += [str(source), str(out)]
    return args


def add_overviews_args(mbtiles: Path, *, resampling: str, levels: int) -> list[str]:
    """The lower zooms, ``levels`` of them, with ``resampling`` (nearest for dem)."""
    factors = [str(2**i) for i in range(1, levels + 1)]
    return ["gdaladdo", *gdal.config_args(LOCAL_CONFIG), "-r", resampling, str(mbtiles), *factors]


# --- The value encoding ---------------------------------------------------------------


def encoding_gap(minimum: float, maximum: float) -> float:
    """The gap between nodata (code 0) and ``min``, wide enough for float32 on the GPU."""
    span = maximum - minimum if maximum > minimum else 1.0
    return max(span * 1e-3, abs(minimum) * 1e-5, 1e-6)


def dem_encoding(minimum: float, maximum: float) -> dict[str, float]:
    """``{scale, offset}`` (contract): ``offset`` (code 0, nodata) lies a gap below ``min``,
    and ``max`` is code 2^24 - 1."""
    offset = minimum - encoding_gap(minimum, maximum)
    return {"scale": (maximum - offset) / MAX_CODE, "offset": offset}


def encode(value: float | None, enc: Mapping[str, float]) -> tuple[int, int, int]:
    """One value as ``(R, G, B)``; None and NaN are nodata (code 0)."""
    if value is None or math.isnan(value):
        return (0, 0, 0)
    code = round((value - enc["offset"]) / enc["scale"])
    code = min(MAX_CODE, max(1, code))
    return (code >> 16) & 255, (code >> 8) & 255, code & 255


def decode(r: int, g: int, b: int, enc: Mapping[str, float]) -> float | None:
    """The value of a pixel, or None for nodata (code 0)."""
    code = r * 65536 + g * 256 + b
    if code == 0:
        return None
    return code * enc["scale"] + enc["offset"]


def maplibre_source(enc: Mapping[str, float]) -> dict[str, Any]:
    """The raster-dem source options that decode the tiles in MapLibre."""
    scale = enc["scale"]
    return {
        "type": "raster-dem",
        "encoding": "custom",
        "redFactor": 65536 * scale,
        "greenFactor": 256 * scale,
        "blueFactor": scale,
        "baseShift": -enc["offset"],
        "tileSize": 256,
    }


def encode_args(python: str, script: Path, cog: Path, out: Path) -> list[str]:
    return [python, "-I", str(script), str(cog), str(out)]


def parse_encode_output(stdout: str) -> dict[str, float]:
    """The last JSON line ``dem_encode`` prints: ``{min, max, scale, offset}``."""
    for line in reversed(stdout.splitlines()):
        line = line.strip()
        if line.startswith("{"):
            data = json.loads(line)
            return {k: float(data[k]) for k in ("min", "max", "scale", "offset")}
    raise ValueError("dem_encode printed no result")


# --- PMTiles --------------------------------------------------------------------------


def mbtiles_to_pmtiles(
    mbtiles: Path, out: Path, *, should_stop: Callable[[], bool] = lambda: False
) -> dict[str, Any]:
    """Convert with the ``pmtiles`` package's writer (D-102), checking ``should_stop``.

    Returns the MBTiles metadata, with ``minzoom`` and ``maxzoom`` taken from
    the tiles themselves.
    """
    from pmtiles.convert import mbtiles_to_header_json
    from pmtiles.tile import zxy_to_tileid
    from pmtiles.writer import write

    conn = sqlite3.connect(f"file:{mbtiles}?mode=ro", uri=True)
    try:
        metadata = {str(k): str(v) for k, v in conn.execute("SELECT name, value FROM metadata")}
        zooms = conn.execute("SELECT min(zoom_level), max(zoom_level) FROM tiles").fetchone()
        if zooms is None or zooms[0] is None:
            raise RasterError("No tiles were made from the raster.")
        metadata["minzoom"], metadata["maxzoom"] = str(zooms[0]), str(zooms[1])
        ids = []
        for z, x, row in conn.execute("SELECT zoom_level, tile_column, tile_row FROM tiles"):
            ids.append((zxy_to_tileid(z, x, (1 << z) - 1 - row), z, x, row))
        ids.sort()
        with write(str(out)) as writer:
            for n, (tile_id, z, x, row) in enumerate(ids):
                if n % 256 == 0 and should_stop():
                    raise InterruptedError
                data = conn.execute(
                    "SELECT tile_data FROM tiles WHERE zoom_level = ? AND tile_column = ? "
                    "AND tile_row = ?",
                    (z, x, row),
                ).fetchone()[0]
                writer.write_tile(tile_id, bytes(data))
            header, json_metadata = mbtiles_to_header_json(dict(metadata))
            writer.finalize(header, json_metadata)
    finally:
        conn.close()
    return metadata
