"""export against PostgreSQL, ogr2ogr and the object store (D-097 to D-100).

Runs only when KARTA_TEST_INGEST=true and KARTA_TEST_STORAGE=true, with GDAL on
PATH, which in practice means inside the worker container (see AGENTS.md for
the command). KARTA_TEST_ADMIN_DATABASE_URL is a superuser: the test uses it to
create its own schema and tables (granting them to ``karta_worker`` as a
database owner would), its layer, job and export rows, and to remove them. The
task runs as the worker's role, without the queue. Each file is downloaded and
opened with ``ogrinfo -json`` to check the count, the system and a value.
"""

from __future__ import annotations

import csv
import io
import json
import math
import os
import secrets
import shutil
import subprocess
import uuid
import zipfile
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import psycopg
import pytest
from attempts import overtaken
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.rows import dict_row

from karta_job_types import ExportJob
from karta_worker.db import Database
from karta_worker.storage import Storage
from karta_worker.tasks import export as ex
from karta_worker.tasks.export import ExportDeps, ExportError, ExportSettings

pytestmark = [
    pytest.mark.skipif(
        os.environ.get("KARTA_TEST_INGEST", "").lower() != "true"
        or os.environ.get("KARTA_TEST_STORAGE", "").lower() != "true",
        reason="set KARTA_TEST_INGEST=true and KARTA_TEST_STORAGE=true to run the export tests",
    ),
    pytest.mark.skipif(
        shutil.which("ogr2ogr") is None, reason="ogr2ogr not on PATH (run inside the worker image)"
    ),
]

ATTRIBUTES = [
    {"name": "id", "type": "integer"},
    {"name": "name", "type": "text"},
    {"name": "price", "type": "numeric(10,2)"},
    {"name": "opened", "type": "timestamp with time zone"},
    {"name": "tags", "type": "jsonb"},
    {"name": "odd col", "type": "text"},
]
MIXED_ATTRIBUTES = [{"name": "id", "type": "integer"}, {"name": "kind", "type": "text"}]
BBOX_10_20 = {
    "op": "intersects",
    "geometry": {
        "type": "Polygon",
        "coordinates": [[[9, 19], [12, 19], [12, 22], [9, 22], [9, 19]]],
    },
}


