"""The raster steps and the custom step of a recipe (D-260, D-261), against GDAL, PostgreSQL
and RustFS: in the worker's image, as test_raster_integration.py.

They also hold what GDAL may still change in its ``gdal raster`` commands.
"""

from __future__ import annotations

import json
import math
import os
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
import zipfile
from collections.abc import Callable, Iterator, Mapping
from pathlib import Path
from typing import Any

import pytest
from psycopg import sql
from recipe_env import Env, box, needs_database
from test_tool_available_land import tool as tool

from karta_worker import gdal
from karta_worker.storage import Storage
from karta_worker.tasks import recipe_run
from karta_worker.tasks.raster_build import GDAL_PYTHON
from karta_worker.tool_client import Tool, ToolError, ToolReport

pytestmark = [
    needs_database,
    pytest.mark.skipif(
        shutil.which("gdal") is None or not Path(GDAL_PYTHON).exists(),
        reason="GDAL not present (run inside the worker image)",
    ),
]

# `make.py <path> <json>`: a raster from its cells, or a slanted plane, or noise.
MAKE = r"""
import json, sys
import numpy as np
from osgeo import gdal, osr
gdal.UseExceptions()
path, o = sys.argv[1], json.loads(sys.argv[2])
gt = o["gt"]
s = osr.SpatialReference(); s.SetFromUserInput(o["srs"])
s.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
if "cells" in o:
    a = np.array([[np.nan if v is None else v for v in row] for row in o["cells"]], "f8")
elif "noise" in o:
    a = np.random.default_rng(1).random((o["noise"], o["noise"])) * 40
else:
    w, h = o["size"]
    c, l = np.meshgrid(np.arange(w) + .5, np.arange(h) + .5)
    x, y = gt[0] + c * gt[1] + l * gt[2], gt[3] + c * gt[4] + l * gt[5]
    utm = osr.SpatialReference(); utm.ImportFromEPSG(32633)
    p = np.array(osr.CoordinateTransformation(s, utm).TransformPoints(
        np.column_stack([x.ravel(), y.ravel()])))
    a = (0.05 * (p[:, 0] - 5e5) + 0.1 * (p[:, 1] - 665e4)).reshape(h, w) / o.get("metres", 1)
kind = getattr(gdal, "GDT_" + o.get("type", "Float32"))
d = gdal.GetDriverByName("GTiff").Create(path, a.shape[1], a.shape[0], o.get("bands", 1), kind)
d.SetGeoTransform(gt); d.SetProjection(s.ExportToWkt())
b = d.GetRasterBand(d.RasterCount)
if "nodata" in o: b.SetNoDataValue(o["nodata"])
if "unit" in o: b.SetUnitType(o["unit"])
b.WriteArray(a)
if "alpha" in o:
    d.GetRasterBand(1).WriteArray(a); a = np.array(o["alpha"]); b = d.GetRasterBand(d.RasterCount)
    b.SetColorInterpretation(gdal.GCI_AlphaBand); b.WriteArray(a)
"""
UTM = "EPSG:32633"
X, Y = 500000, 6650000
"""The upper left corner of the small rasters, in UTM 33N at 60 degrees north."""


class RasterEnv(Env):
    def __init__(self, tmp: Path) -> None:
        super().__init__()
        self.tmp = tmp
        self.storage = Storage.from_env()
        self.keys: list[str] = []
        self.uploads: list[str] = []

    def deps(self, **kw: Any) -> recipe_run.RecipeDeps:
        return super().deps(**{"storage": self.storage, **kw})

    def raster(
        self, *, settings: dict[str, Any] | None = None, zipped: bool = False, **made: Any
    ) -> str:
        """A raster layer; its id."""
        path = self.tmp / f"{uuid.uuid4().hex}.tif"
        args = [GDAL_PYTHON, "-I", "-c", MAKE, str(path), json.dumps(made)]
        subprocess.run(args, check=True)  # noqa: S603
        if zipped:
            with zipfile.ZipFile(path.with_suffix(".zip"), "w") as z:
                z.write(path, "inside/heights.tif")
            path.unlink()
            path = path.with_suffix(".zip")
        key = f"test-recipe-raster/{path.name}"
        self.storage.put(key, path.read_bytes(), "application/octet-stream")
        self.keys.append(key)
        upload = self.one(
            "INSERT INTO karta.uploads (storage_key, filename, size, content_type, status) "
            "VALUES (%s, %s, %s, 'x', 'uploaded') RETURNING id::text",
            key,
            path.name,
            path.stat().st_size,
        )["id"]
        path.unlink()
        self.uploads.append(upload)
        layer = self.one(
            "INSERT INTO karta.layers (slug, kind, source_type, upload_id, attributes, title, "
            "raster, visibility) VALUES (%s, 'raster', 'upload', %s, '[]', 'Secret heights', "
            "%s::jsonb, 'private') RETURNING id::text",
            f"r-{uuid.uuid4().hex}",
            upload,
            json.dumps({"settings": {"kind": "data", **(settings or {})}}),
        )["id"]
        self.layers.append(layer)
        return layer

    def zones(self, *boxes: tuple[float, float, float, float]) -> str:
        """Areas given in metres east and south of the corner of the small rasters."""
        shapes = [box(X + w, Y - s, X + e, Y - n) for w, n, e, s in boxes]
        return self.source(shapes, srid=32633)

    def cleanup(self) -> None:
        for key in self.keys:
            self.storage.delete(key)
        super().cleanup()
        with self.connect() as conn:
            conn.execute("DELETE FROM karta.uploads WHERE id = ANY(%s::uuid[])", [self.uploads])


