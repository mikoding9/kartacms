"""raster_build against GDAL, PostgreSQL and RustFS (D-102 to D-106).

Runs only when KARTA_TEST_INGEST=true and GDAL is present, which in practice
means inside the worker container (see test_ingest_integration.py for the
command). The rasters are made by the tests with the image's GDAL Python
bindings (``/usr/bin/python3``), the same interpreter the task uses for the
value encoding. Every object and row a test creates is removed at the end.
"""

from __future__ import annotations

import json
import math
import os
import secrets
import shutil
import subprocess
import uuid
import zipfile
from collections.abc import Iterator
from datetime import timedelta
from pathlib import Path
from typing import Any

import psycopg
import pytest
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.rows import dict_row

from karta_job_types import RasterBuildJob
from karta_worker import pmtiles, raster
from karta_worker.db import Database
from karta_worker.raster import RasterError, RasterLimits
from karta_worker.storage import Storage
from karta_worker.styles import load_raster_styles
from karta_worker.tasks import cleanup, raster_build
from karta_worker.tasks.raster_build import GDAL_PYTHON, RasterDeps

pytestmark = [
    pytest.mark.skipif(
        os.environ.get("KARTA_TEST_INGEST", "").lower() != "true",
        reason="set KARTA_TEST_INGEST=true to run the raster integration tests",
    ),
    pytest.mark.skipif(
        shutil.which("gdal_translate") is None or not Path(GDAL_PYTHON).exists(),
        reason="GDAL not present (run inside the worker image)",
    ),
]

# Makes the test rasters: `make.py <kind> <path>`.
MAKE = r"""
import sys
import numpy as np
from osgeo import gdal, osr
gdal.UseExceptions()
kind, path = sys.argv[1], sys.argv[2]

def create(path, w, h, n, dtype, epsg, gt, driver="GTiff", options=()):
    ds = gdal.GetDriverByName(driver).Create(path, w, h, n, dtype, list(options))
    if gt is not None:
        ds.SetGeoTransform(gt)
    if epsg is not None:
        s = osr.SpatialReference(); s.ImportFromEPSG(epsg); ds.SetProjection(s.ExportToWkt())
    return ds

if kind == "rgb":
    # Left half red, right half blue, in UTM 48S, 30 m pixels.
    ds = create(path, 400, 300, 3, gdal.GDT_Byte, 32748, [700000, 30, 0, 9320000, 0, -30],
                options=["PHOTOMETRIC=RGB"])
    for i, (left, right) in enumerate([(200, 20), (30, 40), (30, 210)], start=1):
        a = np.full((300, 400), right, np.uint8); a[:, :200] = left
        ds.GetRasterBand(i).WriteArray(a)
elif kind == "float":
    # Float32 in EPSG:4326 with nodata; quadrants: NW 250.5 (constant), others a ramp.
    ds = create(path, 300, 200, 1, gdal.GDT_Float32, 4326, [106.80, 0.0005, 0, -6.10, 0, -0.0005])
    a = (np.arange(300 * 200, dtype=np.float32).reshape(200, 300) % 1000) / 4.0 - 10.0
    a[0:100, 0:150] = 250.5
    a[150:, 250:] = -9999
    a[199, 0] = -10.0
    b = ds.GetRasterBand(1); b.SetNoDataValue(-9999); b.WriteArray(a)
elif kind == "palette":
    ds = create(path, 256, 256, 1, gdal.GDT_Byte, 32748, [700000, 20, 0, 9320000, 0, -20])
    b = ds.GetRasterBand(1)
    ct = gdal.ColorTable()
    ct.SetColorEntry(1, (0, 128, 0, 255)); ct.SetColorEntry(2, (255, 255, 0, 255))
    b.SetRasterColorTable(ct)
    a = np.ones((256, 256), np.uint8); a[:, 128:] = 2
    b.WriteArray(a)
elif kind == "multiband":
    ds = create(path, 200, 200, 4, gdal.GDT_UInt16, 32748, [700000, 30, 0, 9320000, 0, -30])
    for i in range(1, 5):
        a = (np.arange(200 * 200).reshape(200, 200) % 200 * 10 * i + 100).astype(np.uint16)
        b = ds.GetRasterBand(i); b.SetNoDataValue(0); b.WriteArray(a)
elif kind == "asc":
    mem = create("", 50, 40, 1, gdal.GDT_Float32, 32748, [700000, 100, 0, 9320000, 0, -100],
                 driver="MEM")
    mem.GetRasterBand(1).WriteArray(np.arange(2000, dtype=np.float32).reshape(40, 50))
    mem.GetRasterBand(1).SetNoDataValue(-1)
    gdal.Translate(path, mem, format="AAIGrid")
elif kind == "classes":
    # Class codes 1, 2, 3 in vertical stripes, 8-bit, no colour table, in UTM 48S.
    ds = create(path, 300, 200, 1, gdal.GDT_Byte, 32748, [700000, 30, 0, 9320000, 0, -30])
    a = np.ones((200, 300), np.uint8); a[:, 100:200] = 2; a[:, 200:] = 3
    b = ds.GetRasterBand(1); b.SetNoDataValue(0); b.WriteArray(a)
elif kind == "nogeo":
    ds = create(path, 50, 50, 1, gdal.GDT_Byte, None, None)
    ds.GetRasterBand(1).WriteArray(np.ones((50, 50), np.uint8))
ds = None
"""