class Env:
    def __init__(self, tmp: Path) -> None:
        self.tmp = tmp
        self.storage = Storage.from_env()
        self.db = Database.from_env()
        admin = conninfo_to_dict(os.environ["KARTA_TEST_ADMIN_DATABASE_URL"])
        admin["dbname"] = conninfo_to_dict(self.db.settings.url).get("dbname", "karta")
        self.admin = psycopg.connect(make_conninfo(**admin), autocommit=True, row_factory=dict_row)
        self.schema = f"karta_test_export_{secrets.token_hex(4)}"
        self.table = 'places "test"'
        self.layers: list[str] = []
        self.jobs: list[str] = []
        self.exports: list[str] = []
        self.keys: list[str] = []
        schema = sql.Identifier(self.schema)
        self.q(sql.SQL("CREATE SCHEMA {}").format(schema))
        places = sql.Identifier(self.schema, self.table)
        self.q(
            sql.SQL(
                "CREATE TABLE {} (id integer PRIMARY KEY, name text, price numeric(10,2), "
                'opened timestamptz, tags jsonb, "odd col" text, secret text, '
                "geom geometry(Point, 3857))"
            ).format(places)
        )
        self.q(
            sql.SQL(
                "INSERT INTO {} VALUES "
                "(7, 'Seven', 12.5, '2024-05-01 12:00:00+02', '{{\"a\": 1}}', 'x y', 's', "
                "ST_Transform(ST_SetSRID(ST_MakePoint(10, 20), 4326), 3857)), "
                "(8, 'Eight', NULL, NULL, NULL, NULL, 's', "
                "ST_Transform(ST_SetSRID(ST_MakePoint(11, 21), 4326), 3857)), "
                "(9, 'No geometry', NULL, NULL, NULL, NULL, 's', NULL), "
                "(10, 'Ten', 3.25, NULL, NULL, 'z', 's', "
                "ST_Transform(ST_SetSRID(ST_MakePoint(30, 40), 4326), 3857))"
            ).format(places)
        )
        mixed = sql.Identifier(self.schema, "mixed")
        self.q(
            sql.SQL(
                "CREATE TABLE {} (id integer PRIMARY KEY, kind text, geom geometry(Geometry, 4326))"
            ).format(mixed)
        )
        self.q(
            sql.SQL(
                "INSERT INTO {} VALUES "
                "(1, 'point', ST_GeomFromText('POINT(1 1)', 4326)), "
                "(2, 'line', ST_GeomFromText('LINESTRING(0 0, 1 1)', 4326)), "
                "(3, 'polygon', ST_GeomFromText('POLYGON((0 0, 1 0, 1 1, 0 0))', 4326)), "
                "(4, 'multipolygon', ST_GeomFromText("
                "'MULTIPOLYGON(((2 2, 3 2, 3 3, 2 2)), ((4 4, 5 4, 5 5, 4 4)))', 4326)), "
                "(5, 'nothing', NULL)"
            ).format(mixed)
        )
        self.q(sql.SQL("GRANT USAGE ON SCHEMA {} TO karta_worker").format(schema))
        self.q(sql.SQL("GRANT SELECT ON ALL TABLES IN SCHEMA {} TO karta_worker").format(schema))

    def q(self, query: Any, *params: Any) -> list[dict[str, Any]]:
        cur = self.admin.execute(query, params or None)
        return cur.fetchall() if cur.description else []

    def layer(self, *, mixed: bool = False, **over: Any) -> dict[str, Any]:
        layer_id = str(uuid.uuid4())
        row = {
            "id": layer_id,
            "slug": f"test-export-{layer_id[:8]}",
            "kind": "vector",
            "source_type": "postgis_table",
            "source_schema": self.schema,
            "source_table": "mixed" if mixed else self.table,
            "geometry_column": "geom",
            "geometry_type": "Geometry" if mixed else "Point",
            "srid": 4326 if mixed else 3857,
            "primary_key": "id",
            "attributes": json.dumps(MIXED_ATTRIBUTES if mixed else ATTRIBUTES),
            "title": "Test places",
            "description": "Places for the export test.",
            "attribution": "© Test",
            **over,
        }
        columns = sql.SQL(", ").join(sql.Identifier(k) for k in row)
        values = sql.SQL(", ").join(
            sql.SQL("%s::jsonb") if k == "attributes" else sql.SQL("%s") for k in row
        )
        self.q(
            sql.SQL("INSERT INTO karta.layers ({}) VALUES ({})").format(columns, values),
            *row.values(),
        )
        self.layers.append(layer_id)
        return row

    def export(
        self,
        layer: dict[str, Any],
        fmt: str,
        *,
        crs: str = "EPSG:4326",
        attributes: list[str] | None = None,
        rules: list[dict[str, Any]] | None = None,
    ) -> tuple[ExportJob, str]:
        export_id, job_id = str(uuid.uuid4()), str(uuid.uuid4())
        filename = f"{layer['slug']}-20261221.{ex.FORMATS[fmt].extension}"
        key = f"exports/{export_id}/{filename}"
        payload = {"job_id": job_id, "export_id": export_id, "rules": rules or []}
        self.q(
            "INSERT INTO karta.jobs (id, type, status, payload, layer_id) "
            "VALUES (%s, 'export', 'queued', %s::jsonb, %s)",
            job_id,
            json.dumps(payload),
            layer["id"],
        )
        self.jobs.append(job_id)
        self.q(
            "INSERT INTO karta.exports (id, layer_id, job_id, format, crs, attributes, "
            "layer_revision, storage_key, filename, expires_at) VALUES "
            "(%s, %s, %s, %s, %s, %s, 1, %s, %s, now() + interval '1 day')",
            export_id,
            layer["id"],
            job_id,
            fmt,
            crs,
            attributes,
            key,
            filename,
        )
        self.exports.append(export_id)
        self.keys.append(key)
        return ExportJob.model_validate(payload), key

    def run(self, payload: ExportJob, **settings: Any) -> dict[str, Any]:
        deps = ExportDeps(db=self.db, storage=self.storage, settings=ExportSettings(**settings))
        return ex.run(payload, deps=deps)

    def job(self, payload: ExportJob) -> dict[str, Any]:
        return self.q("SELECT * FROM karta.jobs WHERE id = %s", str(payload.job_id))[0]

    def row(self, payload: ExportJob) -> dict[str, Any]:
        return self.q("SELECT * FROM karta.exports WHERE id = %s", str(payload.export_id))[0]

    def download(self, key: str) -> Path:
        path = self.tmp / key.rsplit("/", 1)[1]
        path.write_bytes(self.storage.get(key))
        return path

    def close(self) -> None:
        if self.exports:
            self.q("DELETE FROM karta.exports WHERE id = ANY(%s::uuid[])", self.exports)
        if self.jobs:
            self.q("DELETE FROM karta.jobs WHERE id = ANY(%s::uuid[])", self.jobs)
        if self.layers:
            self.q("DELETE FROM karta.layers WHERE id = ANY(%s::uuid[])", self.layers)
        for key in self.keys:
            self.storage.delete(key)
        self.q(sql.SQL("DROP SCHEMA IF EXISTS {} CASCADE").format(sql.Identifier(self.schema)))
        self.admin.close()


