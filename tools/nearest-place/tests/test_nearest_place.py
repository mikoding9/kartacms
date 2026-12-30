"""The example on its sample, against distances worked out by hand. It needs GDAL's Python."""

import json
import subprocess
import sys
from pathlib import Path

import pytest

pytest.importorskip("osgeo")
from osgeo import ogr

HERE = Path(__file__).resolve().parents[1]
SAMPLE = HERE / "sample"
# On the WGS 84 ellipsoid: one degree of longitude on the equator is 111.3195 km, and
# 0.1 degrees of latitude near it are 11.0574 km.
LON, LAT = 111.3195, 110.574


def make(tmp_path: Path, places: Path = SAMPLE / "places.geojson", **params: object):
    settings = tmp_path / "p.json"
    settings.write_text(json.dumps({"name_field": "name", **params}), encoding="utf-8")
    result = tmp_path / "result.gpkg"
    command = [sys.executable, str(HERE / "tool.py"), "run", "--params", str(settings)]
    command += ["--input", f"areas={SAMPLE / 'areas.geojson'}", "--input", f"places={places}"]
    done = subprocess.run(  # noqa: S603
        [*command, "--out", str(result)],
        capture_output=True,
        text=True,
        check=False,
        env={"PYTHONPATH": str(HERE.parent), "PATH": "/usr/bin:/bin"},
    )
    if done.returncode:
        return done.stdout + done.stderr
    source = ogr.Open(str(result))
    return {f["name"]: (f["nearest_name"], f["nearest_km"], f["too_far"]) for f in source[0]}


def test_the_sample(tmp_path: Path) -> None:
    made = make(tmp_path)
    assert list(made) == ["North", "South", "Ring", "Islands"]
    assert [m[0] for m in made.values()] == ["Hill", "Harbour", "Lake", "Lake"]
    assert made["North"][1] == pytest.approx(0.1 * LAT, abs=0.01)
    assert made["South"][1] == 0
    # The centre of the ring is in its hole, and that of the islands between them.
    assert made["Ring"][1] == pytest.approx(0.3 * LON, abs=0.01)
    assert made["Islands"][1] == pytest.approx(
        (0.55**2 * LON**2 + 0.05**2 * LAT**2) ** 0.5, abs=0.1
    )
    assert [m[2] for m in made.values()] == [0, 0, 1, 1]


def test_the_limit(tmp_path: Path) -> None:
    assert [m[2] for m in make(tmp_path, limit_km=40).values()] == [0, 0, 0, 1]


def test_no_places(tmp_path: Path) -> None:
    places = tmp_path / "none.geojson"
    places.write_text('{"type": "FeatureCollection", "features": []}', encoding="utf-8")
    assert "The layer of places has no points." in make(tmp_path, places)
