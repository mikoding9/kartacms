"""The raster side of a recipe (D-256): slope, contours and numbers over areas, with GDAL.

**The original upload is read**, with the band and the nodata value of the layer's settings,
never the tiles made from it: those are Web Mercator, where a metre at 60 degrees north is
two on the map, so that a slope comes out half as steep.

Each raster is first written to the worker's disk as one band of floating-point numbers that
is NaN wherever there is no value: outside its mask, at its nodata value, and where it was NaN
already. The tools that follow then need to know only that one mark.

Values stay as the file has them, as on the map and in its legend. Only a slope needs metres:
there the band's unit and scale count.

GDAL may still change its ``gdal raster`` commands (``zonal-stats``, ``reclassify`` and
``polygonize`` here); ``test_recipe_raster_integration.py`` holds what is relied on.
"""

from __future__ import annotations

import json
import math
import os
import re
import shutil
import sqlite3
import struct
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import closing
from dataclasses import dataclass, field, replace
from decimal import Decimal
from itertools import pairwise
from pathlib import Path
from typing import Any, Protocol

from karta_worker import gdal, messages, raster
from karta_worker.raster import RasterError, RasterLimits
from karta_worker.recipes import BAND, ContoursStep, RasterLayer, RecipeError
from karta_worker.storage import Storage
from karta_worker.tasks.raster_build import Source, open_upload
from karta_worker.vector_files import LOCAL_CONFIG, IngestError

__all__ = [
    "DEFAULT_MAX_PIXELS",
    "MAX_LEVELS",
    "MAX_PIXELS_ENV",
    "Grid",
    "RasterWork",
    "contours_so_far",
    "edges",
    "height_unit",
    "max_pixels_from_env",
    "slope_system",
    "zonal_rows",
]

MAX_PIXELS_ENV = "KARTA_RECIPE_MAX_PIXELS"
DEFAULT_MAX_PIXELS = 250_000_000
MAX_LEVELS = 200
MAX_SLOPE_DEGREES = 20
"""How far a raster may reach for a slope: farther from its centre, an equal-area system
stretches one direction by more than one part in a hundred."""
WORLD = 20_037_508.35
"""Metres from the middle of a Mercator map to its end."""
MEMORY = {"GDAL_CACHEMAX": "256"}
WARP_MEMORY = ["-wm", "256"]
CHUNK = "256MB"
_TIFF_OPTIONS = ("TILED=YES", "COMPRESS=DEFLATE", "ZLEVEL=1", "BIGTIFF=IF_SAFER")
_TIFF = ["-of", "GTiff", *(word for option in _TIFF_OPTIONS for word in ("-co", option))]

NO_FILE = (
    "The original file of the raster is not here any more. Upload it again to the raster layer, "
    "then run the recipe again."
)
UNREADABLE = "The original file of the raster could not be read. It may be damaged."
NO_VALUES = "The raster has no values here: every cell is empty."
NO_CONTOURS = (
    "The contours could not be drawn. Fewer levels, or a smoother or smaller raster, can help."
)
ENDLESS = "The raster has cells without an end to their value (infinity). Mark them as empty."
TOO_WIDE = (
    f"The raster is wider or higher than {MAX_SLOPE_DEGREES} degrees, which is too large to work "
    "out how steep it is. Use a part of it."
)
PAST_THE_EDGE = (
    "The raster goes past 180 degrees east or west. Cut it there, save both parts with "
    "longitudes from -180 to 180, and use one of them."
)


class Run(Protocol):
    """Runs one of GDAL's tools within the limits of the recipe."""

    def __call__(
        self,
        args: Sequence[str],
        config: Mapping[str, str],
        *,
        failed: str,
        writes: Path | None = None,
        contours: bool = False,
    ) -> gdal.ToolResult: ...


@dataclass(frozen=True, slots=True)
class Grid:
    """A raster on the worker's disk, one band, NaN where it is empty."""

    path: Path
    system: str
    """Its coordinate system, for ``-t_srs``."""
    boxes: tuple[tuple[float, float, float, float], ...]
    """Around it in degrees, with room to spare; two where it lies across 180 degrees."""
    cells: int