@pytest.fixture
def env(tmp_path: Path) -> Iterator[Env]:
    e = Env(tmp_path)
    try:
        yield e
    finally:
        e.close()


def ogrinfo(path: str) -> dict[str, Any]:
    out = subprocess.run(  # noqa: S603
        ["ogrinfo", "-json", "-features", path],  # noqa: S607
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    return json.loads(out)


def epsg(layer: dict[str, Any]) -> int:
    projjson = layer["geometryFields"][0]["coordinateSystem"]["projjson"]
    return int(projjson["id"]["code"])


def by_id(layer: dict[str, Any], id_field: str = "id") -> dict[int, dict[str, Any]]:
    return {int(f["properties"][id_field]): f for f in layer["features"]}


# --- Every format --------------------------------------------------------------------


@pytest.mark.parametrize(
    ("fmt", "crs"),
    [
        ("gpkg", "EPSG:32632"),
        ("geojson", "EPSG:4326"),
        ("flatgeobuf", "EPSG:3857"),
        ("kml", "EPSG:4326"),
        ("shapefile", "EPSG:4326"),
    ],
)
def test_export_each_format(env: Env, fmt: str, crs: str) -> None:
    layer = env.layer()
    payload, key = env.export(layer, fmt, crs=crs)
    result = env.run(payload)
    assert result["feature_count"] == 4
    job, row = env.job(payload), env.row(payload)
    assert job["status"] == "succeeded", job["error"]
    assert job["progress"] == 1
    assert row["feature_count"] == 4
    assert row["size_bytes"] == result["size_bytes"] == len(env.storage.get(key))
    assert env.storage.head(key)["size"] == row["size_bytes"]

    path = env.download(key)
    source = f"/vsizip/{path}" if fmt == "shapefile" else str(path)
    if fmt == "shapefile":
        with zipfile.ZipFile(path) as z:
            names = sorted(z.namelist())
        slug = layer["slug"]
        assert {f"{slug}.shp", f"{slug}.dbf", f"{slug}.shx", f"{slug}.prj"} <= set(names)
    info = ogrinfo(source)
    [out] = info["layers"]
    # The KML writer turns hyphens in names into underscores.
    assert out["name"] == (layer["slug"].replace("-", "_") if fmt == "kml" else layer["slug"])
    if fmt == "kml":
        # GDAL's KML reader skips a placemark without geometry; the file has all four.
        assert path.read_bytes().count(b"<Placemark") == 4
    else:
        assert out["featureCount"] == 4
    code = int(crs.split(":")[1])
    if fmt != "kml":  # KML has no CRS record; it is WGS84 by definition
        assert epsg(out) == code
    features = by_id(out) if fmt != "kml" else {}
    if fmt == "kml":
        names = sorted(f["properties"]["Name"] or "" for f in out["features"])
        assert "Seven" in names
        seven = next(f for f in out["features"] if f["properties"]["Name"] == "Seven")
    else:
        seven = features[7]
        assert seven["properties"]["name"] == "Seven"
        assert features[9]["geometry"] is None
    x, y = seven["geometry"]["coordinates"][:2]
    if code == 4326:
        assert (round(x, 6), round(y, 6)) == (10, 20)
    elif code == 3857:
        assert round(x) == 1113195
    else:  # UTM 32N (central meridian 9°E)
        assert (round(x), round(y)) == (604609, 2211794)
    if fmt in ("gpkg", "geojson", "flatgeobuf"):
        props = seven["properties"]
        assert props["odd col"] == "x y"
        assert props["price"] == "12.50"
        # Text in UTC; GDAL's GeoJSON reader shows a date-like string as a date.
        assert props["opened"].replace("/", "-") == "2024-05-01 10:00:00+00"
        assert props["tags"] == '{"a": 1}'
        assert "secret" not in props
    if fmt == "gpkg":
        # The layer's title and description, with its attribution (D-097).
        meta = subprocess.run(  # noqa: S603
            ["ogrinfo", "-sql", "SELECT identifier, description FROM gpkg_contents", str(path)],  # noqa: S607
            check=True,
            capture_output=True,
            text=True,
        ).stdout
        assert "Test places" in meta
        assert "Attribution: © Test" in meta


def test_export_csv(env: Env) -> None:
    layer = env.layer()
    payload, key = env.export(layer, "csv", crs="EPSG:3857", attributes=["name"])
    env.run(payload)
    rows = list(csv.DictReader(io.StringIO(env.storage.get(key).decode("utf-8"))))
    assert len(rows) == 4
    # Points as X and Y; the feature id is always kept, the rest as chosen.
    assert set(rows[0]) == {"X", "Y", "id", "name"}
    seven = next(r for r in rows if r["id"] == "7")
    assert seven["name"] == "Seven"
    assert round(float(seven["X"])) == 1113195
    mixed = env.layer(mixed=True)
    payload, key = env.export(mixed, "csv")
    env.run(payload)
    rows = list(csv.DictReader(io.StringIO(env.storage.get(key).decode("utf-8"))))
    # Other geometry as WKT, in a column named after the geometry column.
    assert set(rows[0]) == {"geom", "id", "kind"}
    assert next(r for r in rows if r["id"] == "2")["geom"] == "LINESTRING (0 0,1 1)"


# What a value becomes in a CSV (D-265): text that a spreadsheet would run gets an apostrophe.
FORMULAS = {
    "=1+1": "'=1+1",
    '=HYPERLINK("http://example.invalid","open")': '\'=HYPERLINK("http://example.invalid","open")',
    "@SUM(1,2)": "'@SUM(1,2)",
    "+62 812": "'+62 812",
    "-2+3": "'-2+3",
    "  =1+1": "'  =1+1",
    "\t=1+1": "'\t=1+1",
    "\nx": "'\nx",
    "-12.50": "-12.50",
    "+5": "+5",
    "-1e-3": "-1e-3",
    "-": "-",
    "a=b": "a=b",
    "": "",
    "Rue de l'Église": "Rue de l'Église",
}


def test_csv_carries_no_formulas(env: Env) -> None:
    table = sql.Identifier(env.schema, "formulas")
    env.q(
        sql.SQL(
            'CREATE TABLE {} (id integer PRIMARY KEY, name text, "=2+2" varchar(80), '
            "depth integer, price numeric(10,2), tags text[], geom geometry(Point, 4326))"
        ).format(table)
    )
    for i, value in enumerate(FORMULAS):
        env.q(
            sql.SQL(
                "INSERT INTO {} VALUES (%s, %s, %s, -5, -12.5, '{{=1}}', "
                "ST_SetSRID(ST_MakePoint(1, 2), 4326))"
            ).format(table),
            i,
            value,
            value,
        )
    env.q(sql.SQL("INSERT INTO {} (id) VALUES (99)").format(table))
    env.q(sql.SQL("GRANT SELECT ON {} TO karta_worker").format(table))
    attributes = [
        {"name": "id", "type": "integer"},
        {"name": "name", "type": "text"},
        {"name": "=2+2", "type": "character varying(80)"},
        {"name": "depth", "type": "integer"},
        {"name": "price", "type": "numeric(10,2)"},
        {"name": "tags", "type": "text[]"},
    ]
    layer = env.layer(source_table="formulas", srid=4326, attributes=json.dumps(attributes))

    payload, key = env.export(layer, "csv")
    env.run(payload)
    text = env.storage.get(key).decode("utf-8")
    rows = {int(r["id"]): r for r in csv.DictReader(io.StringIO(text, newline=""))}
    assert set(rows[0]) == {"X", "Y", "id", "name", "'=2+2", "depth", "price", "tags"}
    assert [rows[i]["name"] for i in range(len(FORMULAS))] == list(FORMULAS.values())
    assert [rows[i]["'=2+2"] for i in range(len(FORMULAS))] == list(FORMULAS.values())
    assert (rows[0]["depth"], rows[0]["price"], rows[0]["tags"]) == ("-5", "-12.50", "{=1}")
    assert (rows[99]["name"], rows[99]["price"]) == ("", "")

    # Every other format has the text as it is.
    payload, key = env.export(layer, "geojson")
    env.run(payload)
    features = json.loads(env.storage.get(key))["features"]
    found = {f["properties"]["id"]: f["properties"] for f in features}
    assert [found[i]["name"] for i in range(len(FORMULAS))] == list(FORMULAS)
    assert found[0]["=2+2"] == "=1+1"


def test_shapefile_of_mixed_geometry_is_split(env: Env) -> None:
    layer = env.layer(mixed=True)
    payload, key = env.export(layer, "shapefile")
    result = env.run(payload)
    assert result["feature_count"] == 5
    path = env.download(key)
    slug = layer["slug"]
    counts = {}
    for part in ("points", "lines", "polygons"):
        [out] = ogrinfo(f"/vsizip/{path}/{slug}_{part}.shp")["layers"]
        counts[part] = sorted(int(f["properties"]["id"]) for f in out["features"])
    # The row without geometry goes with the first part.
    assert counts == {"points": [1, 5], "lines": [2], "polygons": [3, 4]}


def test_rules_and_area_narrow_the_rows(env: Env) -> None:
    layer = env.layer()
    rules = [
        {"attr": "name", "op": "ne", "value": "Eight"},  # a read rule (D-099)
        {"all": [BBOX_10_20]},  # the export's area
    ]
    payload, key = env.export(layer, "geojson", rules=rules)
    assert env.run(payload)["feature_count"] == 1
    data = json.loads(env.storage.get(key))
    assert [f["properties"]["id"] for f in data["features"]] == [7]


def test_union_of_teams_longer_than_an_argument(env: Env) -> None:
    """Twenty teams' rules joined (D-166), each near the limits of one rule."""
    far = [
        {
            "op": "intersects",
            "geometry": {"type": "Polygon", "coordinates": [_circle(-150 + n, -60, 900)]},
        }
        for n in range(19)
    ]
    union = {"any": [*far, {"attr": "name", "op": "eq", "value": "Eight"}]}
    assert len(json.dumps(union)) > 128 * 1024  # Linux's limit for one argument.
    layer = env.layer()
    payload, key = env.export(layer, "geojson", rules=[union])
    assert env.run(payload)["feature_count"] == 1
    data = json.loads(env.storage.get(key))
    assert [f["properties"]["name"] for f in data["features"]] == ["Eight"]


def _circle(x: float, y: float, vertices: int) -> list[list[float]]:
    turn = [2 * math.pi * i / (vertices - 1) for i in range(vertices - 1)]
    ring = [[x + 0.4 * math.cos(a), y + 0.4 * math.sin(a)] for a in turn]
    return [*ring, ring[0]]


def test_feature_limit(env: Env) -> None:
    layer = env.layer()
    payload, key = env.export(layer, "gpkg")
    with pytest.raises(ExportError):
        env.run(payload, max_features=3)
    job = env.job(payload)
    assert job["status"] == "failed"
    assert job["error"] == (
        "The export has 4 features; the limit is 3. Narrow it with an area or filters."
    )
    assert not env.storage.exists(key)
    assert env.row(payload)["size_bytes"] is None


def test_size_limit(env: Env) -> None:
    payload, key = env.export(env.layer(), "geojson")
    with pytest.raises(ExportError):
        env.run(payload, max_bytes=100)
    assert "the limit is 100 B" in env.job(payload)["error"]
    assert not env.storage.exists(key)


@pytest.mark.parametrize(
    ("over", "message"),
    [
        ({"crs": "EPSG:999999"}, "EPSG:999999 is not known to PostGIS"),
        ({"attributes": ["name", "secret"]}, "“secret” is no longer registered"),
        ({"rules": [{"attr": "secret", "op": "eq", "value": "s"}]}, "not an attribute"),
        ({"rules": [{"op": "raw", "sql": "true"}]}, "not a known operator"),
    ],
)
def test_refused_exports(env: Env, over: dict[str, Any], message: str) -> None:
    payload, key = env.export(env.layer(), "gpkg", **over)
    with pytest.raises(ExportError):
        env.run(payload)
    job = env.job(payload)
    assert job["status"] == "failed"
    assert message in job["error"]
    assert "select" not in job["error"].lower()
    assert not env.storage.exists(key)


def test_unreadable_table(env: Env) -> None:
    layer = env.layer()
    env.q(
        sql.SQL("REVOKE SELECT ON {} FROM karta_worker").format(
            sql.Identifier(env.schema, env.table)
        )
    )
    payload, _ = env.export(layer, "gpkg")
    with pytest.raises(ExportError):
        env.run(payload)
    assert "must grant SELECT" in env.job(payload)["error"]


def test_cancelled_job_does_nothing(env: Env) -> None:
    payload, key = env.export(env.layer(), "gpkg")
    env.q("UPDATE karta.jobs SET status = 'cancelled' WHERE id = %s", str(payload.job_id))
    assert env.run(payload) == {"status": "skipped"}
    assert not env.storage.exists(key)


def test_stop_during_the_run_uploads_nothing(env: Env) -> None:
    payload, key = env.export(env.layer(), "gpkg")
    deps = ExportDeps(db=env.db, storage=env.storage)
    assert ex.run(payload, deps=deps, stop=lambda: True) == {"status": "stopped"}
    assert env.job(payload)["status"] == "failed"
    assert not env.storage.exists(key)


# --- Two attempts (D-246) --------------------------------------------------------------


@pytest.mark.parametrize("ended", [True, False], ids=["after", "during"])
def test_an_old_attempt_leaves_the_new_ones_file(
    env: Env, monkeypatch: pytest.MonkeyPatch, ended: bool
) -> None:
    payload, key = env.export(env.layer(), "geojson")
    folder, _, filename = key.rpartition("/")
    env.keys.append(f"{folder}/2-{filename}")

    old, new = overtaken(
        monkeypatch, ex._Export, "_complete", lambda: env.run(payload), ended=ended
    )
    assert old == {"status": "cancelled"}
    assert new["feature_count"] == 4
    assert (env.job(payload)["status"], env.job(payload)["attempts"]) == ("succeeded", 2)
    row = env.row(payload)
    assert row["storage_key"] == f"{folder}/2-{filename}"
    assert row["filename"] == filename
    assert row["size_bytes"] == len(env.storage.get(row["storage_key"]))
    assert not env.storage.exists(key)
