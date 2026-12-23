"""The export task's pure parts (D-097): SQL, ogr2ogr arguments, Shapefile parts, settings."""

from __future__ import annotations

import zipfile
from pathlib import Path

import pytest
from psycopg import sql

from karta_worker import layer_sql
from karta_worker.rules import RuleLayer, compile_rules
from karta_worker.tasks import cleanup
from karta_worker.tasks import export as ex

ATTRIBUTES = [
    {"name": "id", "type": "integer"},
    {"name": "small", "type": "smallint"},
    {"name": "big", "type": "bigint"},
    {"name": "real", "type": "real"},
    {"name": "width", "type": "double precision"},
    {"name": "price", "type": "numeric(10,2)"},
    {"name": "name", "type": "text"},
    {"name": "code", "type": "character varying(8)"},
    {"name": "letter", "type": "character(1)"},
    {"name": "ok", "type": "boolean"},
    {"name": "day", "type": "date"},
    {"name": "seen", "type": "timestamp with time zone"},
    {"name": "local", "type": "timestamp without time zone"},
    {"name": "ref", "type": "uuid"},
    {"name": "tags", "type": "jsonb"},
    {"name": "list", "type": "text[]"},
    {"name": "Odd Name", "type": "text"},
]


def _layer(**over: object) -> dict[str, object]:
    layer: dict[str, object] = {
        "slug": "roads",
        "title": "Roads",
        "description": "All roads.",
        "attribution": "© Someone",
        "source_schema": "public",
        "source_table": "roads",
        "geometry_column": "geom",
        "geometry_type": "LineString",
        "srid": 3857,
        "primary_key": "id",
        "feature_id_column": None,
        "attributes": ATTRIBUTES,
    }
    layer.update(over)
    return layer


# --- The SELECT ------------------------------------------------------------------------


def test_select_keeps_native_types_and_casts_the_rest_to_text() -> None:
    text = layer_sql.select_sql(_layer(), srid=25832, geometry_alias="geom").as_string()
    assert text == (
        'SELECT t."id", t."small", t."big", t."real", t."width", '
        't."price"::text AS "price", t."name", t."code", t."letter", t."ok", '
        't."day"::text AS "day", t."seen"::text AS "seen", t."local"::text AS "local", '
        't."ref"::text AS "ref", t."tags"::text AS "tags", t."list"::text AS "list", '
        't."Odd Name", ST_Force2D(ST_Transform(t."geom", 25832)) AS "geom" '
        'FROM "public"."roads" t'
    )


def test_select_with_rules_and_extra_id() -> None:
    layer = _layer(attributes=ATTRIBUTES[6:7])
    where = compile_rules(
        [{"attr": "name", "op": "eq", "value": "A"}],
        RuleLayer(layer["attributes"], "geom", 3857),  # type: ignore[arg-type]
    )
    assert where is not None
    text = layer_sql.select_sql(
        layer,
        extra_columns=["gid"],
        geometry_alias="geom",
        where=[where],
    ).as_string()
    assert text.startswith('SELECT t."gid", t."name", ST_Force2D(ST_Transform(t."geom", 4326))')
    assert text.endswith("""FROM "public"."roads" t WHERE ((t."name" = ('A')::text))""")


def test_select_needs_a_table() -> None:
    with pytest.raises(layer_sql.LayerSqlError):
        layer_sql.select_sql(_layer(geometry_column=None), geometry_alias="g")


def test_utc_pgoptions() -> None:
    env = layer_sql.utc_pgoptions({"PGOPTIONS": "-c statement_timeout=1h", "PGPASSWORD": "x"})
    assert env == {
        "PGOPTIONS": "-c statement_timeout=1h -c TimeZone=UTC -c DateStyle=ISO",
        "PGPASSWORD": "x",
    }


# --- Attributes and ids ----------------------------------------------------------------


def test_export_columns_all_and_subset() -> None:
    layer = _layer()
    attrs, extra = ex.export_columns(layer, None)
    assert [a["name"] for a in attrs] == [a["name"] for a in ATTRIBUTES]
    assert extra == []
    # The feature id is always kept, in registry order.
    attrs, extra = ex.export_columns(layer, ["name", "ok"])
    assert [a["name"] for a in attrs] == ["id", "name", "ok"]
    # The chosen feature id column wins over the primary key (D-089).
    attrs, _ = ex.export_columns(_layer(feature_id_column="ref"), ["name"])
    assert [a["name"] for a in attrs] == ["name", "ref"]
    # An unregistered id is read as it is.
    attrs, extra = ex.export_columns(_layer(primary_key="gid"), ["name"])
    assert ([a["name"] for a in attrs], extra) == (["name"], ["gid"])
    with pytest.raises(ex.ExportError, match="“secret” is no longer registered"):
        ex.export_columns(layer, ["name", "secret"])


def test_parse_crs() -> None:
    assert ex.parse_crs("EPSG:4326") == 4326
    assert ex.parse_crs(" EPSG:25832 ") == 25832
    for bad in ("4326", "epsg:4326", "EPSG:", "EPSG:43a", "EPSG:4326; drop"):
        with pytest.raises(ex.ExportError):
            ex.parse_crs(bad)


