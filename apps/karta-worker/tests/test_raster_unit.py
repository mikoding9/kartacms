"""raster: inspection, the proposal, the value encoding, zooms and styles (no GDAL needed)."""

from __future__ import annotations

import itertools
import math
import sqlite3
import uuid
from pathlib import Path
from typing import Any

import pytest

from karta_worker import raster
from karta_worker.raster import RasterError, RasterLimits
from karta_worker.styles import load_raster_styles, raster_style
from karta_worker.tasks import cleanup, raster_build


def band(index: int = 1, type_: str = "Byte", interp: str = "Gray", **kw: Any) -> dict[str, Any]:
    return {"band": index, "type": type_, "colorInterpretation": interp, **kw}


def info(bands_: list[dict[str, Any]], **kw: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "driverShortName": "GTiff",
        "size": [100, 50],
        "geoTransform": [500000, 30, 0, 9300000, 0, -30],
        "coordinateSystem": {"wkt": 'PROJCRS["WGS 84 / UTM zone 48S",...]'},
        "stac": {"proj:epsg": 32748},
        "wgs84Extent": {
            "type": "Polygon",
            "coordinates": [[[105.0, -6.33], [105.0, -6.39], [105.08, -6.39], [105.08, -6.33]]],
        },
        "bands": bands_,
    }
    base.update(kw)
    return base


RGB = [band(1, interp="Red"), band(2, interp="Green"), band(3, interp="Blue")]
LIMITS = RasterLimits()


def inspected(bands: list[dict[str, Any]], **kw: Any) -> dict[str, Any]:
    return raster.inspect(info(bands, **kw), driver="GTiff", limits=LIMITS)


# --- Inspection ----------------------------------------------------------------------


def test_inspection_fields() -> None:
    i = inspected([band(1, "Float32", noDataValue=-9999, minimum=1.5, maximum=9.0, mean=4.0)])
    assert i["driver"] == "GTiff"
    assert (i["width"], i["height"]) == (100, 50)
    assert i["crs"] == "EPSG:32748"
    assert i["resolution"] == [30.0, 30.0]
    assert i["extent4326"] == [105.0, -6.39, 105.08, -6.33]
    b = i["bands"][0]
    assert b["nodata"] == -9999 and b["min"] == 1.5 and b["max"] == 9.0 and b["mean"] == 4.0
    assert b["hasColorTable"] is False


def test_inspection_crs_name_from_wkt_without_epsg() -> None:
    i = inspected(RGB, stac={})
    assert i["crs"] == "WGS 84 / UTM zone 48S"


def test_nan_nodata_is_a_string() -> None:
    i = inspected([band(1, "Float32", noDataValue="nan")])
    assert i["bands"][0]["nodata"] == "nan"


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"geoTransform": None}, "no georeferencing"),
        ({"coordinateSystem": {}}, "no georeferencing"),
        ({"wgs84Extent": None}, "can't be used on a web map"),
        ({"metadata": {"SUBDATASETS": {"SUBDATASET_1_NAME": "x"}}}, "holds several rasters"),
        ({"driverShortName": "VRT"}, "not a GeoTIFF"),
        ({"bands": []}, "no picture or values"),
    ],
)
def test_inspection_refusals(change: dict[str, Any], message: str) -> None:
    with pytest.raises(RasterError, match=message):
        raster.inspect(info(RGB, **change), driver="GTiff", limits=LIMITS)


def test_too_many_pixels() -> None:
    with pytest.raises(RasterError, match="at most 4,999"):
        raster.inspect(info(RGB), driver="GTiff", limits=RasterLimits(max_pixels=4999))


def test_driver_must_match_the_extension() -> None:
    with pytest.raises(RasterError, match="not a JPEG 2000 file"):
        raster.inspect(info(RGB), driver="JP2OpenJPEG", limits=LIMITS)


def test_input_driver_by_extension() -> None:
    assert raster.input_driver("a.TIF") == "GTiff"
    assert raster.input_driver("a.asc") == "AAIGrid"
    for name in ("a.vrt", "a.nc", "a.png", "a"):
        with pytest.raises(RasterError, match="cannot process this kind of raster"):
            raster.input_driver(name)


