"""vector_ingest and drop_uploaded_table against GDAL, PostgreSQL and RustFS.

Runs only when KARTA_TEST_INGEST=true and the GDAL tools are on PATH, which in
practice means inside the worker container:

    docker compose exec \\
      -e KARTA_TEST_INGEST=true \\
      -e KARTA_TEST_ADMIN_DATABASE_URL=postgresql://postgres:<password>@postgres:5432/karta \\
      karta-worker-dev pytest -p no:cacheprovider apps/karta-worker/tests

It also needs the worker's own settings (KARTA_WORKER_DATABASE_URL,
KARTA_STORAGE_*, KARTA_DATA_SCHEMA), which Compose gives the container.
KARTA_TEST_ADMIN_DATABASE_URL is a superuser (the database owner); the tests use
it to create the uploads and jobs rows that karta-app would create, to check
the results and to clean up. Its database name is replaced by the worker's.

The tasks run directly, without Hatchet. Every object, row and table a test
creates is removed at the end.
"""

from __future__ import annotations

import json
import os
import secrets
import shutil
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import psycopg
import pytest
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.rows import dict_row

from karta_job_types import DropUploadedTableJob, VectorIngestJob
from karta_worker import gdal
from karta_worker.db import Database
from karta_worker.storage import Storage
from karta_worker.styles import load_starting_styles
from karta_worker.tasks import drop_uploaded_table, vector_ingest
from karta_worker.tasks.vector_ingest import IngestDeps, IngestError

pytestmark = [
    pytest.mark.skipif(
        os.environ.get("KARTA_TEST_INGEST", "").lower() != "true",
        reason="set KARTA_TEST_INGEST=true to run the ingest integration tests",
    ),
    pytest.mark.skipif(
        shutil.which("ogr2ogr") is None or shutil.which("ogrinfo") is None,
        reason="GDAL command-line tools not on PATH (run inside the worker image)",
    ),
]

FIXTURES = Path(__file__).parent / "fixtures"
CONTENT_TYPES = {
    ".gpkg": "application/geopackage+sqlite3",
    ".geojson": "application/geo+json",
    ".fgb": "application/octet-stream",
    ".zip": "application/zip",
}


class Env:
    def __init__(self) -> None:
        self.storage = Storage.from_env()
        self.db = Database.from_env()
        self.schema = self.db.data_schema
        admin = conninfo_to_dict(os.environ["KARTA_TEST_ADMIN_DATABASE_URL"])
        admin["dbname"] = conninfo_to_dict(self.db.settings.url).get("dbname", "karta")
        self.admin = psycopg.connect(make_conninfo(**admin), autocommit=True, row_factory=dict_row)
        self.base = f"test-ingest/{secrets.token_hex(6)}/"
        self.keys: list[str] = []
        self.uploads: list[str] = []
        self.jobs: list[str] = []
        self.tables: set[str] = set()

    def deps(self, timeout: float = 600) -> IngestDeps:
        return IngestDeps(
            db=self.db,
            storage=self.storage,
            styles=load_starting_styles(),
            timeout_seconds=timeout,
        )

    def q(self, query: str, *params: Any) -> list[dict[str, Any]]:
        cur = self.admin.execute(query, params)
        return cur.fetchall() if cur.description else []

    def one(self, query: str, *params: Any) -> dict[str, Any] | None:
        rows = self.q(query, *params)
        return rows[0] if rows else None

    def upload(
        self, fixture: str, filename: str | None = None, status: str = "uploaded"
    ) -> tuple[str, str]:
        """Store a fixture and create its uploads and jobs rows, as karta-app does."""
        filename = filename or fixture
        data = (FIXTURES / fixture).read_bytes()
        key = f"{self.base}{secrets.token_hex(4)}/{filename}"
        content_type = CONTENT_TYPES.get(Path(filename).suffix, "application/octet-stream")
        self.storage.put(key, data, content_type)
        self.keys.append(key)
        upload_id = str(uuid.uuid4())
        job_id = str(uuid.uuid4())
        self.q(
            "INSERT INTO karta.uploads (id, storage_key, filename, size, content_type, status) "
            "VALUES (%s, %s, %s, %s, %s, %s)",
            upload_id,
            key,
            filename,
            len(data),
            content_type,
            status,
        )
        self.uploads.append(upload_id)
        self.new_job("vector_ingest", {"upload_id": upload_id}, job_id, upload_id=upload_id)
        return upload_id, job_id

    def new_job(
        self,
        job_type: str,
        payload: dict[str, Any],
        job_id: str | None = None,
        upload_id: str | None = None,
    ) -> str:
        job_id = job_id or str(uuid.uuid4())
        self.q(
            "INSERT INTO karta.jobs (id, type, status, payload, upload_id) "
            "VALUES (%s, %s, 'queued', %s::jsonb, %s)",
            job_id,
            job_type,
            json.dumps({"job_id": job_id, **payload}),
            upload_id,
        )
        self.jobs.append(job_id)
        return job_id

    def ingest(self, upload_id: str, job_id: str, **kw: Any) -> dict[str, Any]:
        payload = VectorIngestJob(job_id=uuid.UUID(job_id), upload_id=uuid.UUID(upload_id))
        result = vector_ingest.run(payload, deps=self.deps(), **kw)
        self.tables.update(result.get("tables", []))
        return result

    def job(self, job_id: str) -> dict[str, Any]:
        row = self.one("SELECT * FROM karta.jobs WHERE id = %s", job_id)
        assert row is not None
        return row

    def upload_row(self, upload_id: str) -> dict[str, Any]:
        row = self.one("SELECT * FROM karta.uploads WHERE id = %s", upload_id)
        assert row is not None
        return row

    def tables_of(self, upload_id: str) -> list[str]:
        rows = self.q(
            "SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
            "WHERE n.nspname = %s AND obj_description(c.oid, 'pg_class') LIKE %s",
            self.schema,
            f"kartaCMS: loaded from upload {upload_id} %",
        )
        return sorted(r["relname"] for r in rows)

    def table_exists(self, name: str) -> bool:
        row = self.one(
            "SELECT to_regclass(%s) IS NOT NULL AS e",
            sql.Identifier(self.schema, name).as_string(self.admin),
        )
        return bool(row and row["e"])

    def cleanup(self) -> None:
        for upload_id in self.uploads:
            self.tables.update(self.tables_of(upload_id))
        if self.uploads:
            self.q("DELETE FROM karta.layers WHERE upload_id = ANY(%s::uuid[])", self.uploads)
        for name in self.tables:
            self.q(sql.SQL("DROP TABLE IF EXISTS {}").format(sql.Identifier(self.schema, name)))
        if self.jobs:
            self.q("DELETE FROM karta.jobs WHERE id = ANY(%s::uuid[])", self.jobs)
        if self.uploads:
            self.q("DELETE FROM karta.uploads WHERE id = ANY(%s::uuid[])", self.uploads)
        for key in self.keys:
            self.storage.delete(key)
        self.admin.close()


