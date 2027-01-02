"""vector_ingest helpers: names, the driver allow-list, layer plans and tool arguments."""

import io
import re
import uuid
import zipfile

import pytest
from zips import Member, make_zip

from karta_worker import untrusted_zip
from karta_worker.styles import FAMILIES, load_starting_styles
from karta_worker.tasks import vector_ingest as vi
from karta_worker.tasks.vector_ingest import ChosenSystem, IngestError, LayerPlan, SystemUnknown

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
        ("a" * 80, "a" * 50),
        ("x" * 49 + "-y", "x" * 49),
    ],
)
def test_clean_name(text: str, expected: str) -> None:
    assert vi.clean_name(text) == expected


def test_table_name_is_deterministic_and_valid() -> None:
    name = vi.table_name("Rivers of Java", JOB, 0)
    assert name == vi.table_name("Rivers of Java", JOB, 0)
    assert re.fullmatch(r"rivers_of_java_[0-9a-f]{12}", name)
    assert vi.table_name("Rivers of Java", JOB, 1) != name
    assert vi.table_name("Rivers of Java", JOB, 0, attempt=1) != name
    long = vi.table_name("é" * 100 + "z" * 100, JOB, 3)
    assert NAME.match(long)
    assert len(long) <= 63


def test_table_names_never_repeat() -> None:
    """The edit history tells a table's data by its name (D-181): 4 hex repeated soon."""
    jobs = [str(uuid.UUID(int=n)) for n in range(20_000)]
    names = {vi.table_name("rivers", job, 0) for job in jobs}
    assert len(names) == len(jobs)
    # Nor is one a name from before, with 4.
    assert not any(re.search(r"_[0-9a-f]{4}$", name) for name in names)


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
        ("Sites.CSV", "CSV"),
        ("a.kml", "KML"),
        ("a.KMZ", "KML"),
    ],
)
def test_input_driver_allow_list(filename: str, driver: str) -> None:
    assert vi.input_driver(filename) == driver


@pytest.mark.parametrize(
    "filename",
    ["a.vrt", "a.shp", "a.xlsx", "a.tsv", "a.gpkg.vrt", "a", "a.sqlite", "a.xml", "a.csvt"],
)
def test_input_driver_refuses_the_rest(filename: str) -> None:
    with pytest.raises(IngestError, match="cannot load"):
        vi.input_driver(filename)


def test_drivers_never_include_vrt() -> None:
    assert "VRT" not in vi.INPUT_DRIVERS.values()
    assert "LIBKML" not in vi.INPUT_DRIVERS.values()  # it can follow NetworkLinks (D-119)
    assert set(vi.INPUT_DRIVERS.values()) == {
        "GPKG",
        "GeoJSON",
        "FlatGeobuf",
        "ESRI Shapefile",
        "CSV",
        "KML",
    }


def test_unsupported_format_lists_csv_and_kml() -> None:
    for ext in (".csv", ".kml", ".kmz"):
        assert ext in vi.UNSUPPORTED_FORMAT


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
    def message(driver: str, *layers: dict, **kw: bool) -> str:
        with pytest.raises(SystemUnknown) as e:
            vi.plan_layers(info(driver, *layers), source="s", driver=driver, **kw)
        assert e.value.result == {"problem": "coordinate_system"}
        return str(e.value)

    one = message("FlatGeobuf", layer("x", crs=None))
    assert one == (
        "This file doesn't say which coordinate system it uses. Choose it, and the file is "
        "loaded again."
    )
    # A table without geometry is no layer. Of several layers, the one is named.
    assert message("GPKG", layer("x", crs=None), layer("notes", None)) == one
    named = one.replace("This file", 'Layer "roads"')
    assert message("GPKG", layer("x"), layer("roads", crs=None)) == named
    assert message("ESRI Shapefile", layer("roads", crs=None), several=True) == named


def test_plan_layers_a_chosen_system_goes_first() -> None:
    utm = ChosenSystem("EPSG:32748", geographic=False)
    for driver in ("GPKG", "ESRI Shapefile", "FlatGeobuf", "GeoJSON"):
        plans = vi.plan_layers(
            info(driver, layer("a"), layer("b", crs=None)), source="s", driver=driver, chosen=utm
        )
        assert [p.assign_srs for p in plans] == ["EPSG:32748", "EPSG:32748"]