def test_zip_raster() -> None:
    assert raster.zip_raster(["dem.asc", "dem.prj", "__MACOSX/._dem.asc"]) == "dem.asc"
    with pytest.raises(RasterError, match="more than one raster"):
        raster.zip_raster(["a.tif", "b/c.tif"])
    with pytest.raises(RasterError, match="no raster"):
        raster.zip_raster(["a.shp", "../x.tif", "x.vrt"])


def test_read_config_by_source() -> None:
    plain = raster.read_config({"GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR"}, zipped=False)
    assert plain == {"GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR", "GDAL_PAM_ENABLED": "NO"}
    zipped = raster.read_config({"GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR"}, zipped=True)
    assert zipped["GDAL_DISABLE_READDIR_ON_OPEN"] == "FALSE"


# --- The proposal and the settings -------------------------------------------------------


def test_proposal() -> None:
    assert raster.propose(inspected(RGB), "x.tif") == {"kind": "imagery"}
    rgba = [*RGB, band(4, interp="Alpha")]
    assert raster.propose(inspected(rgba), "x.tif") == {"kind": "imagery"}
    palette = [band(1, interp="Palette", colorTable={"entries": [[0, 0, 0, 255]]})]
    assert raster.propose(inspected(palette), "x.tif") == {"kind": "imagery"}
    assert raster.propose(inspected([band(1, "Float32")]), "x.tif") == {
        "kind": "data",
        "band": 1,
        "elevation": False,
    }
    # One 8-bit band without a colour table: class codes.
    assert raster.propose(inspected([band(1)]), "x.tif") == {
        "kind": "data",
        "band": 1,
        "elevation": False,
        "categorical": True,
    }
    assert "categorical" not in raster.propose(inspected([band(1, "Int16")]), "x.tif")
    assert "categorical" not in raster.propose(inspected([band(1)]), "dem.tif")
    four = [band(i, "UInt16", "Undefined") for i in range(1, 5)]
    assert raster.propose(inspected(four), "x.tif") == {
        "kind": "multiband",
        "bands": [1, 2, 3],
        "stretch": "percent",
    }
    # Three Byte bands without RGB interpretation are multiband.
    gray3 = [band(i) for i in range(1, 4)]
    assert raster.propose(inspected(gray3), "x.tif")["kind"] == "multiband"


@pytest.mark.parametrize(
    ("b", "filename", "elevation"),
    [
        (band(1, "Float32"), "Jakarta_DEM.tif", True),
        (band(1, "Float32"), "srtm-dsm-30m.tif", True),
        (band(1, "Float32"), "demography.tif", False),
        (band(1, "Float32", description="Elevation above sea level"), "x.tif", True),
        (band(1, "Int16", unit="m"), "x.tif", True),
        (band(1, "Float32", description="rainfall"), "x.tif", False),
    ],
)
def test_elevation_detection(b: dict[str, Any], filename: str, elevation: bool) -> None:
    assert raster.propose(inspected([b]), filename)["elevation"] is elevation


def test_resolve_settings() -> None:
    i = inspected([band(1, "Float32"), band(2, "Float32")])
    assert raster.resolve_settings({"kind": "data", "band": 2}, i, "x.tif") == {
        "kind": "data",
        "band": 2,
        "elevation": False,
    }
    with pytest.raises(RasterError, match="Band 3 does not exist"):
        raster.resolve_settings({"kind": "data", "band": 3}, i, "x.tif")
    with pytest.raises(RasterError, match="Imagery needs"):
        raster.resolve_settings({"kind": "imagery"}, i, "x.tif")
    with pytest.raises(RasterError, match="Band 3 does not exist"):
        raster.resolve_settings({"kind": "multiband", "bands": [1, 2, 3]}, i, "x.tif")
    many = inspected([band(n, "UInt16") for n in range(1, 5)])
    assert raster.resolve_settings({"kind": "multiband", "nodata": 0}, many, "x.tif") == {
        "kind": "multiband",
        "bands": [1, 2, 3],
        "stretch": "percent",
        "nodata": 0.0,
    }


def test_categorical_settings() -> None:
    i = inspected([band(1, "Int16")])
    assert raster.resolve_settings({"kind": "data", "categorical": True}, i, "x.tif") == {
        "kind": "data",
        "band": 1,
        "elevation": False,
        "categorical": True,
    }
    # False is the default and is not recorded.
    assert "categorical" not in raster.resolve_settings(
        {"kind": "data", "categorical": False}, i, "x.tif"
    )
    with pytest.raises(RasterError, match="both elevation and categories"):
        raster.resolve_settings({"kind": "data", "elevation": True, "categorical": True}, i, "x")