@pytest.fixture(scope="module")
def env() -> Iterator[Env]:
    e = Env()
    try:
        yield e
    finally:
        e.cleanup()
    # Nothing left behind.
    check = Env()
    try:
        assert (
            check.one("SELECT count(*) AS n FROM karta.jobs WHERE id = ANY(%s::uuid[])", e.jobs)[
                "n"
            ]
            == 0
        )
        for upload_id in e.uploads:
            assert check.tables_of(upload_id) == []
        for key in e.keys:
            assert not check.storage.exists(key)
    finally:
        check.admin.close()


def listen(env: Env) -> psycopg.Connection:
    conn = psycopg.connect(env.admin.info.dsn + _password(env), autocommit=True)
    conn.execute("LISTEN karta_catalog")
    return conn


def _password(env: Env) -> str:
    password = conninfo_to_dict(os.environ["KARTA_TEST_ADMIN_DATABASE_URL"]).get("password")
    return f" password={password}" if password else ""


def notified_layer_ids(conn: psycopg.Connection) -> set[str]:
    ids = set()
    for n in conn.notifies(timeout=1.0, stop_after=50):
        body = json.loads(n.payload)
        if body.get("entity") == "layer" and body.get("action") == "insert":
            ids.add(body["id"])
    return ids


def layer_rows(env: Env, upload_id: str) -> list[dict[str, Any]]:
    return env.q(
        "SELECT l.*, s.spec AS style FROM karta.layers l "
        "LEFT JOIN karta.styles s ON s.id = l.default_style_id "
        "WHERE l.upload_id = %s ORDER BY l.source_table",
        upload_id,
    )