@dataclass(slots=True)
class _Opened:
    source: Source
    info: Mapping[str, Any]
    band: int
    projected: Mapping[str, Any] | None
    """The projected system as PROJJSON; None for longitude and latitude."""
    extent: tuple[float, float, float, float]
    """In degrees. Its east is more than 180 where the raster lies across that."""

    @property
    def facts(self) -> Mapping[str, Any]:
        return self.info["bands"][self.band - 1]

    @property
    def turned(self) -> bool:
        """Whether its rows and columns don't run along the axes."""
        return bool(self.info["geoTransform"][2] or self.info["geoTransform"][4])

    @property
    def cells(self) -> int:
        return int(self.info["size"][0]) * int(self.info["size"][1])


# --- Numbers ----------------------------------------------------------------------------------

_METRES = {
    **dict.fromkeys(("m", "metre", "metres", "meter", "meters"), 1.0),
    **dict.fromkeys(("ft", "foot", "feet"), 0.3048),
    **dict.fromkeys(("us-ft", "ftus", "us survey foot", "us survey feet"), 1200 / 3937),
    **dict.fromkeys(("km", "kilometre", "kilometres", "kilometer", "kilometers"), 1000.0),
    **dict.fromkeys(("dm", "decimetre", "decimetres", "decimeter", "decimeters"), 0.1),
    **dict.fromkeys(("cm", "centimetre", "centimetres", "centimeter", "centimeters"), 0.01),
    **dict.fromkeys(("mm", "millimetre", "millimetres", "millimeter", "millimeters"), 0.001),
}


def height_unit(unit: str) -> float | None:
    """The metres in a band's unit; None when it has none that we know."""
    return _METRES.get(unit.strip().lower())


# Projections that stretch the ground more the farther it is from the equator, or from one
# other latitude. All others are taken to be made for the place they are used in.
_STRETCHED = re.compile(
    r"popular visualisation pseudo mercator|mercator\b|equidistant cylindrical"
    r"|lambert cylindrical equal area",
    re.I,
)


def _projected(system: Mapping[str, Any]) -> Mapping[str, Any] | None:
    """The projected part of a PROJJSON system, if it has one."""
    kind = system.get("type")
    if kind == "CompoundCRS":
        return _projected(system["components"][0])
    if kind == "BoundCRS":
        return _projected(system["source_crs"])
    return system if kind == "ProjectedCRS" else None


def _is_stretched(projected: Mapping[str, Any]) -> bool:
    # At its start: "Transverse Mercator" is another thing.
    return _STRETCHED.match(str(projected["conversion"]["method"]["name"])) is not None


def _ground_unit(projected: Mapping[str, Any]) -> float:
    """The metres in one step of the grid's coordinates."""
    unit = projected["coordinate_system"]["axis"][0].get("unit", "metre")
    return float(unit["conversion_factor"]) if isinstance(unit, dict) else 1.0


def _extent(
    info: Mapping[str, Any], projected: Mapping[str, Any] | None, known: Sequence[float]
) -> tuple[float, float, float, float]:
    """``known`` is the smallest and largest of the corners' degrees, which is the whole
    world for a small raster across 180."""
    w, s, e, n = known
    if projected is None or e - w <= 180:
        return w, s, e, n
    places = ("upperLeft", "lowerLeft", "lowerRight", "upperRight")  # as gdalinfo has the ring
    xs = [info["cornerCoordinates"][place][0] for place in places]
    lons = [float(point[0]) for point in info["wgs84Extent"]["coordinates"][0][:4]]
    east = [lon + 360 if lon < 0 else lon for lon in lons]
    if _is_stretched(projected):
        # Such a map can really be the whole world: then its left side is in the west.
        across = lons[xs.index(min(xs))] > lons[xs.index(max(xs))]
    else:
        across = max(east) - min(east) < e - w
    return (min(east), s, max(east), n) if across else (w, s, e, n)


def _past_the_edge(info: Mapping[str, Any], projected: Mapping[str, Any] | None) -> bool:
    """Whether some of it lies beyond the end of its system, by more than a cell. What is
    asked for there would be looked for at the other end, and not be found."""
    if projected is None:
        end = 180.0
    elif _is_stretched(projected):
        end = WORLD / _ground_unit(projected)
    else:
        return False
    corners = info["cornerCoordinates"]
    xs = [corners[p][0] for p in ("upperLeft", "lowerLeft", "lowerRight", "upperRight")]
    step = abs(info["geoTransform"][1]) + abs(info["geoTransform"][2])
    return max(map(abs, xs)) > end + step