def test_image_modes() -> None:
    assert raster.image_mode({"kind": "imagery"}, inspected(RGB)) == "rgb"
    rgba = inspected([*RGB, band(4, interp="Alpha")])
    assert raster.image_mode({"kind": "imagery"}, rgba) == "rgba"
    palette = inspected([band(1, interp="Palette", colorTable={"entries": []})])
    # An empty table is no table.
    assert raster.propose(palette, "x.tif")["kind"] == "data"
    palette = inspected([band(1, interp="Palette", colorTable={"entries": [[1, 2, 3, 255]]})])
    assert raster.image_mode({"kind": "imagery"}, palette) == "palette"
    assert raster_build.tile_format("palette") == "png"
    assert raster_build.tile_format("data") == "png"
    assert raster_build.tile_format("rgb") == "webp"


def test_percentiles_from_a_histogram() -> None:
    hist = {"histogram": {"min": 0, "max": 100, "buckets": [1] * 100}}
    lo, hi = raster.percentiles(hist)
    assert lo == pytest.approx(2.0) and hi == pytest.approx(98.0)
    with pytest.raises(RasterError):
        raster.percentiles({"histogram": {"min": 0, "max": 1, "buckets": [0, 0]}})


# --- The value encoding -------------------------------------------------------------------


def test_encoding_ends() -> None:
    enc = raster.dem_encoding(-12.5, 3000.25)
    gap = raster.encoding_gap(-12.5, 3000.25)
    assert gap == pytest.approx(3012.75e-3)
    assert enc["offset"] == pytest.approx(-12.5 - gap)
    assert enc["scale"] == pytest.approx((3000.25 - enc["offset"]) / (2**24 - 1))
    assert raster.encode(3000.25, enc) == (255, 255, 255)  # max is 2^24 - 1
    low = raster.encode(-12.5, enc)
    assert low != (0, 0, 0)
    assert raster.decode(*low, enc) == pytest.approx(-12.5, abs=enc["scale"])
    assert raster.encode(None, enc) == (0, 0, 0)
    assert raster.encode(math.nan, enc) == (0, 0, 0)
    assert raster.decode(0, 0, 0, enc) is None
    assert raster.decode(255, 255, 255, enc) == pytest.approx(3000.25)
    # Values outside the range clamp to the ends, never to nodata.
    assert raster.encode(-1e9, enc) == (0, 0, 1)
    assert raster.encode(1e9, enc) == (255, 255, 255)


def test_gap_is_visible_in_float32() -> None:
    import struct

    def f32(v: float) -> float:
        return struct.unpack("f", struct.pack("f", v))[0]

    for lo, hi in [(-12.5, 3000.25), (8000.0, 8000.5), (0.0, 1e-3), (1e6, 1e6 + 1)]:
        enc = raster.dem_encoding(lo, hi)
        assert f32(enc["offset"]) < f32(enc["offset"] + raster.encoding_gap(lo, hi) / 2) < f32(lo)


@pytest.mark.parametrize("value", [-12.5, 0.0, 1.0, 123.456, 2999.999, 3000.25])
def test_encoding_round_trip_within_scale(value: float) -> None:
    enc = raster.dem_encoding(-12.5, 3000.25)
    assert abs(raster.decode(*raster.encode(value, enc), enc) - value) <= enc["scale"] / 2 + 1e-9


def test_flat_band() -> None:
    enc = raster.dem_encoding(7.0, 7.0)
    assert enc["offset"] == pytest.approx(7.0 - 1e-3)
    assert raster.encode(7.0, enc) == (255, 255, 255)
    assert raster.decode(255, 255, 255, enc) == pytest.approx(7.0)


def test_maplibre_source_decodes_like_decode() -> None:
    enc = raster.dem_encoding(-12.5, 3000.25)
    src = raster.maplibre_source(enc)
    r, g, b = raster.encode(1234.5, enc)
    value = r * src["redFactor"] + g * src["greenFactor"] + b * src["blueFactor"] - src["baseShift"]
    assert value == pytest.approx(raster.decode(r, g, b, enc))
    assert src["encoding"] == "custom" and src["tileSize"] == 256