def assert_table_shape(env: Env, table: str, geometry_type: str, srid: int) -> None:
    row = env.one(
        "SELECT postgis_typmod_type(a.atttypmod) AS type, postgis_typmod_srid(a.atttypmod) AS srid "
        "FROM pg_attribute a WHERE a.attrelid = to_regclass(%s) AND a.attname = 'geom'",
        sql.Identifier(env.schema, table).as_string(env.admin),
    )
    assert row == {"type": geometry_type, "srid": srid}
    pk = env.one(
        "SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS type FROM pg_index i "
        "JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) "
        "WHERE i.indrelid = to_regclass(%s) AND i.indisprimary",
        sql.Identifier(env.schema, table).as_string(env.admin),
    )
    assert pk == {"attname": "karta_fid", "type": "bigint"}
    gist = env.one(
        "SELECT count(*) AS n FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid "
        "JOIN pg_am am ON am.oid = c.relam "
        "WHERE i.indrelid = to_regclass(%s) AND am.amname = 'gist'",
        sql.Identifier(env.schema, table).as_string(env.admin),
    )
    assert gist == {"n": 1}
    if env.one("SELECT 1 AS x FROM pg_roles WHERE rolname = 'karta_app'"):
        granted = env.one(
            "SELECT has_table_privilege('karta_app', to_regclass(%s), 'SELECT') AS ok",
            sql.Identifier(env.schema, table).as_string(env.admin),
        )
        assert granted == {"ok": True}


# --- Successful ingests -------------------------------------------------------------------


def test_geopackage_with_two_layers(env: Env) -> None:
    upload_id, job_id = env.upload("two_layers.gpkg", "Jakarta data.gpkg")
    listener = listen(env)
    try:
        result = env.ingest(upload_id, job_id)
        notified = notified_layer_ids(listener)
    finally:
        listener.close()

    assert set(result) == {"layer_ids", "tables"}
    assert len(result["tables"]) == 2  # the attribute table "notes" is skipped
    rivers, parks = sorted(result["tables"], key=lambda t: not t.startswith("rivers_"))
    assert rivers.startswith("rivers_") and len(rivers) == len("rivers_") + 4
    assert parks.startswith("parks_area_")
    assert_table_shape(env, rivers, "MultiLineString", 32748)  # source SRID kept
    assert_table_shape(env, parks, "MultiPolygon", 4326)

    job = env.job(job_id)
    assert job["status"] == "succeeded"
    assert job["progress"] == 1
    assert job["attempts"] == 1
    assert job["error"] is None
    assert job["result"] == result
    assert str(job["layer_id"]) == result["layer_ids"][0]
    assert job["finished_at"] is not None

    upload = env.upload_row(upload_id)
    assert (upload["status"], upload["error"]) == ("done", None)

    layers = layer_rows(env, upload_id)
    assert {str(r["id"]) for r in layers} == set(result["layer_ids"])
    assert notified >= set(result["layer_ids"])
    styles = load_starting_styles()
    by_table = {r["source_table"]: r for r in layers}
    assert by_table[rivers]["title"] == "Rivers"
    assert by_table[rivers]["style"] == styles["line"]
    assert by_table[parks]["title"] == "Parks Area"
    assert by_table[parks]["style"] == styles["polygon"]
    for r in layers:
        assert r["source_type"] == "upload"
        assert r["source_schema"] == env.schema
        assert r["geometry_column"] == "geom"
        assert r["primary_key"] == "karta_fid"
        assert r["extent"] is not None
    assert by_table[rivers]["srid"] == 32748
    names = [a["name"] for a in by_table[rivers]["attributes"]]
    assert names == ["karta_fid", "name", "length_km"]


def test_geojson(env: Env) -> None:
    upload_id, job_id = env.upload("points.geojson", "Jakarta_landmarks.geojson")
    result = env.ingest(upload_id, job_id)
    (table,) = result["tables"]
    assert table.startswith("jakarta_landmarks_")
    assert_table_shape(env, table, "Point", 4326)  # points are not promoted
    (layer,) = layer_rows(env, upload_id)
    assert layer["title"] == "Jakarta landmarks"
    assert layer["style"] == load_starting_styles()["point"]
    names = env.q(
        sql.SQL("SELECT name FROM {} ORDER BY karta_fid").format(sql.Identifier(env.schema, table))
    )
    assert [r["name"] for r in names] == ["Café Batavia", "Monas", "Kota Tua"]


def test_flatgeobuf(env: Env) -> None:
    upload_id, job_id = env.upload("districts.fgb")
    result = env.ingest(upload_id, job_id)
    (table,) = result["tables"]
    assert table.startswith("districts_")
    assert_table_shape(env, table, "MultiPolygon", 3857)
    assert env.job(job_id)["status"] == "succeeded"


def test_zipped_shapefile(env: Env) -> None:
    upload_id, job_id = env.upload("roads_shp.zip", "Roads.zip")
    result = env.ingest(upload_id, job_id)
    (table,) = result["tables"]
    assert table.startswith("roads_")
    assert_table_shape(env, table, "MultiLineString", 4326)
    assert env.upload_row(upload_id)["status"] == "done"


# --- Failures --------------------------------------------------------------------------