# Reads pixels: `read.py <file> [x y]...` -> JSON list of band values per pixel.
READ = r"""
import json, sys
from osgeo import gdal
gdal.UseExceptions()
ds = gdal.Open(sys.argv[1])
out = {"bands": ds.RasterCount, "size": [ds.RasterXSize, ds.RasterYSize], "pixels": []}
args = sys.argv[2:]
for x, y in zip(args[0::2], args[1::2]):
    out["pixels"].append([int(ds.GetRasterBand(i).ReadAsArray(int(x), int(y), 1, 1)[0][0])
                          for i in range(1, ds.RasterCount + 1)])
print(json.dumps(out))
"""


# The distinct values of band 1, nodata left out: `values.py <file>` -> JSON list.
VALUES = r"""
import json, sys
import numpy as np
from osgeo import gdal
gdal.UseExceptions()
ds = gdal.Open(sys.argv[1])  # kept: the band dies with its dataset
b = ds.GetRasterBand(1)
a = b.ReadAsArray()
nodata = b.GetNoDataValue()
if nodata is not None:
    a = a[a != nodata]
print(json.dumps(sorted(int(v) for v in np.unique(a))))
"""


def gdal_python(script: str, *args: str) -> str:
    result = subprocess.run(  # noqa: S603
        [GDAL_PYTHON, "-I", "-c", script, *args], capture_output=True, text=True, check=True
    )
    return result.stdout


def make(kind: str, path: Path) -> Path:
    gdal_python(MAKE, kind, str(path))
    return path