def test_parse_encode_output() -> None:
    out = '0...10...100...\n{"min": 1, "max": 2, "scale": 0.5, "offset": 0.5}\n'
    assert raster.parse_encode_output(out) == {"min": 1, "max": 2, "scale": 0.5, "offset": 0.5}


# --- Zooms ----------------------------------------------------------------------------------


def test_zoom_for_resolution() -> None:
    assert raster.zoom_for_resolution(raster.ZOOM0_RESOLUTION) == 0
    assert raster.zoom_for_resolution(raster.ZOOM0_RESOLUTION / 2**11) == 11
    assert raster.zoom_for_resolution(76.437) == 11
    assert raster.zoom_for_resolution(0.03) == 22


def test_min_zoom_fits_in_four_tiles() -> None:
    world = [-180.0, -85.0, 180.0, 85.0]
    assert raster.min_zoom_for(world, 10) == 1  # 2 x 2 tiles at zoom 1
    small = [106.8, -6.2, 106.9, -6.1]
    z = raster.min_zoom_for(small, 14)
    assert raster.extent_tiles(small, z) <= 4
    assert z == 14 or raster.extent_tiles(small, z + 1) > 4
    assert raster.min_zoom_for(small, 3) == 3


# --- Commands -----------------------------------------------------------------------------


def test_cog_args_per_mode(tmp_path: Any) -> None:
    common = {"source": "/vsis3/b/k", "driver": "GTiff", "config": {}, "out": tmp_path / "c.tif"}
    rgb = raster.cog_args(**common, mode="rgb", settings={}, nodata=False, zoom_level=None)
    assert "COMPRESS=JPEG" in rgb and "TILING_SCHEME=GoogleMapsCompatible" in rgb
    rgb_nodata = raster.cog_args(**common, mode="rgb", settings={}, nodata=True, zoom_level=None)
    assert "COMPRESS=DEFLATE" in rgb_nodata and "PREDICTOR=2" in rgb_nodata
    palette = raster.cog_args(**common, mode="palette", settings={}, nodata=False, zoom_level=19)
    assert "rgba" in palette and "WARP_RESAMPLING=nearest" in palette and "ZOOM_LEVEL=19" in palette
    data = raster.cog_args(
        **common, mode="data", settings={"band": 2}, nodata=True, zoom_level=None, float_data=True
    )
    assert data[data.index("-b") + 1] == "2" and "PREDICTOR=3" in data
    multi = raster.cog_args(
        **common,
        mode="multiband",
        settings={"bands": [4, 3, 2]},
        nodata=True,
        zoom_level=None,
        stretch=[(0, 100), (5, 5), (1, 2)],
    )
    assert "mask,4" in multi
    i = multi.index("-scale_2")
    assert multi[i + 1 : i + 5] == ["5.0", "6.0", "0", "255"]  # a flat band gets a range of 1


def test_categorical_cog_uses_nearest(tmp_path: Any) -> None:
    common = {"source": "/vsis3/b/k", "driver": "GTiff", "config": {}, "out": tmp_path / "c.tif"}
    plain = raster.cog_args(
        **common, mode="data", settings={"band": 1}, nodata=True, zoom_level=None
    )
    assert "WARP_RESAMPLING=bilinear" in plain and "OVERVIEW_RESAMPLING=AVERAGE" in plain
    codes = raster.cog_args(
        **common,
        mode="data",
        settings={"band": 1, "categorical": True},
        nodata=True,
        zoom_level=None,
    )
    assert "WARP_RESAMPLING=nearest" in codes and "OVERVIEW_RESAMPLING=NEAREST" in codes