METRES = [500000.0, 9200000.0, 510000.0, 9210000.0]
GEOGRAPHIC = {"wkt": "GEOGCRS[]", "projjson": {"type": "GeographicCRS"}}
PROJECTED = {"wkt": "PROJCRS[]", "projjson": {"type": "ProjectedCRS"}}


def at(extent: list[float], crs: dict | None) -> dict:
    found = layer("x", crs=crs)
    found["geometryFields"][0]["extent"] = extent
    return found


def test_plan_layers_coordinates_that_are_no_degrees() -> None:
    def plan_of(driver: str, one: dict, chosen: ChosenSystem | None = None) -> LayerPlan:
        (found,) = vi.plan_layers(info(driver, one), source="s", driver=driver, chosen=chosen)
        return found

    degrees = ChosenSystem("EPSG:4258", geographic=True)
    for driver, crs, chosen in (
        ("GeoJSON", GEOGRAPHIC, None),
        ("GeoJSON", None, None),
        ("GeoJSON", PROJECTED, degrees),
        ("CSV", None, degrees),
        ("GPKG", PROJECTED, degrees),
    ):
        with pytest.raises(SystemUnknown) as e:
            plan_of(driver, at(METRES, crs), chosen)
        assert str(e.value) == vi.NOT_DEGREES
    # The old "crs" member of a GeoJSON file names a system in metres: that goes on.
    assert plan_of("GeoJSON", at(METRES, PROJECTED)).assign_srs is None
    # Longitudes from 0 to 360, and cells that reach over the pole.
    assert plan_of("GeoJSON", at([-0.25, -90.25, 359.75, 90.25], GEOGRAPHIC)).assign_srs is None
    assert plan_of("CSV", at([0, -60, 359.5, 60], None), degrees).assign_srs == "EPSG:4258"


def test_without_undefined() -> None:
    def crs(name: str) -> dict:
        return {"wkt": "x", "projjson": {"name": name}}

    report = info(
        "GPKG",
        layer("a", crs=crs("Undefined geographic SRS")),
        layer("b", crs=crs("Undefined Cartesian SRS")),
        layer("c", crs=crs("WGS 84")),
        layer("d", None),
    )
    found = [
        bool(one["geometryFields"][0].get("coordinateSystem"))
        for one in vi.without_undefined(report)["layers"][:3]
    ]
    assert found == [False, False, True]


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
        "SPATIAL_INDEX=NONE",
        "DESCRIPTION=kartaCMS: test",
    ):
        assert option in args
    assert "-nlt PROMOTE_TO_MULTI" in joined
    assert "-progress" in args
    assert "-a_srs" not in args


def test_a_default_that_postgresql_refuses_is_left_out() -> None:
    def args(*fields: dict[str, object]) -> list[str]:
        table = {**layer("rivers", "LineString"), "fields": list(fields)}
        (found,) = vi.plan_layers(info("GPKG", table), source="s", driver="GPKG")
        return vi.ogr2ogr_args(
            found, config={}, conninfo="dbname=karta", schema="karta_data", comment="c"
        )

    number = {"name": "n", "type": "Integer", "defaultValue": "5"}
    flag = {"name": "open", "type": "Integer", "subType": "Boolean"}
    assert "-unsetDefault" not in args(number, flag)
    assert "-unsetDefault" in args(number, {**flag, "defaultValue": "1"})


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


@pytest.mark.parametrize("name", ["-overwrite", "--config", "-", "-1", '-a"b', "-c\\d\\"])
def test_a_layer_name_is_never_an_option(name: str) -> None:
    args = vi.ogr2ogr_args(
        plan(source_layer=name, name=name),
        config={},
        conninfo="dbname=karta",
        schema="karta_data",
        comment="c",
    )
    quoted = name.replace("\\", "\\\\").replace('"', '\\"')
    at = args.index("/vsis3/karta/dev/uploads/x.gpkg") + 1
    assert name not in args[at:]
    query = f'SELECT * FROM "{quoted}"'  # noqa: S608
    assert args[at : at + 5] == ["-dialect", "OGRSQL", "-sql", query, "-nln"]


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