def assert_failed(env: Env, upload_id: str, job_id: str, *fragments: str) -> str:
    job = env.job(job_id)
    assert job["status"] == "failed"
    assert job["finished_at"] is not None
    assert job["error"] and len(job["error"]) <= 500
    assert "vsis3" not in job["error"]
    for fragment in fragments:
        assert fragment in job["error"]
    upload = env.upload_row(upload_id)
    assert upload["status"] == "failed"
    assert upload["error"] == job["error"]
    assert env.tables_of(upload_id) == []
    assert layer_rows(env, upload_id) == []
    return job["error"]


def test_shapefile_without_prj_fails(env: Env) -> None:
    upload_id, job_id = env.upload("roads_noprj.zip")
    with pytest.raises(IngestError):
        env.ingest(upload_id, job_id)
    assert_failed(env, upload_id, job_id, "no coordinate reference system", ".prj")


def test_vrt_disguised_as_geojson_is_refused(env: Env) -> None:
    upload_id, job_id = env.upload("hostile.geojson")
    with pytest.raises(IngestError):
        env.ingest(upload_id, job_id)
    assert_failed(env, upload_id, job_id, "could not be read as GeoJSON")


def test_vrt_extension_is_refused(env: Env) -> None:
    upload_id, job_id = env.upload("hostile.geojson", "hostile.vrt")
    with pytest.raises(IngestError):
        env.ingest(upload_id, job_id)
    assert_failed(env, upload_id, job_id, "cannot load this kind of file")


def test_corrupt_file_fails(env: Env) -> None:
    upload_id, job_id = env.upload("corrupt.gpkg")
    with pytest.raises(IngestError):
        env.ingest(upload_id, job_id)
    assert_failed(env, upload_id, job_id, "could not be read as GeoPackage")


def test_upload_not_ready_fails(env: Env) -> None:
    upload_id, job_id = env.upload("points.geojson", status="pending")
    with pytest.raises(IngestError):
        env.ingest(upload_id, job_id)
    job = env.job(job_id)
    assert job["status"] == "failed"
    assert "pending" in job["error"]
    assert env.upload_row(upload_id)["status"] == "pending"  # not ours to change


# --- Retries and cancels ------------------------------------------------------------------


def test_retry_drops_what_an_earlier_attempt_left(env: Env) -> None:
    upload_id, job_id = env.upload("points.geojson")
    # An earlier attempt of this job crashed after creating a table.
    leftover = f"leftover_{secrets.token_hex(3)}"
    env.tables.add(leftover)
    with env.db.connect() as conn:
        ident = sql.Identifier(env.schema, leftover)
        conn.execute(sql.SQL("CREATE TABLE {} (id int)").format(ident))
        conn.execute(
            sql.SQL("COMMENT ON TABLE {} IS {}").format(
                ident, sql.Literal(vector_ingest.table_comment(upload_id, job_id))
            )
        )
    env.q("UPDATE karta.jobs SET status = 'running', attempts = 1 WHERE id = %s", job_id)
    env.q("UPDATE karta.uploads SET status = 'processing' WHERE id = %s", upload_id)

    result = env.ingest(upload_id, job_id)
    assert not env.table_exists(leftover)
    assert env.tables_of(upload_id) == result["tables"]
    job = env.job(job_id)
    assert (job["status"], job["attempts"]) == ("succeeded", 2)


def test_same_job_gets_the_same_table_name(env: Env) -> None:
    upload_id, job_id = env.upload("districts.fgb")
    # First attempt: Hatchet stops the run (its timeout) while the row is running.
    first = env.ingest(upload_id, job_id, stop=lambda: True)
    assert first == {"status": "stopped"}
    assert env.job(job_id)["status"] == "failed"
    assert env.tables_of(upload_id) == []
    # The app's retry: back to queued and uploaded.
    env.q(
        "UPDATE karta.jobs SET status = 'queued', error = NULL, finished_at = NULL WHERE id = %s",
        job_id,
    )
    env.q("UPDATE karta.uploads SET status = 'uploaded', error = NULL WHERE id = %s", upload_id)
    second = env.ingest(upload_id, job_id)
    assert second["tables"] == [vector_ingest.table_name("districts", job_id, 0)]


def test_cancelled_before_start_does_nothing(env: Env) -> None:
    upload_id, job_id = env.upload("points.geojson")
    env.q("UPDATE karta.jobs SET status = 'cancelled', finished_at = now() WHERE id = %s", job_id)
    assert env.ingest(upload_id, job_id) == {"status": "skipped"}
    assert env.job(job_id)["attempts"] == 0
    assert env.upload_row(upload_id)["status"] == "uploaded"
    assert env.tables_of(upload_id) == []