def test_low_zooms() -> None:
    # The smoke test's grid, 0.1 degree or about 11 km, is 8 pixels or more from
    # zoom 7 (1,223 m a pixel).
    grid = [106.7, -6.3, 106.8, -6.2]
    z = raster.low_zoom_floor(grid)
    assert z == 7
    size = raster._mercator_x(106.8) - raster._mercator_x(106.7)
    assert size / (raster.ZOOM0_RESOLUTION / 2**z) >= raster.LOW_ZOOM_PIXELS
    assert size / (raster.ZOOM0_RESOLUTION / 2 ** (z - 1)) < raster.LOW_ZOOM_PIXELS
    assert raster.low_zoom_floor([-180.0, -85.0, 180.0, 85.0]) == 0
    # One tile, or the tiles across a boundary.
    assert raster.extent_tile_list(grid, 7) == [(101, 66)]
    assert len(raster.extent_tile_list([-1.0, -1.0, 1.0, 1.0], 3)) == 4
    ulx, uly, lrx, lry = raster.tile_bounds_3857(0, 0, 0)
    assert (ulx, uly) == pytest.approx((-20037508.34, 20037508.34))
    assert (lrx, lry) == pytest.approx((20037508.34, -20037508.34))
    args = raster.low_tile_args(
        Path("t.mbtiles"),
        Path("o.png"),
        z=1,
        x=1,
        y=0,
        tile_format="png",
        dem=True,
        resampling="nearest",
    )
    assert args[args.index("-b") + 1] == "1" and args.count("-b") == 3
    assert args[args.index("-projwin") + 1 : args.index("-projwin") + 5] == [
        "0.0",
        repr(20037508.342789244),
        repr(20037508.342789244),
        "0.0",
    ]


def test_mbtiles_add_tiles(tmp_path: Path) -> None:
    db = tmp_path / "t.mbtiles"
    conn = sqlite3.connect(db)
    conn.execute(
        "CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, "
        "tile_data BLOB, UNIQUE (zoom_level, tile_column, tile_row))"
    )
    conn.execute("CREATE TABLE metadata (name TEXT, value TEXT)")
    conn.execute("INSERT INTO metadata VALUES ('minzoom', '9')")
    conn.execute("INSERT INTO tiles VALUES (9, 1, 2, x'00')")
    conn.commit()
    conn.close()
    tile = tmp_path / "a.png"
    tile.write_bytes(b"png")
    raster.mbtiles_add_tiles(db, [(3, 6, 4, tile)])
    assert raster.mbtiles_lowest_zoom(db) == 3
    conn = sqlite3.connect(db)
    # XYZ row 4 at zoom 3 is TMS row 3.
    assert conn.execute(
        "SELECT tile_row, tile_data FROM tiles WHERE zoom_level = 3"
    ).fetchone() == (
        3,
        b"png",
    )
    assert conn.execute("SELECT value FROM metadata WHERE name = 'minzoom'").fetchone() == ("3",)
    conn.close()


def test_overview_args() -> None:
    args = raster.add_overviews_args(Path("t.mbtiles"), resampling="nearest", levels=3)
    assert args[-4:] == ["t.mbtiles", "2", "4", "8"] and "nearest" in args


# --- Styles -------------------------------------------------------------------------------


def test_raster_styles() -> None:
    styles = load_raster_styles()
    assert raster_style(styles, "imagery")["layers"][0]["type"] == "raster"
    assert raster_style(styles, "multiband")["layers"][0]["type"] == "raster"
    enc = raster.dem_encoding(100.0, 300.0)
    spec = raster_style(
        styles, "data", statistics={"min": 100.0, "max": 300.0}, offset=enc["offset"]
    )
    ramp = spec["layers"][0]["paint"]["color-relief-color"]
    assert ramp[:3] == ["interpolate", ["linear"], ["elevation"]]
    stops = ramp[3:]
    gap = 100.0 - enc["offset"]
    assert stops[:4] == [enc["offset"], "rgba(0,0,0,0)", enc["offset"] + gap / 2, "rgba(0,0,0,0)"]
    values = stops[0::2]
    assert values[2] == 100.0 and values[-1] == 300.0
    assert all(a < b for a, b in itertools.pairwise(values))
    elevation = raster_style(
        styles, "data", elevation=True, statistics={"min": 0.0, "max": 50.0}, offset=-1.0
    )
    assert [layer["type"] for layer in elevation["layers"]] == ["color-relief", "hillshade"]
    # A flat band still has ascending stops.
    flat = raster_style(styles, "data", statistics={"min": 5.0, "max": 5.0}, offset=4.0)
    values = flat["layers"][0]["paint"]["color-relief-color"][3::2]
    assert all(a < b for a, b in itertools.pairwise(values))


# --- Keys and cleanup -----------------------------------------------------------------------


def test_keys_and_cleanup_parse_both() -> None:
    layer, build = uuid.uuid4(), uuid.uuid4()
    for key in (raster_build.cog_key(layer, build), raster_build.tiles_key(layer, build)):
        assert cleanup.parse_build_key(key) == (layer, build)
    assert cleanup.parse_build_key(f"builds/{layer}/{build}.tif.aux.xml") is None
