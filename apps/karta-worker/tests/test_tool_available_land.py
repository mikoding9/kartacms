"""The first custom tool from end to end, through the worker's client (D-255). It needs GDAL's
Python, which the worker's image has. Its own tests are in tools/available-land/tests."""

from __future__ import annotations

import os
import socket
import subprocess
import time
from collections.abc import Iterator
from pathlib import Path

import pytest

from karta_worker import tool_client
from karta_worker.tool_client import Tool, ToolError, check_params, read_tool, run_tool
from karta_worker.tools import GDAL_PYTHON

TOOLS = Path(__file__).resolve().parents[3] / "tools"


def has_gdal() -> bool:
    command = [GDAL_PYTHON, "-I", "-c", "import numpy, osgeo.gdal"]
    return subprocess.run(command, capture_output=True, check=False).returncode == 0  # noqa: S603


pytestmark = pytest.mark.skipif(not has_gdal(), reason="GDAL's Python is not here")

# 10 by 10 km of cropland with one cell of town in the middle, in Estonia.
MAKE = """
import sys
import numpy as np
from osgeo import gdal, ogr, osr
for module in (gdal, ogr, osr): module.UseExceptions()
x, y = 5_200_000, 4_000_000
def system(code):
    made = osr.SpatialReference()
    made.ImportFromEPSG(code)
    made.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return made
target = gdal.GetDriverByName("GPKG").Create(sys.argv[1], 0, 0, 0, 0)
layer = target.CreateLayer("regions", system(4326), ogr.wkbPolygon)
layer.CreateField(ogr.FieldDefn("name", ogr.OFTString))
e, n = x + 10_000, y + 10_000
shape = ogr.CreateGeometryFromWkt(f"POLYGON(({x} {y},{e} {y},{e} {n},{x} {n},{x} {y}))")
shape.Transform(osr.CoordinateTransformation(system(3035), system(4326)))
feature = ogr.Feature(layer.GetLayerDefn())
feature["name"] = "A"
feature.SetGeometry(shape)
layer.CreateFeature(feature)
target.Close()
cells = np.full((100, 100), 40)
cells[50, 50] = 50
target = gdal.GetDriverByName("GTiff").Create(sys.argv[2], 100, 100, 1, gdal.GDT_Byte)
target.SetGeoTransform((x, 100, 0, n, 0, -100))
target.SetSpatialRef(system(3035))
target.GetRasterBand(1).WriteArray(cells)
target.Close()
"""
READ = """
import sys
from osgeo import ogr
source = ogr.Open(sys.argv[1])
for one in source.GetLayer(0):
    print(one["name"], round(one["available_km2"], 6), round(one["p_nom_max_mw"], 6))
"""


def python(code: str, *arguments: Path) -> str:
    command = [GDAL_PYTHON, "-I", "-c", code, *map(str, arguments)]
    done = subprocess.run(command, capture_output=True, text=True, check=False)  # noqa: S603
    assert done.returncode == 0, done.stderr
    return done.stdout.strip()


@pytest.fixture
def tool(tmp_path: Path) -> Iterator[Tool]:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    folder = tmp_path / "tool"
    folder.mkdir()
    process = subprocess.Popen(  # noqa: S603
        [GDAL_PYTHON, str(TOOLS / "available-land/tool.py")],
        env={
            "PATH": os.environ["PATH"],
            "PYTHONPATH": str(TOOLS),
            "PYTHONDONTWRITEBYTECODE": "1",
            "TMPDIR": str(folder),
            "KARTA_TOOL_PORT": str(port),
        },
    )
    end = time.monotonic() + 30
    while True:
        try:
            found = read_tool("available-land", f"http://127.0.0.1:{port}")
            break
        except ToolError:
            assert time.monotonic() < end
    yield found
    process.terminate()
    process.wait(20)


def test_a_town_of_one_cell(tool: Tool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(tool_client, "POLL_SECONDS", (0.1, 0.5))
    regions, landcover, result = (tmp_path / n for n in ("regions.gpkg", "land.tif", "r.gpkg"))
    python(MAKE, regions, landcover)
    params = check_params(tool.manifest, {"technology": "onshore_wind", "region_field": "name"})
    report = run_tool(
        tool,
        params,
        {"regions": regions, "landcover": landcover},
        result,
        stop=lambda: False,
        remaining=lambda: 60.0,
        progress=lambda _: None,
        max_bytes=10_000_000,
    )
    # 317 cells are at most 1000 m from the town's: 9,683 of 10,000 are left, at 3 MW per km2.
    assert python(READ, result) == "A 96.83 290.49"
    assert (report.used["mw_per_km2"], report.used["settlement_distance_m"]) == (3, 1000)
    assert "excluded" in report.notes[0]
