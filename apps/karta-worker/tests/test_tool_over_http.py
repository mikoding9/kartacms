"""Custom tools from end to end, through the worker's client (D-260): the example, and one that
reads a raster. They need GDAL's Python, which the worker's image has. The example's own tests
are in tools/nearest-place/tests."""

from __future__ import annotations

import os
import socket
import subprocess
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import pytest

from karta_worker import tool_client
from karta_worker.tool_client import Tool, ToolError, check_params, read_tool, run_tool
from karta_worker.tools import GDAL_PYTHON

TOOLS = Path(__file__).resolve().parents[3] / "tools"
EXAMPLE = TOOLS / "nearest-place"


def has_gdal() -> bool:
    command = [GDAL_PYTHON, "-I", "-c", "import numpy, osgeo.gdal"]
    return subprocess.run(command, capture_output=True, check=False).returncode == 0  # noqa: S603


pytestmark = pytest.mark.skipif(not has_gdal(), reason="GDAL's Python is not here")

TO_GEOPACKAGE = """
import sys
from osgeo import gdal
gdal.UseExceptions()
gdal.VectorTranslate(sys.argv[2], sys.argv[1], format="GPKG").Close()
"""
READ = """
import sys
from osgeo import ogr
ogr.UseExceptions()
source = ogr.Open(sys.argv[1])
for one in source.GetLayer(0):
    print(one["name"], one["nearest_name"], round(one["nearest_km"], 2), one["too_far"])
"""


def python(code: str, *arguments: Path) -> str:
    command = [GDAL_PYTHON, "-I", "-c", code, *map(str, arguments)]
    done = subprocess.run(command, capture_output=True, text=True, check=False)  # noqa: S603
    assert done.returncode == 0, done.stderr
    return done.stdout.strip()


@contextmanager
def running(name: str, script: Path, folder: Path) -> Iterator[Tool]:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    folder.mkdir()
    process = subprocess.Popen(  # noqa: S603
        [GDAL_PYTHON, str(script)],
        env={
            "PATH": os.environ["PATH"],
            "PYTHONPATH": str(TOOLS),
            "PYTHONDONTWRITEBYTECODE": "1",
            "TMPDIR": str(folder),
            "KARTA_TOOL_PORT": str(port),
        },
    )
    try:
        end = time.monotonic() + 30
        while True:
            try:
                found = read_tool(name, f"http://127.0.0.1:{port}")
                break
            except ToolError:
                assert time.monotonic() < end
        yield found
    finally:
        process.terminate()
        process.wait(20)


@pytest.fixture
def example(tmp_path: Path) -> Iterator[Tool]:
    with running("nearest-place", EXAMPLE / "tool.py", tmp_path / "tool") as found:
        yield found


@pytest.fixture
def cells_tool(tmp_path: Path) -> Iterator[Tool]:
    with running("count-cells", Path(__file__).parent / "cells_tool.py", tmp_path / "tool") as it:
        yield it


def test_the_example(example: Tool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(tool_client, "POLL_SECONDS", (0.1, 0.5))
    files = {name: tmp_path / f"{name}.gpkg" for name in ("areas", "places")}
    for name, file in files.items():
        python(TO_GEOPACKAGE, EXAMPLE / f"sample/{name}.geojson", file)
    result = tmp_path / "result.gpkg"
    report = run_tool(
        example,
        check_params(example.manifest, {"name_field": "name"}),
        files,
        result,
        stop=lambda: False,
        remaining=lambda: 60.0,
        progress=lambda _: None,
        max_bytes=10_000_000,
    )
    # A tenth of a degree of latitude is 11.06 km here, 0.3 of longitude 33.4 km.
    assert python(READ, result).splitlines() == [
        "North Hill 11.06 False",
        "South Harbour 0.0 False",
        "Ring Lake 33.4 True",
        "Islands Lake 61.47 True",
    ]
    assert report.used == {"limit_km": 30, "places": 3}
    assert "not by road" in report.notes[0]


def test_a_tool_with_another_name(example: Tool) -> None:
    with pytest.raises(ToolError, match="has another name itself"):
        read_tool("nearest-town", example.url)