class ZipStorage:
    def __init__(self, data: bytes) -> None:
        self.data = data
        self.read_bytes = 0

    def head(self, _key: str) -> dict:
        return {"size": len(self.data)}

    def get_range(self, _key: str, start: int, end: int) -> bytes:
        self.read_bytes += end - start
        return self.data[start:end]


def list_zip(data: bytes) -> list[tuple[str, int]]:
    return [(m.filename, m.file_size) for m in vi.list_zip(ZipStorage(data), "k")]  # type: ignore[arg-type]


def test_list_zip_reads_a_zip_through_ranges() -> None:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as z:
        z.mkdir("Straße")
        z.writestr("Straße/roads.shp", b"x" * 100)
        z.writestr("roads.dbf", b"y")
        expected = [(m.filename, m.file_size) for m in z.infolist()]
    assert list_zip(buffer.getvalue()) == expected

    with pytest.raises(IngestError, match="not a zip, or it is damaged"):
        list_zip(b"not a zip at all" * 10)


@pytest.mark.parametrize("zip64", [False, True])
def test_list_zip_names_members_as_gdal_does(zip64: bool) -> None:
    """The name becomes a path in the zip: nothing in it may be tidied up."""
    members = [
        Member("Straße.shp".encode(), b"abc", flags=0x800),
        Member(b"stra\x81e.shp", b"abcd"),  # no UTF-8 flag: CP437
        Member(b".hidden/../a.shp", b"", packing=12),
        Member(b"locked.shp", b"12345", flags=0x1),
    ]
    data = make_zip(*members, zip64=zip64, before=b"#!/bin/sh\n", comment=b"hello")
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        expected = [(m.filename, m.file_size) for m in z.infolist()]
    assert list_zip(data) == expected
    assert list_zip(data)[1] == ("straüe.shp", 4)


def test_list_zip_takes_a_zip_with_many_files() -> None:
    names = [f"tiles/{i}.png" for i in range(30_000)]
    assert [name for name, _ in list_zip(make_zip(*map(Member, names)))] == names