@pytest.mark.parametrize(
    ("declared", "ogr"),
    [
        ("Point", "POINT"),
        ("MultiPolygon", "MULTIPOLYGON"),
        ("LineStringZ", "LINESTRING"),
        ("PolygonM", "POLYGON"),
        ("PointZM", "POINT"),
        ("Geometry", None),
        ("GeometryCollection", None),
        (None, None),
    ],
)
def test_specific_type(declared: str | None, ogr: str | None) -> None:
    assert ex.specific_type(declared) == ogr


# --- ogr2ogr arguments ---------------------------------------------------------------


def _args(fmt: str, **over: object) -> list[str]:
    return ex.ogr2ogr_args(
        fmt,
        conninfo="host=db dbname=karta",
        statement="SELECT 1",
        out=Path("/tmp/x/out"),  # noqa: S108
        layer_name="roads",
        srid=25832,
        layer=_layer(**over),
    )


def _options(args: list[str], flag: str) -> list[str]:
    return [args[i + 1] for i, a in enumerate(args) if a == flag]


def test_common_arguments() -> None:
    args = _args("flatgeobuf")
    assert args[:7] == ["ogr2ogr", "-if", "PostgreSQL", "-f", "FlatGeobuf", "/tmp/x/out", "PG:host=db dbname=karta"]  # fmt: skip # noqa: E501, S108
    assert _options(args, "-sql") == ["SELECT 1"]
    assert _options(args, "-nln") == ["roads"]
    assert _options(args, "-a_srs") == ["EPSG:25832"]
    assert _options(args, "-nlt") == ["LINESTRING"]
    assert "-progress" in args
    assert not any("password" in a.lower() for a in args)


def test_gpkg_metadata() -> None:
    args = _args("gpkg")
    assert args[4] == "GPKG"
    assert _options(args, "-lco") == [
        "IDENTIFIER=Roads",
        "DESCRIPTION=All roads.\n\nAttribution: © Someone",
    ]
    assert _options(_args("gpkg", description=None, attribution=None), "-lco") == [
        "IDENTIFIER=Roads"
    ]
    only_attribution = _args("gpkg", description="", attribution="OSM")
    assert "DESCRIPTION=Attribution: OSM" in only_attribution
    assert _options(_args("gpkg", geometry_type="Geometry"), "-nlt") == []


def test_geojson_and_kml() -> None:
    args = _args("geojson")
    assert args[4] == "GeoJSON"
    assert _options(args, "-lco") == ["RFC7946=YES", "AUTODETECT_JSON_STRINGS=NO"]
    assert _options(args, "-nlt") == []
    kml = _args("kml")
    assert kml[4] == "KML"
    assert _options(kml, "-lco") == []


def test_csv_points_as_xy_else_wkt() -> None:
    assert _options(_args("csv", geometry_type="Point"), "-lco") == ["GEOMETRY=AS_XY"]
    assert _options(_args("csv", geometry_type="MultiPoint"), "-lco") == ["GEOMETRY=AS_WKT"]
    assert _options(_args("csv"), "-lco") == ["GEOMETRY=AS_WKT"]
    assert _args("csv")[4] == "CSV"


def test_shapefile_arguments() -> None:
    args = _args("shapefile")
    assert args[4] == "ESRI Shapefile"
    assert _options(args, "-lco") == ["ENCODING=UTF-8"]
    promoted = ex.ogr2ogr_args(
        "shapefile",
        conninfo="",
        statement="SELECT 1",
        out=Path("o"),
        layer_name="roads_lines",
        srid=4326,
        layer=_layer(geometry_type="Geometry"),
        nlt="PROMOTE_TO_MULTI",
    )
    assert _options(promoted, "-nlt") == ["PROMOTE_TO_MULTI"]
    assert _options(promoted, "-nln") == ["roads_lines"]


def test_a_long_statement_goes_in_a_file(tmp_path: Path) -> None:
    assert ex.sql_argument("SELECT 1\n", tmp_path) == "SELECT 1\n"
    assert list(tmp_path.iterdir()) == []
    long = "SELECT '" + "x" * ex.MAX_STATEMENT_ARGUMENT + "'"
    argument = ex.sql_argument(long, tmp_path)
    assert argument == f"@{tmp_path / 'statement.sql'}"
    assert (tmp_path / "statement.sql").read_text(encoding="utf-8") == long


def test_one_line_keeps_constants() -> None:
    for value in ("a\nb", "a\\\r\nb'c", ["a\nb", "c\"'\\d\n"], "a -- b", "plain"):
        literal = sql.Literal(value).as_string()
        line = ex.one_line(f"SELECT\n{literal}")
        assert "\n" not in line and "\r" not in line
    assert ex.one_line("SELECT 'a\nb' AS \"c d\"\nFROM t") == "SELECT E'a\\nb' AS \"c d\" FROM t"
    assert ex.one_line("SELECT 'it''s'") == "SELECT 'it''s'"
    with pytest.raises(ex.ExportError, match="line break"):
        ex.one_line('SELECT "a\nb"')