@pytest.fixture(scope="module")
def env(tmp_path_factory: pytest.TempPathFactory) -> Iterator[RasterEnv]:
    e = RasterEnv(tmp_path_factory.mktemp("rasters"))
    try:
        yield e
    finally:
        e.cleanup()


@pytest.fixture(autouse=True)
def leaves_no_files(env: RasterEnv, monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    monkeypatch.setattr(tempfile, "tempdir", str(env.tmp))
    yield
    assert list(env.tmp.iterdir()) == []


def small(env: RasterEnv, cells: list[list[float | None]], size: float = 100, **kw: Any) -> str:
    return env.raster(srs=UTM, gt=[X, size, 0, Y, 0, -size], cells=cells, **kw)


def contours(how: str, **kw: Any) -> dict[str, Any]:
    return {"tool": "contours", "as": how, **kw}


def zonal(layer: str, measure: str = "value", ops: str = "mean min max sum") -> dict[str, Any]:
    stats = [{"op": op, "as": f"v_{op}"} for op in ops.split()]
    return {"tool": "zonal", "layer": layer, "measure": measure, "stats": stats}


# --- Slope ------------------------------------------------------------------------------------

TRUE = math.degrees(math.atan(math.hypot(0.05, 0.1)))
PLANES = {
    "UTM, turned": {
        "srs": UTM,
        "gt": [497000, 17.32, 10, 6650000, 10, -17.32],
        "size": [200, 200],
    },
    "UTM": {"srs": UTM, "gt": [498000, 20, 0, 6652000, 0, -20], "size": [200, 200]},
    "WGS 84": {"srs": "EPSG:4326", "gt": [14.96, 0.0004, 0, 60.0, 0, -0.0002], "size": [200, 200]},
    "Web Mercator": {
        "srs": "EPSG:3857",
        "gt": [1665200, 40, 0, 8399000, 0, -40],
        "size": [200, 200],
    },
}


def slope_of(env: RasterEnv, layer: str, unit: str = "slope_degree") -> dict[str, Any]:
    # Well inside each of the planes.
    zone = env.source([box(14.985, 59.975, 15.005, 59.985)])
    (row,) = env.made(zone, zonal(layer, unit))
    return row


@pytest.mark.parametrize("plane", PLANES)
def test_a_slope_is_the_same_from_every_system(env: RasterEnv, plane: str) -> None:
    row = slope_of(env, env.raster(**PLANES[plane], unit="m"))
    assert [row[f"v_{op}"] for op in ("mean", "min", "max")] == pytest.approx([TRUE] * 3, rel=2e-3)


def test_heights_in_feet_and_slopes_in_percent(env: RasterEnv) -> None:
    layer = env.raster(**PLANES["UTM"], unit="ft", metres=0.3048)
    assert slope_of(env, layer)["v_mean"] == pytest.approx(TRUE, rel=1e-3)
    percent = slope_of(env, layer, "slope_percent")["v_mean"]
    assert percent == pytest.approx(100 * math.hypot(0.05, 0.1), rel=1e-3)


def test_heights_without_a_unit_are_metres_and_the_result_says_so(env: RasterEnv) -> None:
    steps = [{"tool": "slope", "unit": "degree"}, contours("areas", levels=[-20000, 6, 7])]
    result = env.make(env.raster(**PLANES["UTM"]), steps)
    assert result["height_unit_assumed"] is True
    assert result["step_counts"] == [0, 0, 1]
    (row,) = env.features(result["layer_ids"][0])
    assert (row["level_min"], row["level_max"]) == (6, 7)
    assert "height_unit_assumed" not in env.make(env.raster(**PLANES["UTM"], unit="m"), steps)


def test_too_large_a_raster_for_a_slope(env: RasterEnv) -> None:
    wide = env.raster(srs="EPSG:4326", gt=[0, 1, 0, 10, 0, -1], cells=[[1.0] * 21] * 3)
    error = env.refused(env.job(wide, [{"tool": "slope", "unit": "degree"}, contours("lines")]))
    assert (
        error
        == "Step 2 (contours): " + "Give either the distance between two levels, or the levels."
    )
    steps = [{"tool": "slope", "unit": "degree"}, contours("lines", interval=1)]
    assert "20 degrees" in env.refused(env.job(wide, steps))


def test_a_warp_that_makes_far_more_cells(env: RasterEnv) -> None:
    """GDAL makes squares of long, narrow cells."""
    flat = env.raster(srs="EPSG:4326", gt=[0, 0.05, 0, 10, 0, -2.5], cells=[[1.0] * 200] * 4)
    zone = env.source([box(0, 1, 9, 9)])
    error = env.refused(env.job(zone, [zonal(flat, "slope_degree")]), max_pixels=2000)
    assert "cells once it is laid out evenly on the ground" in error
    turned = env.raster(srs=UTM, gt=[X, 1, 0, Y, 1, -1], cells=[[1.0] * 200] * 4)
    error = env.refused(env.job(zone, [zonal(turned)]), max_pixels=2000)
    assert "cells once it is laid out evenly on the ground" in error


# --- Contours ---------------------------------------------------------------------------------

RAMP = [[float(5 + 10 * i) for i in range(5)]] * 4
"""5, 15, 25, 35, 45 from west to east."""


def test_lines(env: RasterEnv) -> None:
    rows = env.made(small(env, RAMP), contours("lines", interval=10))
    assert [r["level"] for r in rows] == [10, 20, 30, 40]
    assert set(rows[0]) == {"karta_fid", "level", "wkt"}
    layer = env.layers[-1]
    # Halfway between the middles of two cells.
    middle = "ST_X(ST_Centroid(ST_Transform(geom, 32633)))"
    assert env.measure(layer, middle) == pytest.approx([X + 100 * n for n in (1, 2, 3, 4)])


def test_areas_by_levels_have_no_limit_at_the_ends(env: RasterEnv) -> None:
    rows = env.made(small(env, RAMP), contours("areas", levels=[15, 40]))
    found = [(r["level_min"], r["level_max"]) for r in rows]
    # 15 itself is above the limit of 15.
    assert sorted(found, key=str) == sorted([(None, 15), (15, 40), (40, None)], key=str)
    areas = env.measure(env.layers[-1], "ST_Area(ST_Transform(geom, 32633))")
    size = dict(zip(found, areas, strict=True))
    assert [size[k] / 40000 for k in ((None, 15), (15, 40), (40, None))] == pytest.approx([1, 3, 1])


def test_a_value_on_a_limit_that_four_bytes_cannot_hold(env: RasterEnv) -> None:
    rows = env.made(small(env, [[0.7, 0.7], [0.7, 0.7]]), contours("areas", levels=[0.7]))
    assert [(r["level_min"], r["level_max"]) for r in rows] == [(0.7, None)]
    rows = env.made(small(env, [[20, 20], [20, 20]]), contours("areas", interval=10))
    assert [(r["level_min"], r["level_max"]) for r in rows] == [(20, 30)]


def test_areas_leave_out_empty_cells_and_hang_together(env: RasterEnv) -> None:
    cells = [[1, -1, 1], [1, -1, 1], [None, 25, 1]]
    rows = env.made(small(env, cells, nodata=-1), contours("areas", interval=10))
    assert sorted((r["level_min"], r["level_max"]) for r in rows) == [(0, 10), (0, 10), (20, 30)]


@pytest.mark.parametrize("srs", [UTM, "EPSG:3035"])
def test_areas_side_by_side_share_their_edges(env: RasterEnv, srs: str) -> None:
    """Also where one long edge meets several short ones, and in longitude and latitude."""
    corner = (X, Y) if srs == UTM else (4321000, 3210000)
    n = 24
    cells = [
        [float((c // 8 + r // 12) % 2 * 20 if r < 12 else 50) for c in range(n)] for r in range(n)
    ]
    gt = [corner[0] + 0.3, 5000 / 3, 0, corner[1] - 0.7, 0, -7000 / 3]
    env.make(env.raster(srs=srs, gt=gt, cells=cells), [contours("areas", interval=10)])
    table = env.table(env.layers[-1])
    found = env.one(
        sql.SQL(
            "WITH u AS (SELECT ST_Union(geom) AS geom, sum(ST_Area(geom)) AS area FROM {0}) "
            "SELECT ST_NumInteriorRings(ST_GeometryN(geom, 1)) AS holes, ST_NumGeometries(geom) "
            "AS parts, area, ST_Area(geom) AS whole, (SELECT count(*) FROM {0} a JOIN {0} b "
            "ON a.karta_fid < b.karta_fid AND ST_Overlaps(a.geom, b.geom)) AS overlaps, "
            "(SELECT count(*) FROM {0}) AS n FROM u"
        ).format(table)
    )
    assert found["n"] == 4
    assert (found["holes"], found["parts"], found["overlaps"]) == (0, 1, 0)
    assert found["area"] == pytest.approx(found["whole"], rel=1e-12)


def test_what_contours_refuse(env: RasterEnv) -> None:
    error = env.refused(env.job(small(env, RAMP), [contours("lines", interval=0.1)]))
    assert "gives 401 levels here, and at most 200" in error
    empty = small(env, [[-1, -1], [-1, -1]], nodata=-1)
    ramp = small(env, RAMP)
    error = env.refused(env.job(ramp, [contours("areas", interval=10)]), max_pixels=45)
    assert "20 cells here, and areas can be drawn from at most 18" in error
    env.start(env.job(ramp, [contours("lines", interval=10)]), max_pixels=45)
    assert "every cell is empty" in env.refused(env.job(empty, [contours("areas", interval=1)]))


def test_too_many_areas_stop_while_they_are_drawn(
    env: RasterEnv, monkeypatch: pytest.MonkeyPatch
) -> None:
    noise = env.raster(srs=UTM, gt=[X, 1, 0, Y, 0, -1], noise=2500)
    killed: list[int] = []
    run_tool = gdal.run_tool

    def watched(args: Any, **kw: Any) -> Any:
        try:
            return run_tool(args, **kw)
        except recipe_run.RecipeError:
            killed.append(1)
            raise

    monkeypatch.setattr(gdal, "run_tool", watched)
    job = env.job(noise, [contours("areas", interval=1)])
    error = env.refused(job, max_features=50_000)
    assert "more than 50,000 features here. Use fewer levels" in error
    assert killed == [1]


# --- Numbers over areas -----------------------------------------------------------------------


def test_numbers_over_areas_counted_by_hand(env: RasterEnv) -> None:
    cells = [[float(10 * r + c) for c in range(10)] for r in range(10)]
    cells[1][1] = -9.0
    heights = small(env, cells, nodata=-9)
    zones = env.zones(
        (0, 0, 300, 200),  # 0 1 2 / 10 nodata 12
        (420, 420, 430, 430),  # inside cell 44, away from its middle
        (100, 100, 200, 200),  # the empty cell
        (5000, 5000, 5100, 5100),  # beside the raster
        (0, 0, 1000, 1000),
    )
    job = env.job(zones, [zonal(heights)])
    result = env.start(job)
    rows = env.features(result["layer_ids"][0])
    got = [[r[f"v_{op}"] for op in ("mean", "min", "max", "sum")] for r in rows]
    assert got[0] == [5, 0, 12, 25]
    assert got[1:4] == [[None] * 4] * 3
    assert got[4] == pytest.approx([(4950 - 11) / 99, 0, 99, 4950 - 11])
    assert result["small_areas"] == 1
    assert "small_areas" not in env.make(zones, [])
    (row,) = env.made(env.zones((5000, 5000, 5100, 5100)), zonal(heights, "slope_degree"))
    assert row["v_mean"] is None


def test_the_settings_of_the_layer_count(env: RasterEnv) -> None:
    layer = small(
        env, [[1, 2], [3, 4]], bands=2, zipped=True, settings={"band": 2, "nodata": 4}, type="Int32"
    )
    (row,) = env.made(env.zones((0, 0, 200, 200)), zonal(layer))
    assert (row["v_max"], row["v_sum"]) == (3, 6)


def test_an_empty_value_that_four_bytes_cannot_hold(
    env: RasterEnv, monkeypatch: pytest.MonkeyPatch
) -> None:
    layer = small(env, [[1, 2], [3, -99.9]], settings={"nodata": -99.9})
    (row,) = env.made(env.zones((0, 0, 200, 200)), zonal(layer))
    assert (row["v_min"], row["v_sum"]) == (1, 6)


def test_a_band_beside_an_alpha_band(env: RasterEnv, monkeypatch: pytest.MonkeyPatch) -> None:
    """Its own values count, once, and what is transparent is empty."""
    layer = small(env, [[1, 2], [3, 4]], bands=2, alpha=[[255, 255], [255, 0]])
    places = env.zones((0, 0, 200, 200))
    (row,) = env.made(places, zonal(layer))
    assert (row["v_max"], row["v_sum"]) == (3, 6)
    bands: list[Any] = []

    def work(_params: Any, inputs: Mapping[str, Path], result: Path) -> ToolReport:
        command = ["gdalinfo", "-json", str(inputs["heights"])]
        done = subprocess.run(command, capture_output=True, check=True)  # noqa: S603
        bands.extend(json.loads(done.stdout)["bands"])
        python(COPY, inputs["places"], result)
        return ToolReport({}, [])

    install(monkeypatch, {"near": MANIFEST}, work)
    env.make(places, [custom(heights=layer)])
    assert len(bands) == 1


# --- Across 180 degrees -----------------------------------------------------------------------


def test_a_raster_across_180_degrees(env: RasterEnv) -> None:
    gt = [820000, 100, 0, 1000000, 0, -100]
    cells = [[float(c) for c in range(200)]] * 40
    heights = env.raster(srs="EPSG:32660", gt=gt, cells=cells, unit="m")
    for how, steps in {
        "areas": [contours("areas", levels=[50, 150])],
        "lines": [contours("lines", levels=[50, 97.5, 150])],
        "slope": [{"tool": "slope", "unit": "percent"}, contours("areas", levels=[0.5])],
    }.items():
        layer = env.make(heights, steps)["layer_ids"][0]
        parts = env.one(
            sql.SQL(
                "SELECT max(ST_XMax(d.geom) - ST_XMin(d.geom)) AS width, min(ST_XMin(d.geom)) < "
                "-179.9 AND max(ST_XMax(d.geom)) > 179.9 AS both FROM {}, ST_Dump(geom) d"
            ).format(env.table(layer))
        )
        assert parts["width"] < 1 and parts["both"], how
    # One place on each side.
    zones = env.source([box(179.92, 8.99, 179.98, 9.02), box(-179.98, 8.99, -179.92, 9.02)])
    rows = env.made(zones, zonal(heights))
    assert 0 < rows[0]["v_mean"] < 100 < rows[1]["v_mean"] < 200
    rows = env.made(zones, zonal(heights, "slope_percent"))
    assert [r["v_mean"] for r in rows] == pytest.approx([1, 1], rel=1e-4)


@pytest.mark.parametrize(
    "place",
    [
        {"srs": "EPSG:4326", "gt": [179.6, 0.2, 0, 10, 0, -0.2]},
        {"srs": "EPSG:3857", "gt": [19990000, 30000, 0, 1000000, 0, -30000]},
    ],
)
def test_a_raster_that_goes_on_after_the_end_of_its_system(
    env: RasterEnv, place: dict[str, Any]
) -> None:
    beyond = env.raster(**place, cells=[[1.0, 2, 3, 4]] * 4)
    zone = env.source([box(-179.9, 9.3, -179.7, 9.9)])
    for source, step in (
        (zone, zonal(beyond)),
        (zone, zonal(beyond, "slope_degree")),
        (beyond, contours("areas", interval=1)),
    ):
        assert "goes past 180 degrees" in env.refused(env.job(source, [step]))


# --- Chains, limits, and what is left ---------------------------------------------------------


def test_land_that_is_not_too_steep(env: RasterEnv) -> None:
    """Slope, areas, filter, erase: flat in the west, 45 degrees in the east."""
    row = [0.0] * 10 + [100.0 * i for i in range(1, 11)]
    heights = small(env, [row] * 10, unit="m")
    lake = env.zones((100, 100, 500, 900))
    steps = [
        {"tool": "slope", "unit": "percent"},
        contours("areas", levels=[10]),
        {"tool": "filter", "where": {"attr": "level_min", "op": "is_null"}},
        {"tool": "erase", "layer": lake},
    ]
    result = env.make(heights, steps)
    assert result["step_counts"] == [0, 0, 2, 1, 1]
    (area,) = env.measure(result["layer_ids"][0], "ST_Area(ST_Transform(geom, 32633))")
    # Columns 1 to 8 are flat, the rim has no slope: 800 x 800 m, less 400 x 800 m.
    assert area == pytest.approx(320_000, rel=1e-6)
    assert env.recipe(result["layer_ids"][0])["last_run"] == {"tools": []}


def test_the_old_data_stays_after_a_failure(env: RasterEnv) -> None:
    heights = small(env, RAMP)
    layer = env.make(heights, [contours("lines", interval=10)])["layer_ids"][0]
    before = env.features(layer)
    again = env.job(heights, [contours("lines", interval=10)], layer_id=layer)
    error = env.refused(again, max_pixels=19)
    assert error.startswith("Step 1 (contours): The raster has 20 cells")
    assert "KARTA_RECIPE_MAX_PIXELS" in error
    assert env.features(layer) == before


def test_rasters_that_cannot_be_used(env: RasterEnv) -> None:
    steps = [contours("lines", interval=10)]
    image = small(env, RAMP, settings={"kind": "rgb"})
    gone = small(env, RAMP)
    env.storage.delete(env.keys[-1])
    broken = small(env, RAMP)
    env.storage.put(env.keys[-1], b"II*\0nothing", "x")
    zones = env.zones((0, 0, 100, 100))
    told = [
        env.refused(env.job(image, steps)),
        env.refused(env.job(gone, steps)),
        env.refused(env.job(broken, steps)),
        env.refused(env.job(zones, [zonal(gone)])),
        env.refused(env.job(zones, [zonal(image)])),
    ]
    assert told[0] == f"The source layer: {recipe_run.NOT_USABLE}"
    assert "Upload it again" in told[1]
    assert "could not be read" in told[2]
    for text in told:
        assert not [n for n in ("Secret", ".tif", "vsis3", image, gone, broken) if n in text]


def test_a_cancel_kills_the_tool(env: RasterEnv, monkeypatch: pytest.MonkeyPatch) -> None:
    noise = env.raster(srs=UTM, gt=[X, 1, 0, Y, 0, -1], noise=3000)
    monkeypatch.setattr("karta_worker.jobs.CANCEL_CHECK_INTERVAL", 0.05)
    job = env.job(noise, [contours("areas", interval=1)])
    result: list[Any] = []
    running = threading.Thread(target=lambda: result.append(env.start(job)))
    running.start()
    until = time.monotonic() + 60
    while not processes("polygonize"):
        assert time.monotonic() < until and running.is_alive()
        time.sleep(0.02)
    env.q("UPDATE karta.jobs SET status = 'cancelled' WHERE id = %s", job)
    running.join(20)
    assert result == [{"status": "cancelled"}]
    assert not processes("polygonize")
    assert env.tables_of(job) == []


def processes(word: str) -> list[str]:
    found = []
    for path in Path("/proc").glob("[0-9]*/cmdline"):
        try:
            line = path.read_bytes().replace(b"\0", b" ").decode(errors="replace")
        except OSError:
            continue
        if word in line and str(os.getpid()) not in path.parts:
            found.append(line)
    return found


# --- Custom tools -----------------------------------------------------------------------------

MANIFEST: dict[str, Any] = {
    "name": "near",
    "version": "1.2.0",
    "title": "Near things",
    "image": "example/near:1",
    "inputs": [
        {"name": "places", "kind": "vector", "geometry": "polygon"},
        {"name": "things", "kind": "vector", "required": False},
        {"name": "heights", "kind": "raster", "required": False},
    ],
    "params": {"type": "object", "properties": {"n": {"type": "integer", "default": 3}}},
    "output": {
        "geometry": "polygon",
        "keepsFieldsOf": "places",
        "fields": [{"name": "score", "type": "number"}, {"name": "at", "type": "timestamp"}],
    },
}
FIELDS = {
    'od"d \\na%me': "text",
    "big": "numeric",
    "at_day": "date",
    "seen": "timestamp with time zone",
    "tags": "text[]",
    "id": "uuid",
    "yes": "boolean",
    "fid": "integer",
}
VALUES = [
    "Ö'x",
    "12.5",
    "2026-01-02",
    "2026-01-02 03:04:05+07",
    ["a", "b"],
    "6f1c1c1e-0000-4000-8000-000000000001",
    True,
    7,
]

# Copies the first input, with a score and a moment.
COPY = r"""
import sys
from osgeo import ogr
ogr.UseExceptions()
opened = ogr.Open(sys.argv[1])
given = opened.GetLayer(0)
d = ogr.GetDriverByName("GPKG").CreateDataSource(sys.argv[2])
out = d.CreateLayer("anything", given.GetSpatialRef(), given.GetGeomType(), sys.argv[3:])
names = [f.GetName() for f in given.schema]
for f in given.schema: out.CreateField(f)
out.CreateField(ogr.FieldDefn("SCORE", ogr.OFTReal))
out.CreateField(ogr.FieldDefn("at", ogr.OFTDateTime))
for f in given:
    g = ogr.Feature(out.GetLayerDefn())
    for i in range(len(names)):
        if f.IsFieldSetAndNotNull(i):
            moment = g.GetFieldDefnRef(i).GetType() == ogr.OFTDateTime
            g.SetField(i, f.GetFieldAsString(i) if moment else f.GetField(i))
    g.SetField("SCORE", 1.5); g.SetField("at", "2026-01-01T00:00:00Z")
    g.SetGeometry(f.GetGeometryRef()); out.CreateFeature(g)
"""


FIRST = """
import sys
from osgeo import ogr
opened = ogr.Open(sys.argv[1])
print(opened.GetLayer(0).GetNextFeature().GetFID())
"""


def python(script: str, *args: Any) -> str:
    command = [GDAL_PYTHON, "-I", "-c", script, *map(str, args)]
    done = subprocess.run(command, capture_output=True, text=True)  # noqa: S603
    assert done.returncode == 0, done.stderr
    return done.stdout


Work = Callable[[dict[str, Any], Mapping[str, Path], Path], ToolReport]


def install(
    monkeypatch: pytest.MonkeyPatch, manifests: Mapping[str, dict[str, Any]], work: Work
) -> None:
    """Tools with these manifests, whose runs call ``work`` instead of a server."""

    def current_tool(name: str) -> Tool:
        if name not in manifests:
            raise ToolError("It is gone.", stopped="tool_gone")
        return Tool(name, "http://tool", manifests[name], "a1b2")

    def run_tool(
        tool: Tool, params: Any, inputs: Any, result: Path, *, progress: Any, **_: Any
    ) -> ToolReport:
        progress(0.5)
        return work(params, inputs, result)

    monkeypatch.setattr(recipe_run, "current_tool", current_tool)
    monkeypatch.setattr(recipe_run, "run_tool", run_tool)


def custom(name: str = "near", params: Any = None, **inputs: str) -> dict[str, Any]:
    return {"tool": "custom", "name": name, "inputs": inputs, "params": params or {}}


def test_a_custom_tool(env: RasterEnv, monkeypatch: pytest.MonkeyPatch) -> None:
    given: dict[str, Any] = {}
    sent: list[int] = []
    options: list[str] = []

    def work(params: dict[str, Any], inputs: Mapping[str, Path], result: Path) -> ToolReport:
        given.update(params=params, names=list(inputs))
        for name, path in inputs.items():
            tool = "gdalinfo" if name == "heights" else "ogrinfo"
            args = [tool, "-json", *(["-features"] if tool == "ogrinfo" else []), str(path)]
            done = subprocess.run(args, capture_output=True, check=True)  # noqa: S603
            given[name] = json.loads(done.stdout)
        sent.append(int(python(FIRST, inputs["places"])))
        python(COPY, inputs["places"], result, *options)
        return ToolReport({"cells": 4}, ["Two were small."])

    install(monkeypatch, {"near": MANIFEST}, work)
    shapes = [(box(0, 0, 1, 1), *VALUES), (box(2, 0, 3, 1), *[None] * 8)]
    places = env.source(shapes, fields=FIELDS, ids=[42, 57])
    things = env.source([("POINT(0 0)", 1)], "Point", {"geom_": "integer"})
    heights = small(env, [[1, 2], [3, 4]], nodata=4, type="Int16")
    steps = [
        {"tool": "filter", "where": {"attr": "big", "op": "not_null"}},
        custom(things=things, heights=heights),
        {"tool": "filter", "where": {"attr": "score", "op": "gt", "value": 1}},
    ]
    result = env.make(places, steps)
    layer = result["layer_ids"][0]

    assert (given["params"], given["names"]) == ({"n": 3}, ["places", "things", "heights"])
    kinds = {f["name"]: f["type"] for f in given["places"]["layers"][0]["fields"]}
    assert kinds == {
        'od"d \\na%me': "String",
        "big": "Real",
        "at_day": "Date",
        "seen": "DateTime",
        "tags": "String",
        "id": "String",
        "yes": "Integer",
        "fid": "Integer64",
    }
    assert given["places"]["layers"][0]["name"] == "places"
    assert given["things"]["layers"][0]["featureCount"] == 1
    assert (given["heights"]["bands"][0]["type"], given["heights"]["bands"][0]["noDataValue"]) == (
        "Int16",
        4,
    )

    assert sent == [42]
    (row,) = env.features(layer)
    source = env.features(places)[0]
    assert {k: v for k, v in row.items() if k in FIELDS} == {k: source[k] for k in FIELDS}
    assert (row["score"], row["at"].isoformat()) == (1.5, "2026-01-01T00:00:00+00:00")
    types = {a["name"]: a["type"] for a in env.layer(layer)["attributes"]}
    assert types["id"] == "uuid" and types["tags"] == "text[]" and types["big"] == "numeric"

    # What the tool says of its run is with the recipe only: the job is read by more people.
    assert env.recipe(layer)["last_run"] == {
        "tools": [
            {
                "step": 2,
                "name": "near",
                "version": "1.2.0",
                "image": "example/near:1",
                "manifest_hash": "a1b2",
                "params": {"n": 3},
                "inputs": {"things": things, "heights": heights},
                "used": {"cells": 4},
                "notes": ["Two were small."],
            }
        ]
    }
    assert "small" not in json.dumps(result) and "cells" not in json.dumps(result)

    # Again, without the optional layers.
    again = env.job(places, [custom()], layer_id=layer)
    env.q(
        "UPDATE karta.recipes SET recipe = %s::jsonb WHERE layer_id = %s",
        json.dumps({"version": 1, "source": places, "steps": [custom()]}),
        layer,
    )
    options.append("FID=number")  # so that "fid" is a field like the others
    env.start(again)
    assert [r["fid"] for r in env.features(layer)] == [7, None]
    (tool,) = env.recipe(layer)["last_run"]["tools"]
    assert (tool["step"], tool["inputs"]) == (1, {"things": None, "heights": None})


# One layer of points, or lines, or nothing; with or without its fields.
WRONG = r"""
import sys
from osgeo import ogr, osr
ogr.UseExceptions()
how, path = sys.argv[1:]
if how == "text":
    open(path, "w").write('{"type": "FeatureCollection", "features": []}'); sys.exit()
d = ogr.GetDriverByName("GPKG").CreateDataSource(path)
s = osr.SpatialReference(); s.ImportFromEPSG(4326); s.SetAxisMappingStrategy(0)
for n in range(2 if how == "two" else 1):
    l = d.CreateLayer(f"l{n}", None if how == "nowhere" else s, ogr.wkbUnknown)
    kind = ogr.OFTString if how == "type" else ogr.OFTReal
    if how != "fieldless": l.CreateField(ogr.FieldDefn("score", kind))
    f = ogr.Feature(l.GetLayerDefn())
    x = 400 if how == "far" else 1
    wkt = "POINT(1 1)" if how == "points" else f"POLYGON((0 0,{x} 0,{x} 1,0 0))"
    f.SetGeometry(ogr.CreateGeometryFromWkt(wkt))
    l.CreateFeature(f)
"""


@pytest.mark.parametrize(
    ("how", "why"),
    [
        ("text", "it is no GeoPackage"),
        ("two", "it has 2 layers, not one"),
        ("nowhere", "coordinate system"),
        ("fieldless", "a field is missing"),
        ("type", "a field has the wrong type"),
        ("points", "other shapes than the tool says"),
        ("far", "not on the map"),
    ],
)
def test_a_result_that_cannot_be_used(
    env: RasterEnv, monkeypatch: pytest.MonkeyPatch, how: str, why: str
) -> None:
    def work(_params: Any, _inputs: Any, result: Path) -> ToolReport:
        python(WRONG, how, result)
        return ToolReport({}, [])

    output = {"geometry": "polygon", "fields": [{"name": "score", "type": "number"}]}
    install(monkeypatch, {"near": {**MANIFEST, "output": output}}, work)
    error = env.refused(env.job(env.source([box(0, 0, 1, 1)]), [custom()]))
    assert error.startswith("Step 1 (custom): The tool's result can't be used: ")
    assert why in error and "score" not in error


def test_a_tool_that_fails_or_is_gone(env: RasterEnv, monkeypatch: pytest.MonkeyPatch) -> None:
    said = 'The tool "Near things" failed. It says: Nothing is near.'
    outcome: list[ToolError] = []

    def work(_params: Any, inputs: Any, result: Path) -> ToolReport:
        if outcome:
            raise outcome[0]
        python(COPY, inputs["places"], result)
        return ToolReport({}, [])

    install(monkeypatch, {"near": MANIFEST}, work)
    places = env.source([box(0, 0, 1, 1)])
    layer = env.make(places, [custom()])["layer_ids"][0]
    before = (env.features(layer), env.recipe(layer)["last_run"])

    def again() -> tuple[str, str | None]:
        error = env.refused(env.job(places, [custom()], layer_id=layer))
        return error, env.recipe(layer)["stopped"]

    outcome.append(ToolError(said))
    assert again() == (f"Step 1 (custom): {said}", None)
    outcome[0] = ToolError("It changed.", stopped="tool_changed")
    assert again()[1] == "tool_changed"
    env.q("UPDATE karta.recipes SET stopped = NULL WHERE layer_id = %s", layer)
    install(monkeypatch, {}, work)
    assert again()[1] == "tool_gone"
    assert (env.features(layer), env.recipe(layer)["last_run"]) == before


def test_available_land(env: RasterEnv, tool: Tool, monkeypatch: pytest.MonkeyPatch) -> None:
    """A tool of ours over HTTP: 10 by 10 km of cropland with one cell of town, as counted in
    test_tool_available_land.py."""
    monkeypatch.setenv("KARTA_TOOLS", f"available-land={tool.url}")
    regions = env.source(
        [(box(5200000, 4000000, 5210000, 4010000), "A")], fields={"name": "text"}, srid=3035
    )
    cells = [[40.0] * 100 for _ in range(100)]
    cells[50][50] = 50
    gt = [5200000, 100, 0, 4010000, 0, -100]
    cover = env.raster(
        srs="EPSG:3035", gt=gt, cells=cells, type="Byte", settings={"categorical": True}
    )
    params = {"technology": "onshore_wind", "region_field": "name"}
    result = env.make(regions, [custom("available-land", params, landcover=cover)])
    (row,) = env.features(result["layer_ids"][0])
    assert (row["name"], row["available_km2"], row["p_nom_max_mw"]) == ("A", 96.83, 290.49)
    (ran,) = env.recipe(result["layer_ids"][0])["last_run"]["tools"]
    assert (ran["name"], ran["manifest_hash"]) == ("available-land", tool.manifest_hash)
    assert ran["used"]["mw_per_km2"] == 3