def test_cancel_from_the_app_during_the_load_rolls_back(env: Env) -> None:
    upload_id, job_id = env.upload("two_layers.gpkg")
    calls = {"n": 0}

    def cancel_once() -> bool:
        # Plays karta-app: POST /api/jobs/:id/cancel while the worker runs.
        calls["n"] += 1
        if calls["n"] == 1:
            env.q(
                "UPDATE karta.jobs SET status = 'cancelled', finished_at = now() WHERE id = %s",
                job_id,
            )
        return False

    result = env.ingest(upload_id, job_id, stop=cancel_once)
    assert result == {"status": "cancelled"}
    job = env.job(job_id)
    assert job["status"] == "cancelled"  # the worker never overwrites a cancel
    assert job["error"] is None
    upload = env.upload_row(upload_id)
    assert (upload["status"], upload["error"]) == ("failed", "Loading was cancelled.")
    assert env.tables_of(upload_id) == []
    assert layer_rows(env, upload_id) == []


# --- drop_uploaded_table -----------------------------------------------------------------


def drop(env: Env, table: str) -> tuple[str, dict[str, Any]]:
    job_id = env.new_job("drop_uploaded_table", {"table": table})
    payload = DropUploadedTableJob(job_id=uuid.UUID(job_id), table=table)
    return job_id, drop_uploaded_table.run(payload, db=env.db)


def test_drop_uploaded_table(env: Env) -> None:
    table = f"to_drop_{secrets.token_hex(3)}"
    env.tables.add(table)
    with env.db.connect() as conn:
        conn.execute(sql.SQL("CREATE TABLE {} (id int)").format(sql.Identifier(env.schema, table)))
    job_id, result = drop(env, table)
    assert result == {"schema": env.schema, "table": table, "dropped": True}
    assert not env.table_exists(table)
    job = env.job(job_id)
    assert (job["status"], job["result"], job["layer_id"]) == ("succeeded", result, None)

    # Already gone: still succeeds (IF EXISTS).
    job_id, result = drop(env, table)
    assert result["dropped"] is False
    assert env.job(job_id)["status"] == "succeeded"


def test_drop_quotes_the_name(env: Env) -> None:
    hostile = 'x"; DROP TABLE karta.layers; --'
    job_id, result = drop(env, hostile)
    assert result["dropped"] is False
    assert env.job(job_id)["status"] == "succeeded"
    assert env.one("SELECT to_regclass('karta.layers') IS NOT NULL AS ok") == {"ok": True}


def test_drop_refuses_a_table_that_still_has_a_layer(env: Env) -> None:
    upload_id, job_id = env.upload("points.geojson")
    (table,) = env.ingest(upload_id, job_id)["tables"]
    drop_job = env.new_job("drop_uploaded_table", {"table": table})
    with pytest.raises(drop_uploaded_table.DropError):
        drop_uploaded_table.run(
            DropUploadedTableJob(job_id=uuid.UUID(drop_job), table=table), db=env.db
        )
    job = env.job(drop_job)
    assert job["status"] == "failed"
    assert "still belongs to a layer" in job["error"]
    assert env.table_exists(table)


# --- GDAL hardening ------------------------------------------------------------------------


def test_gdal_may_open_only_the_upload_being_read(env: Env) -> None:
    """CPL_VSIL_CURL_ALLOWED_FILENAME: every other remote path is refused."""
    allowed = f"{env.base}hardening/allowed.geojson"
    other = f"{env.base}hardening/other.geojson"
    data = (FIXTURES / "points.geojson").read_bytes()
    for key in (allowed, other):
        env.storage.put(key, data)
        env.keys.append(key)
    config = gdal.hardened_read_config(env.storage, env.storage.vsis3_path(allowed))
    tool_env = gdal.tool_environment(config)

    def ogrinfo(key: str) -> gdal.ToolResult:
        args = vector_ingest.ogrinfo_args(env.storage.vsis3_path(key), "GeoJSON", config)
        return gdal.run_tool(args, env=tool_env, timeout=60, check=False)

    assert ogrinfo(allowed).returncode == 0
    refused = ogrinfo(other)
    assert refused.returncode != 0
    assert "does not exist" in refused.stderr or "not recognized" in refused.stderr
    # /vsicurl/ to any URL is refused the same way, without a request.
    args = ["ogrinfo", *gdal.config_args(config), "-ro", "-so", "/vsicurl/http://rustfs:9000/"]
    assert gdal.run_tool(args, env=tool_env, timeout=60, check=False).returncode != 0
