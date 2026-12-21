"""vector_ingest helpers: names, the driver allow-list, layer plans and tool arguments."""

import io
import re
import uuid
import zipfile
from datetime import timedelta

import pytest

from karta_worker.styles import FAMILIES, load_starting_styles
from karta_worker.tasks import vector_ingest as vi
from karta_worker.tasks.vector_ingest import IngestError, LayerPlan

JOB = str(uuid.UUID(int=42))
NAME = re.compile(r"^[a-z][a-z0-9_]{0,62}$")


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("Rivers", "rivers"),
        ("Parks Area", "parks_area"),
        ("Café Batavia (2024)", "cafe_batavia_2024"),
        ("2024 roads", "layer_2024_roads"),
        ("___", "layer"),
        ("", "layer"),
        ("道路", "layer"),
        ("a" * 80, "a" * 58),
        ("x" * 57 + "-y", "x" * 57),
    ],
)
def test_clean_name(text: str, expected: str) -> None:
    assert vi.clean_name(text) == expected


def test_table_name_is_deterministic_and_valid() -> None:
    name = vi.table_name("Rivers of Java", JOB, 0)
    assert name == vi.table_name("Rivers of Java", JOB, 0)
    assert re.fullmatch(r"rivers_of_java_[0-9a-f]{4}", name)
    assert vi.table_name("Rivers of Java", JOB, 1) != name
    assert vi.table_name("Rivers of Java", JOB, 0, attempt=1) != name
    long = vi.table_name("é" * 100 + "z" * 100, JOB, 3)
    assert NAME.match(long)
    assert len(long) <= 63


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("country_borders", "Country borders"),
        ("parks-area__2024", "Parks area 2024"),
        ("Parks Area", "Parks Area"),
        ("  ", "Layer"),
    ],
)
def test_readable_title(text: str, expected: str) -> None:
    assert vi.readable_title(text) == expected


@pytest.mark.parametrize(
    ("filename", "driver"),
    [
        ("a.gpkg", "GPKG"),
        ("A.GeoJSON", "GeoJSON"),
        ("a.json", "GeoJSON"),
        ("a.fgb", "FlatGeobuf"),
        ("roads.zip", "ESRI Shapefile"),
    ],
)
def test_input_driver_allow_list(filename: str, driver: str) -> None:
    assert vi.input_driver(filename) == driver


@pytest.mark.parametrize(
    "filename", ["a.vrt", "a.shp", "a.csv", "a.kml", "a.gpkg.vrt", "a", "a.sqlite", "a.xml"]
)
def test_input_driver_refuses_the_rest(filename: str) -> None:
    with pytest.raises(IngestError, match="cannot load"):
        vi.input_driver(filename)


def test_drivers_never_include_vrt() -> None:
    assert "VRT" not in vi.INPUT_DRIVERS.values()
    assert set(vi.INPUT_DRIVERS.values()) == {"GPKG", "GeoJSON", "FlatGeobuf", "ESRI Shapefile"}


def test_zip_shapefiles() -> None:
    names = [
        "roads.shp",
        "roads.shx",
        "roads.dbf",
        "roads.prj",
        "sub/Rivers.SHP",
        "sub/Rivers.shx",
        "sub/Rivers.DBF",
        "lonely.shp",  # no .shx/.dbf
        "__MACOSX/._roads.shp",
        "../evil.shp",
        "../evil.shx",
        "../evil.dbf",
        "/abs.shp",
        "a\\b.shp",
        "dir/",
    ]
    assert vi.zip_shapefiles(names) == ["roads.shp", "sub/Rivers.SHP"]


def info(driver: str, *layers: dict) -> dict:
    return {"driverShortName": driver, "layers": list(layers)}


CRS = {"wkt": 'GEOGCRS["WGS 84"]', "projjson": {"id": {"authority": "EPSG", "code": 4326}}}