def slope_system(extent: Sequence[float]) -> str:
    """Equal-area, centred on the raster: right in every direction at its centre, and to one
    part in a hundred 10 degrees away."""
    w, s, e, n = extent
    middle = (w + e) / 2
    centre = f"+lat_0={(s + n) / 2:.6f} +lon_0={middle - 360 if middle > 180 else middle:.6f}"
    return f"+proj=laea {centre} +datum=WGS84 +units=m +no_defs"


def edges(interval: float, low: float, high: float) -> list[float]:
    """The multiples of ``interval`` that enclose the values, so that each area between two of
    them has both its limits. Exact in decimals: 0.1 three times is 0.3."""
    step = Decimal(repr(interval))
    first = math.floor(Decimal(repr(low)) / step)
    last = math.floor(Decimal(repr(high)) / step) + 1
    within = last - math.ceil(Decimal(repr(low)) / step)
    if within > MAX_LEVELS:
        raise RecipeError(
            f"This distance between two levels gives {within:,} levels here, and at most "
            f"{MAX_LEVELS} are possible. Choose a larger one."
        )
    return [float(step * n) for n in range(first, last + 1)]


# --- The work ---------------------------------------------------------------------------------


@dataclass(slots=True)
class RasterWork:
    run: Run
    storage: Storage
    tmp: Path
    max_pixels: int = DEFAULT_MAX_PIXELS
    unit_assumed: bool = False
    """A height without a unit was taken for metres."""
    _opened: dict[str, _Opened] = field(default_factory=dict)
    _grids: dict[tuple[str, str], Grid] = field(default_factory=dict)

    # --- The file ---

    def _open(self, layer: RasterLayer) -> _Opened:
        if layer.id in self._opened:
            return self._opened[layer.id]
        try:
            self.storage.head(layer.storage_key)
            source = open_upload(self.storage, layer.storage_key, layer.filename, layer.size)
        except FileNotFoundError as e:
            raise RecipeError(NO_FILE) from e
        except (RasterError, IngestError) as e:
            raise RecipeError(UNREADABLE) from e
        args = raster.gdalinfo_args(source.path, source.driver, source.config)
        info = _json(self.run(args, source.config, failed=UNREADABLE))
        width, height = (int(v) for v in info.get("size") or (0, 0))
        if width * height > self.max_pixels:
            raise RecipeError(
                f"The raster has {width * height:,} cells, and a recipe can use one of at most "
                f"{self.max_pixels:,}. Use a part of it or a coarser one, or "
                f"{messages.more_time(MAX_PIXELS_ENV)}."
            )
        try:
            limits = RasterLimits(max_pixels=self.max_pixels)
            inspection = raster.inspect(info, driver=source.driver, limits=limits)
        except RasterError as e:
            raise RecipeError(UNREADABLE) from e
        if layer.band > len(inspection["bands"]):
            raise RecipeError(UNREADABLE)
        self._check_disk(width * height)
        system = _projected((info.get("stac") or {}).get("proj:projjson") or {})
        if _past_the_edge(info, system):
            raise RecipeError(PAST_THE_EDGE)
        extent = _extent(info, system, inspection["extent4326"])
        opened = _Opened(source, info, layer.band, system, extent)
        self._opened[layer.id] = opened
        return opened

    def _check_disk(self, cells: int) -> None:
        # Two copies of 8 bytes a cell: the values and what is worked out from them.
        needs, free = 16 * cells, shutil.disk_usage(self.tmp).free
        if free < needs:
            raise RecipeError(
                "The server has too little free disk space for this raster: it needs "
                f"{messages.size_text(needs)} and has {messages.size_text(free)}. Run the recipe "
                "again later, or ask whoever runs this server to make room."
            )

    def _write(self, layer: RasterLayer, opened: _Opened, system: str | None) -> Grid:
        """The band as numbers with NaN for empty; warped where a system is given."""
        out = self.tmp / f"grid-{len(self._grids)}.tif"
        kind = str(opened.facts.get("type"))
        small = kind in ("Byte", "Int8", "UInt16", "Int16", "Float16", "Float32")
        config = {**opened.source.config, **MEMORY}
        args = ["gdalwarp", *gdal.config_args(config), "-if", opened.source.driver]
        args += ["-b", str(layer.band)]
        if layer.nodata is not None:
            args += ["-srcnodata", repr(_as_stored(layer.nodata, kind))]
        # Without -t_srs a grid stays as it is, cell for cell, but for one that is turned.
        args += ["-t_srs", system, "-r", "bilinear"] if system else ["-r", "near"]
        args += ["-ot", "Float32" if small else "Float64", "-dstnodata", "nan", "-ovr", "NONE"]
        args += WARP_MEMORY
        cells = opened.cells
        if system or opened.turned:
            # GDAL chooses the cells of the new grid, and there can be far more of them.
            draft = self.tmp / "draft.vrt"
            self.run(
                [*args, "-of", "VRT", opened.source.path, str(draft)], config, failed=UNREADABLE
            )
            size = re.search(r'rasterXSize="(\d+)" rasterYSize="(\d+)"', draft.read_text("utf-8"))
            if size is None:  # pragma: no cover
                raise RecipeError(UNREADABLE)
            draft.unlink()
            cells = int(size[1]) * int(size[2])
            if cells > self.max_pixels:
                raise RecipeError(
                    f"The raster would have {cells:,} cells once it is laid out evenly on the "
                    f"ground, and a recipe can use at most {self.max_pixels:,}. Use a part of it, "
                    "or save it with cells that are about as wide as they are high."
                )
            self._check_disk(cells)
        self.run(
            [*args, *_TIFF, opened.source.path, str(out)], config, failed=UNREADABLE, writes=out
        )
        if any(b.get("colorInterpretation") == "Alpha" for b in opened.info["bands"]):
            # Its empty cells are NaN by now. gdalwarp hands the alpha band on all the same.
            both, out = out, out.with_name(f"one-{out.name}")
            args = ["gdal_translate", *gdal.config_args(LOCAL_CONFIG), "-b", "1", "-mask", "none"]
            self.run(
                [*args, *_TIFF, str(both), str(out)], LOCAL_CONFIG, failed=UNREADABLE, writes=out
            )
            both.unlink()
        wkt = str(opened.info["coordinateSystem"]["wkt"])
        return Grid(out, system or wkt, self._boxes(opened), cells)

    def _boxes(self, opened: _Opened) -> tuple[tuple[float, float, float, float], ...]:
        # From its corners only: a side can bulge, the more the larger the raster is.
        w, s, e, n = opened.extent
        room = 1 + max(e - w, n - s) / 2
        south, north = max(-90, s - room), min(90, n + room)
        if e > 180:
            west, east = max(0, w - room), min(0, e - 360 + room)
            return (west, south, 180, north), (-180, south, east, north)
        return ((max(-180, w - room), south, min(180, e + room), north),)

    def values(self, layer: RasterLayer) -> Grid:
        """The raster in its own grid."""
        key = (layer.id, "value")
        if key not in self._grids:
            self._grids[key] = self._write(layer, self._open(layer), None)
        return self._grids[key]

    def slope(self, layer: RasterLayer, unit: str) -> Grid:
        """How steep it is, in degrees or percent. Its outermost cells, and those beside an
        empty one, are empty: a slope needs all eight neighbours.

        A projected grid stays as it is: it was made for the place. Longitude and latitude,
        and Mercator, are warped first: a cell there has not the same size on the ground
        in both directions, or not the size that its coordinates say. A grid that is turned is
        warped too, within its own system: gdaldem takes rows for west to east. After that the cells
        within one of an edge can be off a little, since beyond the edge there is nothing to
        work out a value between two cells from.
        """
        key = (layer.id, unit)
        if key in self._grids:
            return self._grids[key]
        opened = self._open(layer)
        extent = opened.extent
        if max(extent[2] - extent[0], extent[3] - extent[1]) > MAX_SLOPE_DEGREES:
            raise RecipeError(TOO_WIDE)
        ground, system = 1.0, None
        if opened.projected is None or _is_stretched(opened.projected):
            system = slope_system(extent)
        else:
            ground = _ground_unit(opened.projected)
            if opened.turned:
                system = str(opened.info["coordinateSystem"]["wkt"])
        if system is None:
            grid = self.values(layer)
        else:
            if (layer.id, "warped") not in self._grids:
                self._grids[(layer.id, "warped")] = self._write(layer, opened, system)
            grid = self._grids[(layer.id, "warped")]
        metres = height_unit(str(opened.facts.get("unit") or ""))
        self.unit_assumed = self.unit_assumed or metres is None
        height = (metres or 1.0) * abs(float(opened.facts.get("scale") or 1.0))
        out = self.tmp / f"grid-{len(self._grids)}.tif"
        config = {**LOCAL_CONFIG, **MEMORY}
        args = ["gdaldem", "slope", str(grid.path), str(out), *gdal.config_args(config)]
        args += ["-s", repr(ground / height), *(["-p"] if unit == "percent" else []), *_TIFF]
        self.run(args, config, failed="How steep it is could not be worked out.", writes=out)
        self._grids[key] = replace(grid, path=out)
        return self._grids[key]

    def for_tool(self, layer: RasterLayer) -> Path:
        """One band for a custom tool, its cells and their type as in the file."""
        opened = self._open(layer)
        if "PER_DATASET" in (opened.facts.get("mask") or {}).get("flags", []):
            return self.values(layer).path  # a tool looks for a nodata value, not for a mask
        out = self.tmp / f"tool-{layer.id}.tif"
        if not out.exists():
            config = {**opened.source.config, **MEMORY}
            args = ["gdal_translate", *gdal.config_args(config), "-if", opened.source.driver]
            args += ["-b", str(layer.band)]
            if layer.nodata is not None:
                args += ["-a_nodata", repr(_as_stored(layer.nodata, str(opened.facts.get("type"))))]
            args += [*_TIFF, opened.source.path, str(out)]
            self.run(args, config, failed=UNREADABLE, writes=out)
        return out

    # --- What comes out of it ---

    def contours(
        self, grid: Grid, step: ContoursStep, out: Path
    ) -> tuple[list[float], list[float]]:
        """Lines with ``level``, or areas with the number of their band, in cells instead of
        coordinates. Gives the levels, and the geotransform that makes coordinates of cells."""
        most = self.max_pixels * 2 // 5
        if step.as_ == "areas" and grid.cells > most:
            raise RecipeError(
                f"The raster has {grid.cells:,} cells here, and areas can be drawn from at most "
                f"{most:,}. Use a smaller or coarser raster, or lines instead of areas."
            )
        info, low, high = self._range(grid)
        levels = step.levels or edges(step.interval or 0, low, high)
        if step.as_ == "areas":
            self._areas(grid, levels, out, low=low, single=info["bands"][0]["type"] == "Float32")
        else:
            config = {**LOCAL_CONFIG, **MEMORY}
            args = ["gdal_contour", *gdal.config_args(config), "-a", "level"]
            for level in levels:
                args += ["-fl", _plain(level)]
            args += ["-nln", "contours", "-f", "GPKG", "-lco", "SPATIAL_INDEX=NO"]
            args += [str(grid.path), str(out)]
            self.run(args, config, failed=NO_CONTOURS, writes=out, contours=True)
        return levels, [float(v) for v in info["geoTransform"]]

    def _areas(
        self, grid: Grid, levels: Sequence[float], out: Path, *, low: float, single: bool
    ) -> None:
        """The cells between two levels, one area for all that hang together. A value that is
        a level belongs to the area above it.

        Not ``gdal_contour -p``, which would round them off: its time grows with the square of
        the number of areas, to minutes for a slope of 2,000 by 2,000 cells.
        """
        if single:
            # A cell that says 0.7 holds the nearest number of 4 bytes, just below the level.
            levels = [_as_stored(level, "Float32") for level in levels]
        # From below the smallest value, not from -inf: gdaldem's empty cells are -9999.
        under = sum(level <= low for level in levels)
        limits = [_plain(low - 1), *map(_plain, levels[under:]), "inf"]
        bands = [f"[{a},{b})={n}" for n, (a, b) in enumerate(pairwise(limits), under + 1)]
        mapping, classes = self.tmp / "bands.txt", self.tmp / "bands.tif"
        counted = self.tmp / "bands.vrt"
        mapping.write_text("\n".join([*bands, "NO_DATA=NO_DATA"]), encoding="utf-8")
        config = {**LOCAL_CONFIG, **MEMORY}
        options = [a for k, v in config.items() for a in ("--config", f"{k}={v}")]
        args = ["gdal", "raster", "reclassify", *options, "--mapping", f"@{mapping}"]
        args += ["--ot", "Float32", "-f", "GTiff"]  # the only kind with NaN
        args += [word for option in _TIFF_OPTIONS for word in ("--co", option)]
        args += [str(grid.path), str(classes)]
        self.run(args, config, failed=NO_CONTOURS, writes=classes)
        args = ["gdal_translate", *gdal.config_args(config), "-q", "-of", "VRT"]
        args += ["-a_gt", "0", "1", "0", "0", "0", "-1", str(classes), str(counted)]
        self.run(args, config, failed=NO_CONTOURS)
        args = ["gdal", "raster", "polygonize", *options, "--attribute-name", BAND]
        args += ["--output-layer", "contours", "--lco", "SPATIAL_INDEX=NO", "-f", "GPKG"]
        args += [str(counted), str(out)]
        self.run(args, config, failed=NO_CONTOURS, writes=out, contours=True)
        classes.unlink()

    def _range(self, grid: Grid) -> tuple[Mapping[str, Any], float, float]:
        args = ["gdalinfo", *gdal.config_args({**LOCAL_CONFIG, **MEMORY}), "-json", "-stats"]
        info = _json(self.run([*args, str(grid.path)], LOCAL_CONFIG, failed=UNREADABLE))
        found = (info["bands"][0].get("metadata") or {}).get("") or {}
        if "STATISTICS_MINIMUM" not in found:
            raise RecipeError(NO_VALUES)
        low, high = float(found["STATISTICS_MINIMUM"]), float(found["STATISTICS_MAXIMUM"])
        if not (math.isfinite(low) and math.isfinite(high)):
            raise RecipeError(ENDLESS)
        return info, low, high

    def zonal(
        self, grid: Grid, zones: Path, out: Path, stats: Sequence[str], *, touched: bool = False
    ) -> None:
        """Numbers over the cells whose centre lies in an area (``touched``: over all that it
        touches). ``zones`` has the layer ``zones`` with the field ``zone``."""
        config = {**LOCAL_CONFIG, **MEMORY}
        args = ["gdal", "raster", "zonal-stats"]
        args += [a for k, v in config.items() for a in ("--config", f"{k}={v}")]
        args += ["--zones", str(zones), "--zones-layer", "zones", "--include-field", "zone"]
        args += ["--stat", ",".join(dict.fromkeys(["count", *stats]))]
        args += ["--pixels", "all-touched" if touched else "default", "--chunk-size", CHUNK]
        args += ["--output-layer", "stats", "-f", "GPKG", str(grid.path), str(out)]
        self.run(args, config, failed="The numbers could not be worked out.", writes=out)