def test_formats_and_names() -> None:
    assert {k: f.extension for k, f in ex.FORMATS.items()} == {
        "gpkg": "gpkg",
        "geojson": "geojson",
        "csv": "csv",
        "shapefile": "zip",
        "flatgeobuf": "fgb",
        "kml": "kml",
    }


# --- Shapefile parts and zipping -----------------------------------------------------


def test_family_sql() -> None:
    text = ex.family_sql(sql.SQL('t."geom"')).as_string()
    assert text.startswith("CASE WHEN t.\"geom\" IS NULL THEN NULL WHEN GeometryType(t.\"geom\") IN ('POINT', 'MULTIPOINT'")  # fmt: skip # noqa: E501
    assert "THEN 'lines'" in text and "THEN 'polygons'" in text
    assert text.endswith("ELSE 'other' END")


def test_zip_folder(tmp_path: Path) -> None:
    folder = tmp_path / "shp"
    folder.mkdir()
    for name in ("roads_lines.shp", "roads_lines.dbf", "roads_points.shp"):
        (folder / name).write_bytes(b"0" * 5000)
    out = tmp_path / "roads.zip"
    ex.zip_folder(folder, out)
    with zipfile.ZipFile(out) as z:
        assert sorted(z.namelist()) == ["roads_lines.dbf", "roads_lines.shp", "roads_points.shp"]
        assert all(i.compress_type == zipfile.ZIP_DEFLATED for i in z.infolist())
    assert out.stat().st_size < 3 * 5000


def test_shapefile_size_limit(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    (tmp_path / "a.shp").write_bytes(b"0" * 11)
    (tmp_path / "a.prj").write_bytes(b"0" * 100)
    monkeypatch.setattr(ex, "SHAPEFILE_PART_LIMIT", 10)
    with pytest.raises(ex.ExportError, match="2 GB"):
        ex.check_shapefile_sizes(tmp_path)
    monkeypatch.setattr(ex, "SHAPEFILE_PART_LIMIT", 11)
    ex.check_shapefile_sizes(tmp_path)


# --- Settings ------------------------------------------------------------------------


def test_settings() -> None:
    assert ex.ExportSettings.from_env({}) == ex.ExportSettings(3600, 2, 1_000_000, 2 * 1024**3)
    custom = ex.ExportSettings.from_env(
        {
            "KARTA_EXPORT_TIMEOUT_SECONDS": "120",
            "KARTA_EXPORT_CONCURRENCY": "4",
            "KARTA_EXPORT_MAX_FEATURES": "10",
            "KARTA_EXPORT_MAX_BYTES": "2048",
        }
    )
    assert custom == ex.ExportSettings(120, 4, 10, 2048)
    with pytest.raises(ValueError, match="KARTA_EXPORT_TIMEOUT_SECONDS"):
        ex.ExportSettings.from_env({"KARTA_EXPORT_TIMEOUT_SECONDS": "30"})
    with pytest.raises(ValueError, match="KARTA_EXPORT_CONCURRENCY"):
        ex.ExportSettings.from_env({"KARTA_EXPORT_CONCURRENCY": "0"})
    with pytest.raises(ValueError, match="whole number"):
        ex.ExportSettings.from_env({"KARTA_EXPORT_MAX_BYTES": "2GB"})


def test_size_in_words() -> None:
    assert ex._size(512) == "512 bytes"
    assert ex._size(3 * 1024**2) == "3.0 MB"
    assert ex._size(5 * 1024**4) == "5120.0 GB"


# --- Cleanup's export keys ------------------------------------------------------------


def test_parse_export_key() -> None:
    export_id = "0b9d6c1e-5a8f-4a39-9b55-5f1d2b8c7e10"
    assert str(cleanup.parse_export_key(f"exports/{export_id}/roads-20261221.gpkg")) == export_id
    assert cleanup.parse_export_key(f"exports/{export_id}/a/b.gpkg") is None
    assert cleanup.parse_export_key("exports/not-a-uuid/x.gpkg") is None
    assert cleanup.parse_export_key(f"builds/{export_id}/x.gpkg") is None


def test_flatgeobuf_without_index_for_rows_without_geometry() -> None:
    assert _options(_args("flatgeobuf"), "-lco") == []
    no_index = ex.ogr2ogr_args(
        "flatgeobuf",
        conninfo="",
        statement="SELECT 1",
        out=Path("o.fgb"),
        layer_name="roads",
        srid=4326,
        layer=_layer(),
        spatial_index=False,
    )
    assert _options(no_index, "-lco") == ["SPATIAL_INDEX=NO"]
    # Only FlatGeobuf has the option.
    assert "SPATIAL_INDEX=NO" not in ex.ogr2ogr_args(
        "gpkg",
        conninfo="",
        statement="SELECT 1",
        out=Path("o.gpkg"),
        layer_name="roads",
        srid=4326,
        layer=_layer(),
        spatial_index=False,
    )