def test_list_zip_refuses_too_many_entries(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(untrusted_zip, "MAX_MEMBERS", 10)
    assert len(list_zip(make_zip(*[Member("a")] * 10))) == 10
    # The count that the zip gives itself is not believed.
    with pytest.raises(IngestError, match=r"more than .* files and folders"):
        list_zip(make_zip(*[Member("a")] * 11, count=1))


def test_list_zip_refuses_a_large_directory_unread(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(untrusted_zip, "MAX_DIRECTORY", 1024**2)
    storage = ZipStorage(make_zip(*[Member("a" * 60_000)] * 40))
    with pytest.raises(IngestError, match="list of files in the zip is too large"):
        vi.list_zip(storage, "k")  # type: ignore[arg-type]
    assert storage.read_bytes < 200_000


def test_starting_styles_load() -> None:
    styles = load_starting_styles()
    assert set(styles) == set(FAMILIES)
    for spec in styles.values():
        assert spec["layers"]


# --- CSV and KML (D-119) -------------------------------------------------------------------


def csv_layer(extent: list[float] | None = None, geom: bool = True) -> dict:
    field: dict = {"name": "", "type": "Point", "nullable": True, "coordinateSystem": None}
    if extent is not None:
        field["extent"] = extent
    return {"name": "sites", "featureCount": 3, "geometryFields": [field] if geom else []}


def test_csv_open_options_on_both_tools() -> None:
    expected = [
        "-oo",
        "X_POSSIBLE_NAMES=lon*,lng,long*,x,easting",
        "-oo",
        "Y_POSSIBLE_NAMES=lat*,y,northing",
        "-oo",
        "GEOM_POSSIBLE_NAMES=wkt,geom*,the_geom",
        "-oo",
        "KEEP_GEOM_COLUMNS=NO",
        "-oo",
        "AUTODETECT_TYPE=YES",
        "-oo",
        "EMPTY_STRING_AS_NULL=YES",
    ]
    info_args = vi.ogrinfo_args("/vsis3/b/k.csv", "CSV", {})
    assert info_args[info_args.index("-if") + 2 : info_args.index("-ro")] == expected
    load = vi.ogr2ogr_args(
        plan(driver="CSV", source="/vsis3/b/k.csv", source_layer="k", geometry_type="Point"),
        config={},
        conninfo="dbname=karta",
        schema="karta_data",
        comment="c",
    )
    # Input open options, before the output format.
    assert load[load.index("-if") + 2 : load.index("-f")] == expected
    assert "-dim" not in load
    assert "-oo" not in vi.ogrinfo_args("/vsis3/b/k.gpkg", "GPKG", {})


def test_kml_is_loaded_in_2d() -> None:
    args = vi.ogr2ogr_args(
        plan(driver="KML", source="/vsis3/b/k.kml", source_layer="Routes"),
        config={},
        conninfo="dbname=karta",
        schema="karta_data",
        comment="c",
    )
    assert args[args.index("-dim") + 1] == "XY"
    assert "-oo" not in args


@pytest.mark.parametrize(
    ("geometry_type", "flat"),
    [
        ("PointZ", "Point"),
        ("Point Z", "Point"),
        ("LineString25D", "LineString"),
        ("MultiPolygonZM", "MultiPolygon"),
        ("PolygonM", "Polygon"),
        ("MultiPolygon", "MultiPolygon"),
        ("Unknown (any)", "Unknown (any)"),
    ],
)
def test_flat_geometry_type(geometry_type: str, flat: str) -> None:
    assert vi.flat_geometry_type(geometry_type) == flat


def test_plan_layers_kml_folders_in_2d() -> None:
    plans = vi.plan_layers(
        info("KML", layer("Sites", "PointZ"), layer("Routes", "LineStringZ")),
        source="/vsizip//vsis3/b/k.kmz/doc.kml",
        driver="KML",
    )
    assert [(p.name, p.source_layer, p.geometry_type, p.assign_srs) for p in plans] == [
        ("Sites", "Sites", "Point", None),
        ("Routes", "Routes", "LineString", None),
    ]
    assert not vi.promote_to_multi(plans[0].geometry_type)


def test_plan_layers_csv_without_coordinates() -> None:
    with pytest.raises(IngestError) as e:
        vi.plan_layers(
            info("CSV", csv_layer(geom=False)), source="s", driver="CSV", filename="Sites.csv"
        )
    assert str(e.value) == (
        'No coordinate columns were found in "Sites.csv". Name them lat and lon (or '
        "latitude/longitude, x/y, easting/northing), or put WKT geometries in a column named wkt."
    )


def test_plan_layers_csv_defaults_to_wgs84() -> None:
    (p,) = vi.plan_layers(
        info("CSV", csv_layer([106.8, -6.2, 107.0, -6.0])), source="s", driver="CSV"
    )
    assert (p.assign_srs, p.source_layer, p.geometry_type) == ("EPSG:4326", "sites", "Point")
    # No extent (every row without coordinates): nothing to check here.
    (p,) = vi.plan_layers(info("CSV", csv_layer()), source="s", driver="CSV")
    assert p.assign_srs == "EPSG:4326"


def test_plan_layers_csv_projected_coordinates() -> None:
    projected = csv_layer([11887000.0, -690000.0, 11890000.0, -680000.0])
    with pytest.raises(SystemUnknown) as e:
        vi.plan_layers(info("CSV", projected), source="s", driver="CSV")
    assert str(e.value) == (
        "The coordinates can't be longitude and latitude. Choose the file's coordinate system, "
        "and it is loaded again."
    )
    chosen = ChosenSystem("EPSG:3857", geographic=False)
    (p,) = vi.plan_layers(info("CSV", projected), source="s", driver="CSV", chosen=chosen)
    assert p.assign_srs == "EPSG:3857"


@pytest.mark.parametrize(
    ("extent", "projected"),
    [
        ([-180, -90, 180, 90], False),
        ([106.8, -6.2, 106.9, -6.1], False),
        ([-181, 0, 0, 0], True),
        ([0, 0, 0, 91], True),
        ([500000, 9300000, 510000, 9310000], True),
        (None, False),
        ([1, 2], False),
    ],
)
def test_looks_projected(extent: list[float] | None, projected: bool) -> None:
    assert vi.looks_projected(extent) is projected


def test_kmz_document() -> None:
    assert vi.kmz_document(["files/icon.png", "doc.kml", "other.kml"]) == "doc.kml"
    assert vi.kmz_document(["DOC.KML", "x.kml"]) == "DOC.KML"
    assert vi.kmz_document(["places.kml", "files/inner.kml"]) == "places.kml"
    for names in (
        ["a.kml", "b.kml"],
        ["files/doc.kml"],
        ["../doc.kml"],
        ["__MACOSX/doc.kml"],
        ["._doc.kml"],
        [],
    ):
        with pytest.raises(IngestError, match=r"no KML document \(doc.kml\)"):
            vi.kmz_document(names)


def test_vsis3_object_of_a_kmz() -> None:
    assert vi._vsis3_object("/vsizip//vsis3/b/up/a.kmz/doc.kml") == "/vsis3/b/up/a.kmz"
    assert vi._vsis3_object("/vsizip//vsis3/b/up/a.KMZ/x.kml") == "/vsis3/b/up/a.KMZ"


def test_skipped_result_only_for_csv() -> None:
    assert vi.skipped_result([plan()]) == {}
    csv = plan(driver="CSV")
    csv.skipped = 2
    assert vi.skipped_result([csv]) == {"skipped_features": 2}
    assert vi.skipped_result([plan(driver="CSV")]) == {"skipped_features": 0}
    csv.read_as = "windows-1252"
    assert vi.skipped_result([csv]) == {"skipped_features": 2, "read_as": "windows-1252"}


@pytest.mark.parametrize(
    "stderr",
    [
        'ERROR 1: COPY statement failed.\nERROR:  invalid byte sequence for encoding "UTF8": 0xe9',
        "ERROR 1: Non UTF-8 content found when writing feature -1 of layer x_ab12: 0101 Caf\\xe9",
    ],
)
def test_not_utf8_is_recognised(stderr: str) -> None:
    assert vi._NOT_UTF8.search(stderr)
    assert not vi._NOT_UTF8.search("ERROR 1: Unable to write feature 1 from layer x.")


def test_csv_wkt_is_not_promoted_before_the_load() -> None:
    args = vi.ogr2ogr_args(
        plan(
            driver="CSV", source="/vsis3/b/k.csv", source_layer="k", geometry_type="Unknown (any)"
        ),
        config={},
        conninfo="dbname=karta",
        schema="karta_data",
        comment="c",
    )
    assert "PROMOTE_TO_MULTI" not in args
    # Other files with an unknown type are promoted as before.
    args = vi.ogr2ogr_args(
        plan(geometry_type="Unknown (any)"),
        config={},
        conninfo="dbname=karta",
        schema="karta_data",
        comment="c",
    )
    assert "PROMOTE_TO_MULTI" in args


@pytest.mark.parametrize(
    ("found", "target"),
    [
        (["POINT"], "Point"),
        (["POINT", "MULTIPOINT"], "MultiPoint"),
        (["LINESTRING"], "MultiLineString"),
        (["LINESTRING", "MULTILINESTRING"], "MultiLineString"),
        (["MULTIPOLYGON", "POLYGON"], "MultiPolygon"),
        (["POINT", "POLYGON"], None),
        (["GEOMETRYCOLLECTION"], None),
        ([], None),
    ],
)
def test_narrowed_type(found: list[str], target: str | None) -> None:
    assert vi.narrowed_type(found) == target


@pytest.mark.parametrize(
    ("geometry_type", "generic"),
    [("Unknown (any)", True), ("Geometry", True), ("Point", False), ("MultiLineString", False)],
)
def test_generic_geometry(geometry_type: str, generic: bool) -> None:
    assert vi.generic_geometry(geometry_type) is generic


def test_the_copy_of_an_upload_keeps_its_name_in_storage() -> None:
    assert vi.local_name("uploads/1f/Jakarta sites.csv") == "Jakarta sites.csv"
    assert vi.local_name("uploads/1f/-oo.csv") == "-oo.csv"
    for key in ("", "uploads/1f/..", "..", "uploads/" + "a" * 300 + ".csv"):
        assert vi.local_name(key) == "data.csv"


def test_gdal_message_never_names_the_workers_directory() -> None:
    stderr = "ERROR 4: /work/karta-ingest-x1/sites.csv: line too long"
    assert vi.gdal_message(stderr, "Sites.csv", "/work/karta-ingest-x1") == (
        "Sites.csv/sites.csv: line too long"
    )