def _as_stored(value: float, kind: str) -> float:
    """The number that a cell of this type holds for it: -99.9 has no exact one in 4 bytes,
    and an empty cell is found by comparing."""
    size = {"Float16": "e", "Float32": "f"}.get(kind)
    try:
        return struct.unpack(size, struct.pack(size, value))[0] if size else value
    except OverflowError:
        return value  # no cell has it


def _plain(value: float) -> str:
    """A number without an exponent."""
    return f"{Decimal(repr(float(value))):f}"


def _json(result: gdal.ToolResult) -> dict[str, Any]:
    try:
        return json.loads(result.stdout)
    except ValueError as e:
        raise RecipeError(UNREADABLE) from e


def contours_so_far(path: Path) -> int:
    """How many contours GDAL has written: it commits every 100,000. The file is read without
    a lock, which could make GDAL fail, so that it may look broken now and then: 0."""
    try:
        with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro&immutable=1", uri=True)) as db:
            return int(db.execute("SELECT max(rowid) FROM contours").fetchone()[0] or 0)
    except sqlite3.Error:
        return 0


def zonal_rows(
    path: Path, stats: Sequence[str], check: Callable[[], None]
) -> Iterator[tuple[Any, ...]]:
    """(zone, a number for each stat) of the areas that have cells. The file is GDAL's own."""
    names = ", ".join(f'"{name}"' for name in stats)
    query = f'SELECT zone, {names} FROM stats WHERE "count" > 0'  # noqa: S608 (fixed names)
    with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as db:
        for number, row in enumerate(db.execute(query)):
            if number % 10_000 == 0:
                check()
            yield row


def max_pixels_from_env(env: Mapping[str, str] | None = None) -> int:
    """``KARTA_RECIPE_MAX_PIXELS``: the most cells of a raster that a recipe reads."""
    raw = (os.environ if env is None else env).get(MAX_PIXELS_ENV, "").strip()
    if not raw:
        return DEFAULT_MAX_PIXELS
    if not (raw.isascii() and raw.isdigit()) or int(raw) < 1:
        raise ValueError(f"{MAX_PIXELS_ENV} must be a whole number from 1, got {raw!r}")
    return int(raw)