def layer(name: str, geom_type: str | None = "Point", crs: dict | None = CRS) -> dict:
    fields = [] if geom_type is None else [{"name": "geom", "type": geom_type}]
    if fields and crs is not None:
        fields[0]["coordinateSystem"] = crs
    return {"name": name, "featureCount": 3, "geometryFields": fields}


def test_plan_layers_skips_tables_without_geometry() -> None:
    plans = vi.plan_layers(
        info("GPKG", layer("rivers", "LineString"), layer("notes", None)),
        source="/vsis3/b/k",
        driver="GPKG",
    )
    assert [(p.name, p.geometry_type, p.source_layer) for p in plans] == [
        ("rivers", "LineString", "rivers")
    ]


def test_plan_layers_checks_the_real_driver() -> None:
    with pytest.raises(IngestError, match="not a GeoPackage"):
        vi.plan_layers(info("SQLite", layer("x")), source="/vsis3/b/k", driver="GPKG")


def test_plan_layers_needs_a_crs() -> None:
    with pytest.raises(IngestError, match="no coordinate reference system"):
        vi.plan_layers(info("FlatGeobuf", layer("x", crs=None)), source="s", driver="FlatGeobuf")
    with pytest.raises(IngestError, match=r"\.prj"):
        vi.plan_layers(
            info("ESRI Shapefile", layer("roads", crs=None)), source="s", driver="ESRI Shapefile"
        )


def test_plan_layers_geojson_defaults_to_wgs84() -> None:
    (plan,) = vi.plan_layers(info("GeoJSON", layer("x", crs=None)), source="s", driver="GeoJSON")
    assert plan.assign_srs == "EPSG:4326"
    (plan,) = vi.plan_layers(info("GeoJSON", layer("x")), source="s", driver="GeoJSON")
    assert plan.assign_srs is None


def test_name_layers_uses_the_file_name_for_one_layer() -> None:
    plans = vi.plan_layers(info("GeoJSON", layer("points")), source="s", driver="GeoJSON")
    vi.name_layers(plans, "Jakarta_landmarks-2024.geojson")
    assert (plans[0].base, plans[0].title) == ("jakarta_landmarks_2024", "Jakarta landmarks 2024")


def test_name_layers_uses_layer_names_for_several() -> None:
    plans = vi.plan_layers(
        info("GPKG", layer("rivers", "LineString"), layer("Parks Area", "Polygon")),
        source="s",
        driver="GPKG",
    )
    vi.name_layers(plans, "data.gpkg")
    assert [(p.base, p.title) for p in plans] == [
        ("rivers", "Rivers"),
        ("parks_area", "Parks Area"),
    ]


def plan(**kw: object) -> LayerPlan:
    base = {
        "source": "/vsis3/karta/dev/uploads/x.gpkg",
        "source_layer": "rivers",
        "driver": "GPKG",
        "name": "rivers",
        "geometry_type": "LineString",
        "feature_count": 2,
        "table": "rivers_ab12",
    }
    base.update(kw)
    return LayerPlan(**base)  # type: ignore[arg-type]


def test_ogr2ogr_args() -> None:
    args = vi.ogr2ogr_args(
        plan(),
        config={"AWS_S3_ENDPOINT": "rustfs:9000", "AWS_SECRET_ACCESS_KEY": "s"},
        conninfo="host=postgres dbname=karta user=karta_worker",
        schema="karta_data",
        comment="kartaCMS: test",
    )
    joined = " ".join(args)
    assert args[0] == "ogr2ogr"
    assert "AWS_SECRET_ACCESS_KEY" not in args and "s" not in args
    assert args[args.index("-if") + 1] == "GPKG"
    assert args[args.index("-f") + 1] == "PostgreSQL"
    pg = next(a for a in args if a.startswith("PG:"))
    assert pg == (
        "PG:host=postgres dbname=karta user=karta_worker "
        "schemas=karta_data active_schema=karta_data"
    )
    assert args[args.index(pg) + 1 : args.index(pg) + 3] == [
        "/vsis3/karta/dev/uploads/x.gpkg",
        "rivers",
    ]
    assert args[args.index("-nln") + 1] == "rivers_ab12"
    for option in (
        "SCHEMA=karta_data",
        "FID=karta_fid",
        "FID64=YES",
        "GEOMETRY_NAME=geom",
        "SPATIAL_INDEX=GIST",
        "DESCRIPTION=kartaCMS: test",
    ):
        assert option in args
    assert "-nlt PROMOTE_TO_MULTI" in joined
    assert "-progress" in args
    assert "-a_srs" not in args