def lonlat_pixel(lon: float, lat: float, z: int) -> tuple[int, int, int, int]:
    """(tile x, tile y, pixel x, pixel y) of a point at zoom z, 256-pixel tiles."""
    n = 2**z * 256
    px = (lon + 180.0) / 360.0 * n
    r = math.radians(lat)
    py = (1.0 - math.asinh(math.tan(r)) / math.pi) / 2.0 * n
    return int(px // 256), int(py // 256), int(px % 256), int(py % 256)


class Env:
    def __init__(self, tmp: Path) -> None:
        self.tmp = tmp
        self.storage = Storage.from_env()
        self.db = Database.from_env()
        admin = conninfo_to_dict(os.environ["KARTA_TEST_ADMIN_DATABASE_URL"])
        admin["dbname"] = conninfo_to_dict(self.db.settings.url).get("dbname", "karta")
        self.admin = psycopg.connect(make_conninfo(**admin), autocommit=True, row_factory=dict_row)
        self.base = f"test-raster/{secrets.token_hex(6)}/"
        self.keys: list[str] = []
        self.uploads: list[str] = []
        self.jobs: list[str] = []
        self.layers: list[str] = []

    def deps(self, limits: RasterLimits | None = None) -> RasterDeps:
        return RasterDeps(
            db=self.db,
            storage=self.storage,
            styles=load_raster_styles(),
            limits=limits or RasterLimits(),
            timeout_seconds=900,
            tmp_root=str(self.tmp),
        )

    def q(self, query: str, *params: Any) -> list[dict[str, Any]]:
        cur = self.admin.execute(query, params)
        return cur.fetchall() if cur.description else []

    def one(self, query: str, *params: Any) -> dict[str, Any]:
        rows = self.q(query, *params)
        assert rows, query
        return rows[0]

    def upload(self, path: Path, filename: str | None = None) -> str:
        filename = filename or path.name
        data = path.read_bytes()
        key = f"{self.base}{secrets.token_hex(4)}/{filename}"
        self.storage.put(key, data, "application/octet-stream")
        self.keys.append(key)
        upload_id = str(uuid.uuid4())
        self.q(
            "INSERT INTO karta.uploads (id, storage_key, filename, size, content_type, status) "
            "VALUES (%s, %s, %s, %s, 'application/octet-stream', 'uploaded')",
            upload_id,
            key,
            filename,
            len(data),
        )
        self.uploads.append(upload_id)
        return upload_id

    def run(
        self,
        upload_id: str,
        *,
        layer_id: str | None = None,
        settings: dict[str, Any] | None = None,
        team_id: str | None = None,
        limits: RasterLimits | None = None,
        deps: RasterDeps | None = None,
        **kw: Any,
    ) -> dict[str, Any]:
        job_id = str(uuid.uuid4())
        payload: dict[str, Any] = {"job_id": job_id, "upload_id": upload_id}
        if layer_id:
            payload["layer_id"] = layer_id
        if settings:
            payload["settings"] = settings
        if team_id:
            payload["team_id"] = team_id
        self.q(
            "INSERT INTO karta.jobs (id, type, status, payload, upload_id, layer_id) "
            "VALUES (%s, 'raster_build', 'queued', %s::jsonb, %s, %s)",
            job_id,
            json.dumps(payload),
            upload_id,
            layer_id,
        )
        self.jobs.append(job_id)
        self.last_job = job_id
        result = raster_build.run(
            RasterBuildJob.model_validate(payload), deps=deps or self.deps(limits), **kw
        )
        if "layer_id" in result and result["layer_id"] not in self.layers:
            self.layers.append(result["layer_id"])
        return result

    def job(self) -> dict[str, Any]:
        return self.one("SELECT * FROM karta.jobs WHERE id = %s", self.last_job)

    def layer(self, layer_id: str) -> dict[str, Any]:
        return self.one("SELECT * FROM karta.layers WHERE id = %s", layer_id)

    def build(self, build_id: str) -> dict[str, Any]:
        return self.one("SELECT * FROM karta.builds WHERE id = %s", build_id)

    def download(self, key: str, name: str) -> Path:
        path = self.tmp / name
        path.write_bytes(self.storage.get(key))
        return path

    def tile_pixel(self, pm: Path, lon: float, lat: float, z: int) -> tuple[list[int], int]:
        """The bands of the pixel at (lon, lat) in the zoom-z tile, and the tile's band count."""
        from pmtiles.reader import MmapSource, Reader

        tx, ty, px, py = lonlat_pixel(lon, lat, z)
        with open(pm, "rb") as f:
            data = Reader(MmapSource(f)).get(z, tx, ty)
        assert data, f"no tile {z}/{tx}/{ty}"
        tile = self.tmp / f"tile-{secrets.token_hex(3)}"
        tile.write_bytes(data)
        out = json.loads(gdal_python(READ, str(tile), str(px), str(py)))
        return out["pixels"][0], out["bands"]

    def close(self) -> None:
        if self.layers:
            self.q(
                "UPDATE karta.layers SET current_build_id = NULL, mode = 'live', "
                "default_style_id = NULL WHERE id = ANY(%s::uuid[])",
                self.layers,
            )
            for row in self.q(
                "SELECT storage_key, tiles_key FROM karta.builds WHERE layer_id = ANY(%s::uuid[])",
                self.layers,
            ):
                self.keys += [k for k in (row["storage_key"], row["tiles_key"]) if k]
            self.q("DELETE FROM karta.builds WHERE layer_id = ANY(%s::uuid[])", self.layers)
            self.q("DELETE FROM karta.layers WHERE id = ANY(%s::uuid[])", self.layers)
        if self.jobs:
            self.q("DELETE FROM karta.jobs WHERE id = ANY(%s::uuid[])", self.jobs)
        if self.uploads:
            self.q("DELETE FROM karta.uploads WHERE id = ANY(%s::uuid[])", self.uploads)
        for key in self.keys:
            self.storage.delete(key)
        for layer_id in self.layers:
            for obj in self.storage.list(f"builds/{layer_id}/"):
                self.storage.delete(obj.key)
        self.admin.close()


@pytest.fixture
def env(tmp_path: Path) -> Iterator[Env]:
    e = Env(tmp_path)
    try:
        yield e
    finally:
        e.close()


def assert_built(env: Env, result: dict[str, Any], kind: str) -> tuple[dict, dict, Path]:
    assert result["kind"] == kind
    assert result["layer_ids"] == [result["layer_id"]]
    job = env.job()
    assert job["status"] == "succeeded", job["error"]
    assert job["progress"] == 1
    assert str(job["layer_id"]) == result["layer_id"]
    layer = env.layer(result["layer_id"])
    build = env.build(result["build_id"])
    assert layer["kind"] == "raster" and layer["source_type"] == "upload"
    assert layer["mode"] == "published" and layer["visibility"] == "private"
    assert str(layer["current_build_id"]) == result["build_id"]
    assert layer["source_table"] is None and layer["attributes"] == []
    assert layer["default_style_id"] is not None
    assert build["format"] == "cog"
    assert build["storage_key"] == f"builds/{layer['id']}/{build['id']}.tif"
    assert build["tiles_key"] == f"builds/{layer['id']}/{build['id']}.pmtiles"
    assert (layer["min_zoom"], layer["max_zoom"]) == (build["min_zoom"], build["max_zoom"])
    assert layer["raster"]["settings"]["kind"] == kind
    pm = env.download(build["tiles_key"], f"{build['id']}.pmtiles")
    header = pmtiles.read(pm)
    assert (header.min_zoom, header.max_zoom) == (build["min_zoom"], build["max_zoom"])
    assert layer["raster"]["tileFormat"] == header.tile_type
    # Below GDAL's levels the worker cuts its own, so a small raster stays visible
    # when zoomed out: down to where it is LOW_ZOOM_PIXELS across.
    assert build["min_zoom"] <= raster.low_zoom_floor(layer["extent"])
    w, s, e, n = layer["extent"]
    env.tile_pixel(pm, (w + e) / 2, (s + n) / 2, build["min_zoom"])  # the tile exists
    w, _s, _e, n = layer["extent"]
    assert header.bounds[0] == pytest.approx(w, abs=1e-6)
    assert header.bounds[3] == pytest.approx(n, abs=1e-6)
    assert env.one("SELECT status FROM karta.uploads WHERE id = %s", layer["upload_id"])[
        "status"
    ] == ("done")
    return layer, build, pm


def cog_tiling(env: Env, build: dict[str, Any]) -> str:
    cog = env.download(build["storage_key"], f"{build['id']}.tif")
    out = subprocess.run(  # noqa: S603
        ["gdalinfo", "-json", "-mdd", "all", str(cog)],  # noqa: S607
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    info = json.loads(out)
    md = info.get("metadata") or {}
    assert md.get("IMAGE_STRUCTURE", {}).get("LAYOUT") == "COG"
    return md.get("TILING_SCHEME", {}).get("NAME", "")


# --- Kinds, end to end ---------------------------------------------------------------------


def test_rgb_imagery(env: Env) -> None:
    upload = env.upload(make("rgb", env.tmp / "Ortho photo.tif"))
    result = env.run(upload)
    layer, build, pm = assert_built(env, result, "imagery")
    assert layer["title"] == "Ortho photo"
    assert layer["slug"].startswith("ortho-photo")
    assert layer["raster"]["inspection"]["crs"] == "EPSG:32748"
    assert layer["raster"]["proposed"] == {"kind": "imagery"}
    assert "statistics" not in layer["raster"]
    assert build["tile_encoding"] == "image" and build["encoding"] is None
    assert pmtiles.read(pm).tile_type == "webp"
    assert cog_tiling(env, build) == "GoogleMapsCompatible"
    style = env.one("SELECT spec FROM karta.styles WHERE id = %s", layer["default_style_id"])
    assert style["spec"]["layers"][0]["type"] == "raster"
    # A point in the red half, a quarter in from the west edge.
    w, s, e, n = layer["extent"]
    pixel, _bands = env.tile_pixel(pm, w + (e - w) * 0.25, (s + n) / 2, build["max_zoom"])
    assert abs(pixel[0] - 200) <= 12 and abs(pixel[1] - 30) <= 12 and abs(pixel[2] - 30) <= 12
    pixel, _ = env.tile_pixel(pm, w + (e - w) * 0.75, (s + n) / 2, build["min_zoom"])
    assert abs(pixel[0] - 20) <= 15 and abs(pixel[2] - 210) <= 15


def test_float_data_values(env: Env) -> None:
    upload = env.upload(make("float", env.tmp / "rainfall.tif"))
    result = env.run(upload)
    layer, build, pm = assert_built(env, result, "data")
    inspection = layer["raster"]["inspection"]
    assert inspection["crs"] == "EPSG:4326"
    assert inspection["bands"][0]["nodata"] == -9999
    assert layer["raster"]["settings"] == {"kind": "data", "band": 1, "elevation": False}
    assert build["tile_encoding"] == "dem"
    enc = build["encoding"]
    stats = layer["raster"]["statistics"]
    # The band's statistics after warping: the constant block keeps the maximum.
    assert stats["max"] == pytest.approx(250.5) and -10.0 <= stats["min"] < 0
    assert enc == pytest.approx(raster.dem_encoding(stats["min"], stats["max"]))
    assert pmtiles.read(pm).tile_type == "png"
    assert cog_tiling(env, build) == "GoogleMapsCompatible"
    # Inside the constant NW quadrant the value is the source's, within scale.
    lon, lat = 106.80 + 0.0005 * 60, -6.10 - 0.0005 * 40
    for z in (build["max_zoom"], build["min_zoom"]):
        pixel, _ = env.tile_pixel(pm, lon, lat, z)
        value = raster.decode(*pixel[:3], enc)
        assert value is not None
        assert abs(value - 250.5) <= enc["scale"] * 1.01, (z, value)
    # The nodata corner (SE) decodes to nodata.
    lon, lat = 106.80 + 0.0005 * 290, -6.10 - 0.0005 * 190
    pixel, _ = env.tile_pixel(pm, lon, lat, build["max_zoom"])
    assert raster.decode(*pixel[:3], enc) is None
    # The style maps the ramp to values, nodata transparent.
    style = env.one("SELECT spec FROM karta.styles WHERE id = %s", layer["default_style_id"])
    stops = style["spec"]["layers"][0]["paint"]["color-relief-color"][3:]
    assert stops[0] == pytest.approx(enc["offset"]) and stops[1] == "rgba(0,0,0,0)"
    assert stops[3] == "rgba(0,0,0,0)"
    assert stops[4] == pytest.approx(stats["min"]) and stops[-2] == pytest.approx(stats["max"])


def test_categorical_data_keeps_its_codes(env: Env) -> None:
    upload = env.upload(make("classes", env.tmp / "landuse.tif"))
    result = env.run(upload)
    layer, build, pm = assert_built(env, result, "data")
    # One 8-bit band without a colour table is proposed as categories.
    assert layer["raster"]["proposed"] == {
        "kind": "data",
        "band": 1,
        "elevation": False,
        "categorical": True,
    }
    assert layer["raster"]["settings"]["categorical"] is True
    # The warp used nearest: no in-between codes at the stripe edges.
    cog = env.download(build["storage_key"], f"{build['id']}.tif")
    assert json.loads(gdal_python(VALUES, str(cog))) == [1, 2, 3]
    enc = build["encoding"]
    w, s, e, n = layer["extent"]
    for z in (build["max_zoom"], build["min_zoom"] + 2):
        pixel, _ = env.tile_pixel(pm, w + (e - w) * 0.5, (s + n) / 2, z)
        assert round(raster.decode(*pixel[:3], enc)) == 2, z


def test_palette_imagery(env: Env) -> None:
    upload = env.upload(make("palette", env.tmp / "landcover.tif"))
    result = env.run(upload)
    layer, build, pm = assert_built(env, result, "imagery")
    assert layer["raster"]["inspection"]["bands"][0]["hasColorTable"] is True
    assert pmtiles.read(pm).tile_type == "png"
    w, s, e, n = layer["extent"]
    for z in (build["max_zoom"], build["min_zoom"]):
        pixel, _ = env.tile_pixel(pm, w + (e - w) * 0.25, (s + n) / 2, z)
        assert pixel[:3] == [0, 128, 0]
        pixel, _ = env.tile_pixel(pm, w + (e - w) * 0.75, (s + n) / 2, z)
        assert pixel[:3] == [255, 255, 0]


def test_multiband(env: Env) -> None:
    upload = env.upload(make("multiband", env.tmp / "landsat.tif"))
    result = env.run(upload)
    layer, build, pm = assert_built(env, result, "multiband")
    assert layer["raster"]["settings"] == {
        "kind": "multiband",
        "bands": [1, 2, 3],
        "stretch": "percent",
    }
    assert build["tile_encoding"] == "image"
    w, s, e, n = layer["extent"]
    pixel, bands = env.tile_pixel(pm, (w + e) / 2, (s + n) / 2, build["max_zoom"])
    assert bands in (3, 4) and pixel[:3] != [0, 0, 0]


def test_zipped_ascii_grid(env: Env) -> None:
    asc = make("asc", env.tmp / "heights.asc")
    archive = env.tmp / "heights.zip"
    with zipfile.ZipFile(archive, "w") as z:
        z.write(asc, "grid/dtm.asc")
        z.write(env.tmp / "heights.prj", "grid/dtm.prj")
    result = env.run(env.upload(archive))
    layer, _build, _ = assert_built(env, result, "data")
    inspection = layer["raster"]["inspection"]
    assert inspection["driver"] == "AAIGrid" and inspection["crs"]
    # The member is named dtm: elevation, with a hillshade in the style.
    assert layer["raster"]["settings"]["elevation"] is True
    style = env.one("SELECT spec FROM karta.styles WHERE id = %s", layer["default_style_id"])
    assert [ly["type"] for ly in style["spec"]["layers"]] == ["color-relief", "hillshade"]
    assert layer["title"] == "Heights"


# --- Refusals --------------------------------------------------------------------------------


def refused(env: Env, upload: str, match: str, **kw: Any) -> None:
    with pytest.raises(RasterError, match=match):
        env.run(upload, **kw)
    job = env.job()
    assert job["status"] == "failed" and match.lower() in job["error"].lower()
    row = env.one("SELECT status, error FROM karta.uploads WHERE id = %s", upload)
    assert row["status"] == "failed"
    assert env.q("SELECT id FROM karta.layers WHERE upload_id = %s", upload) == []


VRT = """<VRTDataset rasterXSize="10" rasterYSize="10">
  <VRTRasterBand dataType="Byte" band="1">
    <SimpleSource><SourceFilename>/etc/passwd</SourceFilename></SimpleSource>
  </VRTRasterBand>
</VRTDataset>
"""


def test_refuses_a_vrt(env: Env) -> None:
    path = env.tmp / "evil.vrt"
    path.write_text(VRT)
    refused(env, env.upload(path), "cannot process this kind of raster")
    path = env.tmp / "evil.tif"
    path.write_text(VRT)
    refused(env, env.upload(path), "Reading the file as GeoTIFF failed")


def test_refuses_two_rasters_in_a_zip(env: Env) -> None:
    a = make("rgb", env.tmp / "a.tif")
    archive = env.tmp / "two.zip"
    with zipfile.ZipFile(archive, "w") as z:
        z.write(a, "a.tif")
        z.write(a, "b.tif")
    refused(env, env.upload(archive), "more than one raster")


def test_refuses_no_georeferencing(env: Env) -> None:
    refused(env, env.upload(make("nogeo", env.tmp / "plain.tif")), "no georeferencing")


def test_refuses_too_many_pixels(env: Env) -> None:
    upload = env.upload(make("rgb", env.tmp / "big.tif"))
    refused(env, upload, "Karta accepts at most", limits=RasterLimits(max_pixels=1000))


def test_refuses_settings_that_do_not_fit(env: Env) -> None:
    upload = env.upload(make("float", env.tmp / "values.tif"))
    refused(env, upload, "Imagery needs", settings={"kind": "imagery"})


# --- Reprocess, cancel and cleanup -------------------------------------------------------------


def test_reprocess_swaps_builds_and_cleanup_deletes_both_keys(env: Env) -> None:
    upload = env.upload(make("multiband", env.tmp / "scene.tif"))
    first = env.run(upload)
    layer_id = first["layer_id"]
    before = env.layer(layer_id)
    style_before = env.one(
        "SELECT spec FROM karta.styles WHERE id = %s", before["default_style_id"]
    )
    old = env.build(first["build_id"])

    # Same kind family (pictures): the style stays.
    second = env.run(
        upload,
        layer_id=layer_id,
        settings={"kind": "multiband", "bands": [3, 2, 1], "stretch": "minmax"},
    )
    assert second["layer_ids"] == [layer_id] and second["kind"] == "multiband"
    assert env.job()["status"] == "succeeded"
    after = env.layer(layer_id)
    assert str(after["current_build_id"]) == second["build_id"]
    assert after["revision"] == before["revision"] + 1
    assert after["raster"]["settings"]["bands"] == [3, 2, 1]
    assert env.build(first["build_id"])["superseded_at"] is not None
    style_after = env.one("SELECT spec FROM karta.styles WHERE id = %s", after["default_style_id"])
    assert style_after["spec"] == style_before["spec"]

    # Pictures to values: the default style becomes the data style.
    third = env.run(upload, layer_id=layer_id, settings={"kind": "data", "band": 4})
    assert third["kind"] == "data"
    after = env.layer(layer_id)
    assert after["default_style_id"] == before["default_style_id"]
    spec = env.one("SELECT spec FROM karta.styles WHERE id = %s", after["default_style_id"])["spec"]
    assert spec["layers"][0]["type"] == "color-relief"
    assert env.build(third["build_id"])["tile_encoding"] == "dem"

    # The superseded builds' files go, both of each, and their rows.
    counts = cleanup.cleanup(env.db, env.storage, grace=timedelta(0), only_layers=[layer_id])
    assert counts["deleted_builds"] == 2
    for key in (old["storage_key"], old["tiles_key"]):
        assert not env.storage.exists(key)
    assert env.q("SELECT id FROM karta.builds WHERE id = %s", first["build_id"]) == []
    current = env.build(third["build_id"])
    assert env.storage.exists(current["storage_key"]) and env.storage.exists(current["tiles_key"])

    # Orphaned files (no row) under the layer go too.
    orphan = str(uuid.uuid4())
    for ext in ("tif", "pmtiles"):
        env.storage.put(f"builds/{layer_id}/{orphan}.{ext}", b"x")
    counts = cleanup.cleanup(env.db, env.storage, grace=timedelta(0), only_layers=[layer_id])
    assert counts["deleted_orphans"] == 2
    assert not env.storage.exists(f"builds/{layer_id}/{orphan}.tif")
    assert env.storage.exists(current["tiles_key"])


def test_the_uploads_team_gets_the_raster_without_write(env: Env) -> None:
    """D-169: read, export and manage; a raster has no features to write."""
    team_id = str(uuid.uuid4())
    env.q("INSERT INTO karta.teams (id, name) VALUES (%s, %s)", team_id, f"test-{team_id[:8]}")
    try:
        given = env.run(env.upload(make("rgb", env.tmp / "given.tif")), team_id=team_id)
    finally:
        rows = env.q(
            "SELECT layer_id, action::text AS action, row_filter FROM karta.permissions "
            "WHERE team_id = %s ORDER BY action::text",
            team_id,
        )
        env.q("DELETE FROM karta.teams WHERE id = %s", team_id)
    assert "team_gone" not in given
    assert [(str(r["layer_id"]), r["action"], r["row_filter"]) for r in rows] == [
        (given["layer_id"], action, None) for action in ("export", "manage", "read")
    ]
    # The team is gone: the layer is made all the same, for admins only.
    alone = env.run(env.upload(make("rgb", env.tmp / "alone.tif")), team_id=team_id)
    assert alone["team_gone"] is True and env.job()["result"]["team_gone"] is True
    assert not env.q("SELECT 1 FROM karta.permissions WHERE layer_id = %s", alone["layer_id"])


def test_replace_with_a_new_upload(env: Env) -> None:
    """A different upload with layer_id is a replace (D-116): settings kept when they fit."""
    first = env.run(env.upload(make("palette", env.tmp / "classes.tif")))
    layer_id = first["layer_id"]
    before = env.layer(layer_id)

    # Imagery settings fit the new RGB file: kept.
    other = env.upload(make("rgb", env.tmp / "ortho.tif"))
    second = env.run(other, layer_id=layer_id)
    assert second["layer_ids"] == [layer_id] and second["kind"] == "imagery"
    assert (second["upload_id"], second["settings_source"]) == (other, "kept")
    assert env.job()["status"] == "succeeded"
    after = env.layer(layer_id)
    assert str(after["upload_id"]) == other
    assert str(after["current_build_id"]) == second["build_id"]
    assert after["revision"] == before["revision"] + 1
    assert (after["slug"], after["title"]) == (before["slug"], before["title"])
    assert after["raster"]["inspection"]["bands"][0]["hasColorTable"] is False
    assert env.build(first["build_id"])["superseded_at"] is not None
    assert env.one("SELECT status FROM karta.uploads WHERE id = %s", other)["status"] == "done"

    # Imagery does not fit a float raster: the proposal, and the data style.
    values = env.upload(make("float", env.tmp / "rain.tif"))
    third = env.run(values, layer_id=layer_id)
    assert (third["kind"], third["settings_source"]) == ("data", "proposed")
    after = env.layer(layer_id)
    assert str(after["upload_id"]) == values
    assert after["default_style_id"] == before["default_style_id"]
    spec = env.one("SELECT spec FROM karta.styles WHERE id = %s", after["default_style_id"])["spec"]
    assert spec["layers"][0]["type"] == "color-relief"

    # Given settings win.
    again = env.upload(make("multiband", env.tmp / "scene.tif"))
    fourth = env.run(again, layer_id=layer_id, settings={"kind": "data", "band": 2})
    assert (fourth["kind"], fourth["settings_source"]) == ("data", "given")

    # A reprocess (same upload) has no settings_source and keeps the upload.
    fifth = env.run(again, layer_id=layer_id)
    assert "settings_source" not in fifth and "upload_id" not in fifth
    assert str(env.layer(layer_id)["upload_id"]) == again


def test_replace_that_fails_leaves_the_layer(env: Env) -> None:
    first = env.run(env.upload(make("palette", env.tmp / "classes.tif")))
    layer_id = first["layer_id"]
    before = env.layer(layer_id)
    other = env.upload(make("nogeo", env.tmp / "plain.tif"))
    with pytest.raises(RasterError, match="no georeferencing"):
        env.run(other, layer_id=layer_id)
    assert env.job()["status"] == "failed"
    assert env.one("SELECT status FROM karta.uploads WHERE id = %s", other)["status"] == "failed"
    after = env.layer(layer_id)
    assert after["upload_id"] == before["upload_id"]
    assert after["revision"] == before["revision"]
    assert after["current_build_id"] == before["current_build_id"]


def test_cancel_after_upload_deletes_the_files(env: Env) -> None:
    put: list[str] = []

    class Watching(Storage):
        def put_file(self, key: str, path: Any, content_type: str | None = None) -> None:
            super().put_file(key, path, content_type)
            put.append(key)

    deps = env.deps()
    deps.storage = Watching(env.storage.settings)
    upload = env.upload(make("palette", env.tmp / "cancelled.tif"))
    result = env.run(upload, deps=deps, stop=lambda: bool(put))
    assert result["status"] == "stopped"
    assert put and all(not env.storage.exists(k) for k in put)
    assert env.job()["status"] == "failed"
    assert env.q("SELECT id FROM karta.layers WHERE upload_id = %s", upload) == []