def test_ogr2ogr_args_points_and_shapefiles() -> None:
    args = vi.ogr2ogr_args(
        plan(
            driver="ESRI Shapefile",
            source="/vsizip//vsis3/b/k.zip/roads.shp",
            source_layer=None,
            geometry_type="Point",
            assign_srs="EPSG:4326",
        ),
        config={},
        conninfo="dbname=karta",
        schema="karta_data",
        comment="c",
    )
    assert "PROMOTE_TO_MULTI" not in args
    assert args[args.index("-if") + 1] == "ESRI Shapefile"
    assert args[args.index("/vsizip//vsis3/b/k.zip/roads.shp") + 1] == "-nln"
    assert args[args.index("-a_srs") + 1] == "EPSG:4326"


def test_ogrinfo_args() -> None:
    args = vi.ogrinfo_args("/vsis3/b/k.fgb", "FlatGeobuf", {"X": "1"})
    assert args == [
        "ogrinfo",
        "--config",
        "X",
        "1",
        "-if",
        "FlatGeobuf",
        "-ro",
        "-json",
        "-so",
        "-nomd",
        "/vsis3/b/k.fgb",
    ]


def test_vsis3_object() -> None:
    assert vi._vsis3_object("/vsis3/b/k.gpkg") == "/vsis3/b/k.gpkg"
    assert vi._vsis3_object("/vsizip//vsis3/b/up/a.ZIP/sub/r.shp") == "/vsis3/b/up/a.ZIP"


def test_gdal_message_hides_storage_paths() -> None:
    stderr = (
        "Warning 1: x\nERROR 4: `/vsis3/karta/dev/uploads/u/file.gpkg' not recognized "
        "as being in a supported file format.\n"
    )
    message = vi.gdal_message(stderr, "file.gpkg")
    assert message == "file.gpkg not recognized as being in a supported file format."
    assert "vsis3" not in message


def test_ingest_timeout_seconds() -> None:
    assert vi.ingest_timeout_seconds({}) == 7200
    assert vi.ingest_timeout_seconds({"KARTA_INGEST_TIMEOUT_SECONDS": "600"}) == 600
    with pytest.raises(ValueError):
        vi.ingest_timeout_seconds({"KARTA_INGEST_TIMEOUT_SECONDS": "10"})
    with pytest.raises(ValueError):
        vi.ingest_timeout_seconds({"KARTA_INGEST_TIMEOUT_SECONDS": "2h"})
    assert timedelta(seconds=vi.ingest_timeout_seconds({})) == timedelta(hours=2)


def test_list_zip_reads_a_zip_through_ranges() -> None:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as z:
        z.writestr("roads.shp", b"x" * 100)
        z.writestr("roads.dbf", b"y")
    data = buffer.getvalue()

    class FakeStorage:
        def head(self, key: str) -> dict:
            return {"size": len(data)}

        def get_range(self, key: str, start: int, end: int) -> bytes:
            return data[start:end]

    names = [m.filename for m in vi.list_zip(FakeStorage(), "k")]  # type: ignore[arg-type]
    assert names == ["roads.shp", "roads.dbf"]

    data = b"not a zip at all" * 10
    with pytest.raises(IngestError, match="not a valid zip"):
        vi.list_zip(FakeStorage(), "k")  # type: ignore[arg-type]


def test_starting_styles_load() -> None:
    styles = load_starting_styles()
    assert set(styles) == set(FAMILIES)
    for spec in styles.values():
        assert spec["layers"]
