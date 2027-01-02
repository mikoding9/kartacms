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

The tasks run directly, without the queue. Every object, row and table a test
creates is removed at the end.
"""

from __future__ import annotations

import io
import json
import os
import re
import secrets
import shutil
import sqlite3
import subprocess
import tempfile
import time
import uuid
import zipfile
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from pathlib import Path
from typing import Any

import psycopg
import pytest
from attempts import overtaken
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.rows import dict_row

from karta_job_types import DropUploadedTableJob, VectorIngestJob
from karta_worker import attachment_imports, gdal, grants, messages
from karta_worker.db import Database
from karta_worker.storage import Storage
from karta_worker.styles import load_starting_styles
from karta_worker.tasks import cleanup, drop_uploaded_table, vector_ingest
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
    ".csv": "text/csv",
    ".kml": "application/vnd.google-earth.kml+xml",
    ".kmz": "application/vnd.google-earth.kmz",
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
        self.teams: list[str] = []

    def deps(self) -> IngestDeps:
        return IngestDeps(
            db=self.db,
            storage=self.storage,
            styles=load_starting_styles(),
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

    def upload_data(self, data: bytes, filename: str) -> str:
        """Store bytes as an upload (status uploaded), without a job."""
        key = f"{self.base}{secrets.token_hex(4)}/{filename}"
        content_type = CONTENT_TYPES.get(Path(filename).suffix, "application/octet-stream")
        self.storage.put(key, data, content_type)
        self.keys.append(key)
        upload_id = str(uuid.uuid4())
        self.q(
            "INSERT INTO karta.uploads (id, storage_key, filename, size, content_type, status) "
            "VALUES (%s, %s, %s, %s, %s, 'uploaded')",
            upload_id,
            key,
            filename,
            len(data),
            content_type,
        )
        self.uploads.append(upload_id)
        return upload_id

    def replace(
        self,
        layer_id: str,
        upload_id: str,
        *,
        source_table: str | None = None,
        allow: bool | None = None,
        created_by: str | None = None,
        source_srid: int | None = None,
        keep_row_rules: bool | None = None,
        refuse_empty: bool | None = None,
        drop_attachments: bool | None = None,
    ) -> tuple[str, dict[str, Any]]:
        """A re-ingest job as karta-app records it, run. Returns (job id, result)."""
        payload: dict[str, Any] = {"upload_id": upload_id, "layer_id": layer_id}
        if source_table is not None:
            payload["source_table"] = source_table
        if source_srid is not None:
            payload["source_srid"] = source_srid
        if allow is not None:
            payload["allow_dropped_columns"] = allow
        if keep_row_rules is not None:
            payload["keep_row_rules"] = keep_row_rules
        if refuse_empty is not None:
            payload["refuse_empty"] = refuse_empty
        if drop_attachments is not None:
            payload["drop_attachments"] = drop_attachments
        job_id = self.new_job("vector_ingest", payload, upload_id=upload_id)
        self.q(
            "UPDATE karta.jobs SET layer_id = (SELECT id FROM karta.layers WHERE id = %s), "
            "created_by = %s WHERE id = %s",
            layer_id,
            created_by,
            job_id,
        )
        model = VectorIngestJob.model_validate({"job_id": job_id, **payload})
        result = vector_ingest.run(model, deps=self.deps())
        self.tables.update(result.get("tables", []))
        if result.get("replaced_table"):
            self.tables.add(result["replaced_table"])
        if result.get("rebuild_job_id"):
            self.jobs.append(result["rebuild_job_id"])
        return job_id, result

    def layer(self, layer_id: str) -> dict[str, Any]:
        row = self.one("SELECT * FROM karta.layers WHERE id = %s", layer_id)
        assert row is not None
        return row

    def team(self) -> str:
        team_id = str(uuid.uuid4())
        self.q(
            "INSERT INTO karta.teams (id, name) VALUES (%s, %s)",
            team_id,
            f"test-reingest-{team_id[:8]}",
        )
        self.teams.append(team_id)
        return team_id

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

    def ingest(
        self,
        upload_id: str,
        job_id: str,
        source_srid: int | None = None,
        team_id: str | None = None,
        **kw: Any,
    ) -> dict[str, Any]:
        payload = VectorIngestJob(
            job_id=uuid.UUID(job_id),
            upload_id=uuid.UUID(upload_id),
            source_srid=source_srid,
            team_id=uuid.UUID(team_id) if team_id else None,
        )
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
            # Published test layers: unpoint and remove their (fake) builds first.
            self.q(
                "UPDATE karta.layers SET current_build_id = NULL, mode = 'live' "
                "WHERE upload_id = ANY(%s::uuid[])",
                self.uploads,
            )
            self.q(
                "DELETE FROM karta.builds WHERE layer_id IN "
                "(SELECT id FROM karta.layers WHERE upload_id = ANY(%s::uuid[]))",
                self.uploads,
            )
            self.q("DELETE FROM karta.layers WHERE upload_id = ANY(%s::uuid[])", self.uploads)
        if self.jobs:
            self.q("DELETE FROM karta.retired_tables WHERE job_id = ANY(%s::uuid[])", self.jobs)
        if self.teams:
            self.q("DELETE FROM karta.teams WHERE id = ANY(%s::uuid[])", self.teams)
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
        assert_editing_grants(env, table)


def assert_editing_grants(env: Env, table: str) -> None:
    """karta_app may read and change rows and use the id sequence (D-127), but not alter."""
    name = sql.Identifier(env.schema, table).as_string(env.admin)
    granted = env.one(
        "SELECT has_table_privilege('karta_app', to_regclass(%s), 'SELECT') AS s, "
        "has_table_privilege('karta_app', to_regclass(%s), 'INSERT') AS i, "
        "has_table_privilege('karta_app', to_regclass(%s), 'UPDATE') AS u, "
        "has_table_privilege('karta_app', to_regclass(%s), 'DELETE') AS d, "
        "has_table_privilege('karta_app', to_regclass(%s), 'TRUNCATE') AS t, "
        "pg_get_serial_sequence(%s, 'karta_fid') AS seq",
        name,
        name,
        name,
        name,
        name,
        name,
    )
    assert granted is not None
    assert (granted["s"], granted["i"], granted["u"], granted["d"]) == (True, True, True, True)
    assert granted["t"] is False
    assert granted["seq"] is not None
    usage = env.one("SELECT has_sequence_privilege('karta_app', %s, 'USAGE') AS ok", granted["seq"])
    assert usage == {"ok": True}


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
    assert rivers.startswith("rivers_") and len(rivers) == len("rivers_") + 12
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


@pytest.mark.parametrize("name", ["-overwrite", "--config", '-a"b\\'])
def test_a_layer_whose_name_looks_like_an_option(env: Env, tmp_path: Path, name: str) -> None:
    """It is loaded like any other, and the file's other layer stays out of it."""
    path = tmp_path / "x.gpkg"
    shutil.copy(FIXTURES / "two_layers.gpkg", path)
    old = "rivers"
    with sqlite3.connect(path) as conn:
        triggers = conn.execute("SELECT name FROM sqlite_master WHERE type = 'trigger'").fetchall()
        for (trigger,) in triggers:
            conn.execute(f'DROP TRIGGER "{trigger}"')
        quoted = name.replace('"', '""')
        conn.execute(f'ALTER TABLE "{old}" RENAME TO "{quoted}"')
        for table in ("gpkg_contents", "gpkg_geometry_columns", "gpkg_ogr_contents"):
            conn.execute(f"UPDATE {table} SET table_name = ? WHERE table_name = ?", (name, old))  # noqa: S608
        conn.execute("DELETE FROM gpkg_extensions WHERE table_name = ?", (old,))
    expected = env.ingest(*env.upload("two_layers.gpkg"))
    upload_id = env.upload_data(path.read_bytes(), "x.gpkg")
    job_id = env.new_job("vector_ingest", {"upload_id": upload_id}, upload_id=upload_id)
    result = env.ingest(upload_id, job_id)

    def contents(tables: list[str]) -> list[Any]:
        rows = [
            env.q(sql.SQL("SELECT * FROM {} ORDER BY 1").format(sql.Identifier(env.schema, t)))
            for t in tables
        ]
        return sorted(rows, key=str)

    assert contents(result["tables"]) == contents(expected["tables"])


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


ASKS = {"problem": "coordinate_system"}


def test_shapefile_without_prj_fails(env: Env) -> None:
    upload_id, job_id = env.upload("roads_noprj.zip")
    with pytest.raises(IngestError):
        env.ingest(upload_id, job_id)
    assert_failed(env, upload_id, job_id, "This file doesn't say which coordinate system")
    assert env.job(job_id)["result"] == ASKS

    # karta-app's retry with a choice: the same job and file.
    env.q(
        "UPDATE karta.jobs SET status = 'queued', error = NULL, result = NULL WHERE id = %s", job_id
    )
    env.q("UPDATE karta.uploads SET status = 'uploaded', error = NULL WHERE id = %s", upload_id)
    result = env.ingest(upload_id, job_id, source_srid=4326)
    job = env.job(job_id)
    assert (job["status"], job["error"], job["result"]) == ("succeeded", None, result)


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
    assert env.job(job_id)["result"] is None


def test_upload_not_ready_fails(env: Env) -> None:
    upload_id, job_id = env.upload("points.geojson", status="pending")
    with pytest.raises(IngestError):
        env.ingest(upload_id, job_id)
    job = env.job(job_id)
    assert job["status"] == "failed"
    assert job["error"] == messages.UPLOAD_NOT_WAITING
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


def test_a_retry_gets_a_table_name_of_its_own(env: Env) -> None:
    upload_id, job_id = env.upload("districts.fgb")
    # First attempt: the queue stops the run (its timeout) while the row is running.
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
    assert second["tables"] == [vector_ingest.table_name("districts", f"{job_id}#2", 0)]
    assert re.fullmatch(r"districts_[0-9a-f]{12}", second["tables"][0])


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


def test_a_second_run_of_the_job_changes_nothing(env: Env) -> None:
    # The job was taken for lost and retried, and both of its runs start.
    upload_id, job_id = env.upload("points.geojson")
    env.q("UPDATE karta.jobs SET run_id = 'run-1' WHERE id = %s", job_id)
    seen: list[Any] = []

    def other_run_starts() -> bool:
        if not seen:
            before = env.upload_row(upload_id)
            seen.append(env.ingest(upload_id, job_id, run_id="run-2"))
            assert env.upload_row(upload_id) == before
        return False

    result = env.ingest(upload_id, job_id, run_id="run-1", stop=other_run_starts)
    assert seen == [{"status": "skipped"}]
    job = env.job(job_id)
    assert (job["status"], job["run_id"], job["attempts"]) == ("succeeded", "run-1", 1)
    assert env.upload_row(upload_id)["status"] == "done"
    assert env.tables_of(upload_id) == result["tables"]

    # And one that comes after the winner has finished.
    assert env.ingest(upload_id, job_id, run_id="run-2") == {"status": "skipped"}
    assert env.tables_of(upload_id) == result["tables"]


@pytest.mark.parametrize("ended", [True, False], ids=["after", "during"])
def test_an_old_attempt_leaves_the_new_ones_data(
    env: Env, monkeypatch: pytest.MonkeyPatch, ended: bool
) -> None:
    # The queue gave the run to another worker, and the first one was only asleep.
    upload_id, job_id = env.upload("points.geojson")
    env.q("UPDATE karta.jobs SET run_id = 'run-1' WHERE id = %s", job_id)
    old, new = overtaken(
        monkeypatch,
        vector_ingest._Ingest,
        "_complete",
        lambda: env.ingest(upload_id, job_id, run_id="run-1"),
        ended=ended,
    )
    assert old == {"status": "cancelled"}
    job = env.job(job_id)
    assert (job["status"], job["attempts"], job["error"]) == ("succeeded", 2, None)
    assert env.upload_row(upload_id)["status"] == "done"
    assert env.tables_of(upload_id) == new["tables"]
    assert [str(r["id"]) for r in layer_rows(env, upload_id)] == new["layer_ids"]


def test_a_table_an_old_attempt_still_writes_to_is_left_to_the_cleanup(env: Env) -> None:
    upload_id, job_id = env.upload("points.geojson")
    leftover = f"leftover_{secrets.token_hex(3)}"
    env.tables.add(leftover)
    ident = sql.Identifier(env.schema, leftover)
    with env.db.connect() as conn:
        conn.execute(sql.SQL("CREATE TABLE {} (id int)").format(ident))
        comment = sql.Literal(vector_ingest.table_comment(upload_id, job_id))
        conn.execute(sql.SQL("COMMENT ON TABLE {} IS {}").format(ident, comment))
    with env.db.transaction() as writing:
        writing.execute(sql.SQL("INSERT INTO {} VALUES (1)").format(ident))
        result = env.ingest(upload_id, job_id)
    assert env.job(job_id)["status"] == "succeeded"
    assert leftover not in result["tables"]
    retired = env.q("SELECT job_id FROM karta.retired_tables WHERE table_name = %s", leftover)
    env.q("DELETE FROM karta.retired_tables WHERE table_name = %s", leftover)
    assert [str(r["job_id"]) for r in retired] == [job_id]


def losing_run(env: Env, upload_id: str, job_id: str, table: str) -> Any:
    """A run of the same job that has created the same table, about to clean up."""
    payload = VectorIngestJob(job_id=uuid.UUID(job_id), upload_id=uuid.UUID(upload_id))
    run = vector_ingest._Ingest(payload, env.deps())
    run.created.append(table)
    return run


def test_cleaning_up_keeps_a_table_a_layer_points_at(env: Env) -> None:
    upload_id, job_id = env.upload("points.geojson")
    [table] = env.ingest(upload_id, job_id)["tables"]
    losing_run(env, upload_id, job_id, table).discard()
    assert env.table_exists(table)
    # Without the layer it is only a leftover.
    env.q("DELETE FROM karta.layers WHERE upload_id = %s", upload_id)
    losing_run(env, upload_id, job_id, table).discard()
    assert not env.table_exists(table)


def test_cleaning_up_waits_for_a_run_that_is_registering_the_table(env: Env) -> None:
    upload_id, job_id = env.upload("points.geojson")
    [table] = env.ingest(upload_id, job_id)["tables"]
    env.q("DELETE FROM karta.layers WHERE upload_id = %s", upload_id)
    loser = losing_run(env, upload_id, job_id, table)
    winner = losing_run(env, upload_id, job_id, table)
    waiting = (
        "SELECT 1 FROM pg_locks WHERE NOT granted AND mode = 'AccessExclusiveLock' "
        "AND relation = to_regclass(%s)"
    )
    name = sql.Identifier(env.schema, table).as_string(env.admin)
    with ThreadPoolExecutor(1) as pool:
        with env.db.transaction() as conn:
            winner._hold_table(conn, table)
            conn.execute(
                "SELECT karta.register_layer('upload', %s, %s, 'geom', NULL, 'Race', "
                "%s::jsonb, %s)",
                (env.schema, table, json.dumps(load_starting_styles()), upload_id),
            )
            cleaning = pool.submit(loser.discard)  # sees no layer yet: not committed
            deadline = time.monotonic() + 5
            while env.one(waiting, name) is None:
                assert time.monotonic() < deadline, "the cleanup did not wait for the table"
                time.sleep(0.02)
        cleaning.result(timeout=10)
    assert env.table_exists(table)
    assert len(layer_rows(env, upload_id)) == 1


# --- Only plain tables become layers (D-223) -----------------------------------------------

# What another program with the worker's rights could have made of the table: {t} is
# the table, {o} another one, {f} a function or type.
NOT_PLAIN = {
    "a view": "ALTER TABLE {t} RENAME TO {o}; CREATE VIEW {t} AS SELECT * FROM {o}",
    "a trigger": (
        "CREATE FUNCTION {f}() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'; "
        "CREATE TRIGGER t BEFORE INSERT ON {t} FOR EACH ROW EXECUTE FUNCTION {f}()"
    ),
    "a rule": "CREATE RULE r AS ON DELETE TO {t} DO INSTEAD NOTHING",
    "a policy": "CREATE POLICY p ON {t} USING (true)",
    "row security": "ALTER TABLE {t} ENABLE ROW LEVEL SECURITY",
    "a child": "CREATE TABLE {o} () INHERITS ({t})",
    "a default": (
        "CREATE FUNCTION {f}() RETURNS text LANGUAGE sql AS 'SELECT NULL::text'; "
        "ALTER TABLE {t} ALTER COLUMN name SET DEFAULT {f}()"
    ),
    "a default of PostgreSQL's own that runs SQL": (
        "ALTER TABLE {t} ALTER COLUMN name "
        "SET DEFAULT query_to_xml('SELECT 1', true, true, '')::text"
    ),
    "a check": "ALTER TABLE {t} ADD CHECK (karta_fid > 0)",
    "an index on an expression": "CREATE INDEX ON {t} (lower(name))",
    "a type": "CREATE DOMAIN {f} AS text; ALTER TABLE {t} ALTER COLUMN name TYPE {f}",
}


@pytest.mark.parametrize("replace", [False, True], ids=["new", "replace"])
@pytest.mark.parametrize("kind", NOT_PLAIN)
def test_what_is_not_a_plain_table_becomes_no_layer(
    env: Env, monkeypatch: pytest.MonkeyPatch, kind: str, replace: bool
) -> None:
    layer = load_points(env, points(2)) if replace else None
    upload_id = env.upload_data(points(3), "sites.geojson")
    seen: dict[str, str] = {}
    hold = vector_ingest._Ingest._hold_table

    def changed_first(self: Any, conn: psycopg.Connection, table: str) -> None:
        # Another program with the worker's rights was at the table in the meantime.
        if not seen:
            for key, name in (("t", table), ("o", f"{table[:50]}_o"), ("f", f"{table[:50]}_f")):
                seen[key] = sql.Identifier(env.schema, name).as_string(env.admin)
            # The new name of a renamed table takes no schema.
            change = NOT_PLAIN[kind].replace("RENAME TO {o}", f'RENAME TO "{table[:50]}_o"')
            conn.execute(change.format(**seen))
        hold(self, conn, table)

    monkeypatch.setattr(vector_ingest._Ingest, "_hold_table", changed_first)
    with pytest.raises(IngestError):
        if layer:
            env.replace(str(layer["id"]), upload_id)
        else:
            job_id = env.new_job("vector_ingest", {"upload_id": upload_id}, upload_id=upload_id)
            env.ingest(upload_id, job_id)
    assert_failed(env, upload_id, env.jobs[-1], "could not be loaded safely")
    assert layer_rows(env, upload_id) == []
    if layer:
        assert env.layer(str(layer["id"]))["source_table"] == layer["source_table"]


def test_the_defaults_of_a_files_fields_are_plain(env: Env, tmp_path: Path) -> None:
    path = tmp_path / "defaults.gpkg"
    source = tmp_path / "sites.geojson"
    source.write_bytes(points(2))
    subprocess.run(  # noqa: S603
        ["ogr2ogr", "-f", "GPKG", str(path), str(source)],  # noqa: S607
        check=True,
    )
    with sqlite3.connect(path) as db:
        [name] = db.execute("SELECT table_name FROM gpkg_contents").fetchone()
        for column in (
            "a INTEGER DEFAULT 5",
            "b REAL DEFAULT -1.5",
            "c TEXT DEFAULT 'x''y'",
            "d TEXT(10) DEFAULT 'short'",
            "e DATETIME DEFAULT '2024-01-02T03:04:05Z'",
            "g MEDIUMINT DEFAULT 3",
        ):
            db.execute(f'ALTER TABLE "{name}" ADD COLUMN {column}')
    db.close()
    layer = load_points(env, path.read_bytes(), "defaults.gpkg")
    assert {"a", "b", "c", "d", "e", "g"} <= set(names(layer["attributes"]))


def test_a_boolean_field_with_a_default_loads(env: Env, tmp_path: Path) -> None:
    path = tmp_path / "flags.gpkg"
    source = tmp_path / "sites.geojson"
    source.write_bytes(points(2))
    subprocess.run(  # noqa: S603
        ["ogr2ogr", "-f", "GPKG", str(path), str(source)],  # noqa: S607
        check=True,
    )
    with sqlite3.connect(path) as db:
        [name] = db.execute("SELECT table_name FROM gpkg_contents").fetchone()
        db.execute(f'ALTER TABLE "{name}" ADD COLUMN open BOOLEAN DEFAULT 1')
        db.execute(f'ALTER TABLE "{name}" ADD COLUMN shut BOOLEAN NOT NULL DEFAULT 0')
    db.close()
    layer = load_points(env, path.read_bytes(), "flags.gpkg")
    with env.db.connect() as conn:
        rows = conn.execute(
            sql.SQL("SELECT open, shut FROM {}").format(
                sql.Identifier(env.schema, layer["source_table"])
            )
        ).fetchall()
    assert [(row["open"], row["shut"]) for row in rows] == [(True, False)] * 2


# --- Styles from QGIS (D-282) ------------------------------------------------------------


def qgis_file(
    tmp_path: Path, styles: list[tuple[str, str | bytes, int, str]] | None, as_text: bool = True
) -> bytes:
    """A GeoPackage of two layers of points, with QGIS's table of styles when there are any:
    (layer, QML, whether it is the default, when it was saved). ``as_text``: also bytes that
    are no text are kept as one."""
    path = tmp_path / f"{secrets.token_hex(4)}.gpkg"
    source = tmp_path / "sites.geojson"
    source.write_bytes(geojson([({"Kind of": kind}, point(106.8, -6.2)) for kind in ("a", "é")]))
    for name in ("Trees", "Lamps"):
        subprocess.run(  # noqa: S603
            ["ogr2ogr", "-update", "-append", "-f", "GPKG", str(path), str(source), "-nln", name],  # noqa: S607
            check=True,
        )
    if styles is not None:
        with sqlite3.connect(path) as db:
            db.execute(
                "CREATE TABLE layer_styles (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, "
                "f_table_catalog TEXT, f_table_schema TEXT, f_table_name TEXT, "
                "f_geometry_column TEXT, styleName TEXT, styleQML TEXT, styleSLD TEXT, "
                "useAsDefault BOOLEAN, description TEXT, owner TEXT, ui TEXT, "
                "update_time DATETIME)"
            )
            db.execute(
                "INSERT INTO gpkg_contents (table_name, data_type, identifier) "
                "VALUES ('layer_styles', 'attributes', 'layer_styles')"
            )
            db.executemany(
                "INSERT INTO layer_styles (f_table_name, styleQML, useAsDefault, update_time) "
                "VALUES (?, ?, ?, ?)",
                styles,
            )
            if as_text:
                db.execute("UPDATE layer_styles SET styleQML = CAST(styleQML AS TEXT)")
        db.close()
    return path.read_bytes()


def qgis_style(*colors: str) -> str:
    """Points in a colour for each value of the field."""
    values = ("a", "é")
    return (
        "<!DOCTYPE qgis PUBLIC 'http://mrcc.com/qgis.dtd' 'SYSTEM'><qgis labelsEnabled=\"1\">"
        '<renderer-v2 type="categorizedSymbol" attr="Kind of"><categories>'
        + "".join(f'<category symbol="{at}" value="{v}"/>' for at, v in enumerate(values))
        + "</categories><symbols>"
        + "".join(
            f'<symbol type="marker" name="{at}"><layer class="SimpleMarker"><Option type="Map">'
            f'<Option name="color" value="{color}"/><Option name="size" value="2"/>'
            "</Option></layer></symbol>"
            for at, color in enumerate(colors)
        )
        + "</symbols></renderer-v2></qgis>"
    )


def style_specs(env: Env, layer_id: str) -> list[dict[str, Any]]:
    return [
        row["spec"]
        for row in env.q(
            "SELECT spec FROM karta.styles WHERE layer_id = %s ORDER BY name", layer_id
        )
    ]


GREEN = qgis_style("0,128,0,255", "1,2,3,255")


def test_a_geopackage_brings_its_styles(env: Env, tmp_path: Path) -> None:
    data = qgis_file(
        tmp_path,
        [
            ("Trees", qgis_style("9,9,9,255", "9,9,9,255"), 0, "2026-03-01"),
            ("Trees", GREEN, 1, "2026-01-01"),
            ("Lamps", "<qgis><broken", 0, "2026-01-01"),
            ("Gone", GREEN, 1, "2026-01-01"),
        ],
    )
    _upload, job_id, result = load_file(env, data, "site.gpkg")
    assert env.job(job_id)["result"] == result
    by_title = dict(zip(("Trees", "Lamps"), result["layer_ids"], strict=True))
    assert result["styles"] == [
        {"layer_id": by_title["Trees"], "title": "Trees", "copied": True, "notes": ["labels"]},
        {
            "layer_id": by_title["Lamps"],
            "title": "Lamps",
            "copied": False,
            "notes": ["unreadable"],
        },
    ]
    (spec,) = style_specs(env, by_title["Trees"])
    (column,) = set(names(env.layer(by_title["Trees"])["attributes"])) - {"karta_fid"}
    (drawing,) = spec["metadata"]["karta:editor"]["drawings"]
    assert drawing["categorized"]["attribute"] == column
    assert [c["value"] for c in drawing["categorized"]["categories"]] == ["a", "é"]
    assert spec["layers"][0]["paint"]["circle-color"][2:4] == ["a", "#008000"]
    assert style_specs(env, by_title["Lamps"]) == [load_starting_styles()["point"]]


@pytest.mark.parametrize("styles", [None, [], [("Gone", GREEN, 1, "2026-01-01")]])
def test_a_geopackage_without_styles_loads_as_before(
    env: Env, tmp_path: Path, styles: list[Any] | None
) -> None:
    _upload, _job, result = load_file(env, qgis_file(tmp_path, styles), "site.gpkg")
    assert set(result) == {"layer_ids", "tables"}
    for layer_id in result["layer_ids"]:
        assert style_specs(env, layer_id) == [load_starting_styles()["point"]]


@pytest.mark.parametrize(
    "bad", ["x" * 3_000_000, GREEN.encode("latin-1"), b"\x00\xff", GREEN.replace("Kind of", "gone")]
)
@pytest.mark.parametrize("as_text", [False, True])
def test_a_bad_style_stops_nothing(
    env: Env, tmp_path: Path, bad: str | bytes, as_text: bool
) -> None:
    styles = [("Trees", bad, 1, "2026-01-01"), ("Lamps", GREEN, 1, "2026-01-01")]
    data = qgis_file(tmp_path, styles, as_text)
    _upload, _job, result = load_file(env, data, "site.gpkg")
    assert len(result["layer_ids"]) == 2
    found = {style["title"]: style for style in result["styles"]}
    assert found["Lamps"]["copied"] is True
    if isinstance(bad, str) or not as_text:
        assert found["Trees"]["copied"] is False
        assert found["Trees"]["notes"][0] in ("unreadable", "field_missing")


@pytest.mark.parametrize("fault", ["reading", "translating"])
def test_a_fault_in_the_styles_is_no_fault_of_the_load(
    env: Env, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fault: str
) -> None:
    def fails(*_args: Any, **_kw: Any) -> Any:
        raise RuntimeError("not expected")

    if fault == "reading":
        monkeypatch.setattr(vector_ingest, "styles_args", fails)
    else:
        monkeypatch.setattr(vector_ingest.qgis_style, "translate", fails)
    data = qgis_file(tmp_path, [("Trees", GREEN, 1, "2026-01-01")])
    _upload, _job, result = load_file(env, data, "site.gpkg")
    assert len(result["layer_ids"]) == 2
    assert ("styles" in result) == (fault == "translating")
    for layer_id in result["layer_ids"]:
        assert style_specs(env, layer_id) == [load_starting_styles()["point"]]


def test_new_data_leaves_the_styles_alone(env: Env, tmp_path: Path) -> None:
    _upload, _job, result = load_file(env, qgis_file(tmp_path, None), "site.gpkg")
    layer_id = result["layer_ids"][0]
    before = style_specs(env, layer_id)
    data = qgis_file(tmp_path, [("Trees", GREEN, 1, "2026-01-01")])
    upload_id = env.upload_data(data, "site.gpkg")
    _job, replaced = env.replace(layer_id, upload_id, source_table="Trees")
    assert "styles" not in replaced
    assert style_specs(env, layer_id) == before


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


# --- Re-ingest (D-116 to D-118) ------------------------------------------------------------


def geojson(features: list[tuple[dict[str, Any], dict[str, Any]]]) -> bytes:
    """A FeatureCollection from (properties, geometry) pairs."""
    return json.dumps(
        {
            "type": "FeatureCollection",
            "features": [{"type": "Feature", "properties": p, "geometry": g} for p, g in features],
        }
    ).encode()


def point(lon: float, lat: float) -> dict[str, Any]:
    return {"type": "Point", "coordinates": [lon, lat]}


def points(n: int, **extra: Any) -> bytes:
    """n points with name, district, observed (a date) and any extra properties."""
    base = {"district": "North", "observed": "2024-05-01"}
    return geojson(
        [
            ({"name": f"P{i}", **base, **extra}, point(106.8 + i / 100, -6.2 + i / 100))
            for i in range(n)
        ]
    )


def load_points(env: Env, data: bytes, filename: str = "sites.geojson") -> dict[str, Any]:
    """A new layer from GeoJSON bytes; returns its row."""
    upload_id = env.upload_data(data, filename)
    job_id = env.new_job("vector_ingest", {"upload_id": upload_id}, upload_id=upload_id)
    result = env.ingest(upload_id, job_id)
    return env.layer(result["layer_ids"][0])


@pytest.mark.parametrize("before", [2, 70_000])
def test_a_field_with_numbers_and_text_becomes_text(env: Env, before: int) -> None:
    """GDAL calls it JSON, and PostgreSQL refuses the text. With many rows before it, the
    first of them are in the table already."""
    codes: list[Any] = [110000] * before + ["100000_JD"]
    rows = [({"code": code}, point(106.8, -6.2)) for code in codes]
    layer = load_points(env, geojson(rows), "china.geojson")
    found = env.q(
        sql.SQL("SELECT code, count(*) AS n FROM {} GROUP BY code ORDER BY n").format(
            sql.Identifier(layer["source_schema"], layer["source_table"])
        )
    )
    assert [(r["code"], r["n"]) for r in found] == [("100000_JD", 1), ("110000", before)]


def test_a_field_with_json_stays_json(env: Env) -> None:
    layer = load_points(env, geojson([({"tags": {"a": 1}}, point(106.8, -6.2))]))
    (row,) = env.q(
        sql.SQL("SELECT tags FROM {}").format(
            sql.Identifier(layer["source_schema"], layer["source_table"])
        )
    )
    assert row["tags"] == {"a": 1}


def notifications(conn: psycopg.Connection) -> list[dict[str, Any]]:
    return [json.loads(n.payload) for n in conn.notifies(timeout=1.0, stop_after=50)]


def names(attributes: list[dict[str, Any]]) -> list[str]:
    return [a["name"] for a in attributes]


def test_replace_with_the_same_columns(env: Env) -> None:
    before = load_points(env, points(3))
    layer_id, old_table = str(before["id"]), before["source_table"]
    upload_id = env.upload_data(points(5), "sites v2.geojson")
    listener = listen(env)
    try:
        job_id, result = env.replace(layer_id, upload_id)
        notified = notifications(listener)
    finally:
        listener.close()

    (table,) = result["tables"]
    assert table != old_table and table.startswith("sites_v2_")
    assert result == {
        "layer_ids": [layer_id],
        "tables": [table],
        "replaced_table": old_table,
        "columns_added": [],
        "columns_removed": [],
        "features_before": 3,
        "features_after": 5,
        "removed_permissions": [],
        "reset": [],
        "style_warnings": [],
        "attachments_removed": 0,
        "rebuild_job_id": None,
    }
    job = env.job(job_id)
    assert (job["status"], job["result"], str(job["layer_id"])) == ("succeeded", result, layer_id)
    assert env.upload_row(upload_id)["status"] == "done"

    after = env.layer(layer_id)
    assert after["source_table"] == table
    assert str(after["upload_id"]) == upload_id
    assert after["revision"] == before["revision"] + 1
    assert (after["slug"], after["title"]) == (before["slug"], before["title"])
    assert after["default_style_id"] == before["default_style_id"]
    assert after["attributes"] == before["attributes"]
    assert after["geometry_type"] == "Point" and after["srid"] == 4326
    assert after["extent"] != before["extent"]  # five points reach further
    assert_table_shape(env, table, "Point", 4326)
    assert {"entity": "layer", "id": layer_id, "action": "update"} in notified

    # The old table stays until cleanup, recorded as retired.
    assert env.table_exists(old_table)
    retired = env.one(
        "SELECT * FROM karta.retired_tables WHERE schema_name = %s AND table_name = %s",
        env.schema,
        old_table,
    )
    assert retired is not None
    assert (str(retired["layer_id"]), str(retired["job_id"])) == (layer_id, job_id)


def test_a_kept_layer_no_longer_counts_after_a_replace(env: Env) -> None:
    """A made layer that was kept counts on whoever kept it, until a file takes its place
    (D-253). A replace that fails changes nothing."""
    layer = load_points(env, points(3))
    layer_id = str(layer["id"])
    kept = "SELECT bytes FROM karta.kept_layers WHERE layer_id = %s"
    user_id = str(uuid.uuid4())
    env.q(
        "INSERT INTO karta.users (id, name, email, role) "
        "VALUES (%s, 'K', %s, (enum_range(NULL::karta.user_role))[1])",
        user_id,
        f"{user_id}@example.org",
    )
    env.q(
        "INSERT INTO karta.kept_layers (layer_id, owner_id, bytes) VALUES (%s, %s, 5)",
        layer_id,
        user_id,
    )
    assert env.one(kept, layer_id) is not None
    area = {"type": "Polygon", "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 0]]]}
    upload_id = env.upload_data(geojson([({"name": "A"}, area)]), "a.geojson")
    with pytest.raises(IngestError):
        env.replace(layer_id, upload_id)
    assert env.one(kept, layer_id) is not None
    env.replace(layer_id, env.upload_data(points(5), "sites v2.geojson"))
    assert env.one(kept, layer_id) is None
    env.q("DELETE FROM karta.users WHERE id = %s", user_id)


def test_replace_with_an_added_column(env: Env) -> None:
    before = load_points(env, points(2))
    upload_id = env.upload_data(points(2, zone="A"), "sites.geojson")
    _job, result = env.replace(str(before["id"]), upload_id)
    assert (result["columns_added"], result["columns_removed"]) == (["zone"], [])
    after = env.layer(str(before["id"]))
    assert names(after["attributes"]) == [*names(before["attributes"]), "zone"]


def test_removed_columns_are_refused_then_allowed(env: Env) -> None:
    before = load_points(env, points(3))
    layer_id, old_table = str(before["id"]), before["source_table"]
    assert {"district", "observed"} <= set(names(before["attributes"]))
    # What depends on the columns: a row rule, the time attribute and a style.
    team_id = env.team()
    rule = {"attr": "district", "op": "eq", "value": "North"}
    permission = env.one(
        "INSERT INTO karta.permissions (team_id, layer_id, action, row_filter) "
        "VALUES (%s, %s, 'read', %s::jsonb) RETURNING id",
        team_id,
        layer_id,
        json.dumps(rule),
    )
    assert permission is not None
    permission_id = str(permission["id"])
    export = env.one(
        "INSERT INTO karta.permissions (team_id, layer_id, action) "
        "VALUES (%s, %s, 'export') RETURNING id",
        team_id,
        layer_id,
    )
    # Another team's rule still fits.
    other = env.one(
        "INSERT INTO karta.permissions (team_id, layer_id, action, row_filter) "
        "VALUES (%s, %s, 'read', %s::jsonb) RETURNING id",
        env.team(),
        layer_id,
        json.dumps({"attr": "name", "op": "eq", "value": "P1"}),
    )
    assert export is not None and other is not None
    env.q("UPDATE karta.layers SET time_attribute = 'observed' WHERE id = %s", layer_id)
    style = env.one(
        "INSERT INTO karta.styles (layer_id, name, spec) VALUES (%s, 'By district', %s::jsonb) "
        "RETURNING id",
        layer_id,
        json.dumps(
            {
                "layers": [{"type": "circle", "paint": {"circle-color": ["get", "district"]}}],
                "metadata": {"karta:editor": {"label": {"attribute": "name"}}},
            }
        ),
    )
    assert style is not None
    data = geojson([({"name": "Q"}, point(106.9, -6.3))])

    # Refused: the layer and its permissions stay; the new table goes.
    upload_id = env.upload_data(data, "slim.geojson")
    with pytest.raises(IngestError):
        env.replace(layer_id, upload_id)
    error = assert_failed(env, upload_id, env.jobs[-1])
    assert '"district", "observed"' in error
    assert "1 row rule no longer fits." in error
    assert 'The time attribute "observed" is gone.' in error
    assert error.endswith(vector_ingest.REPLACE_HINT)
    layer = env.layer(layer_id)
    assert (layer["source_table"], layer["revision"]) == (old_table, before["revision"])
    assert layer["time_attribute"] == "observed"
    assert env.one("SELECT id FROM karta.permissions WHERE id = %s", permission_id) is not None
    assert (
        env.one("SELECT 1 AS x FROM karta.retired_tables WHERE table_name = %s", old_table) is None
    )

    # Allowed: the permission goes, the time attribute resets, the style is a warning.
    upload_id = env.upload_data(data, "slim.geojson")
    listener = listen(env)
    try:
        _job, result = env.replace(layer_id, upload_id, allow=True)
        notified = notifications(listener)
    finally:
        listener.close()
    assert result["removed_permissions"] == [
        {"id": permission_id, "team_id": team_id, "action": "read"}
    ]
    assert result["reset"] == ["time_attribute"]
    assert result["columns_removed"] == ["district", "observed"]
    assert result["style_warnings"] == [
        {"style_id": str(style["id"]), "style_name": "By district", "columns": ["district"]}
    ]
    assert env.one("SELECT id FROM karta.permissions WHERE id = %s", permission_id) is None
    # Its export goes with its read, so a later read can't bring it back (D-168).
    assert env.one("SELECT id FROM karta.permissions WHERE id = %s", str(export["id"])) is None
    assert env.one("SELECT id FROM karta.permissions WHERE id = %s", str(other["id"])) is not None
    layer = env.layer(layer_id)
    assert layer["time_attribute"] is None
    assert layer["revision"] == before["revision"] + 1
    assert {"entity": "permission", "id": permission_id, "action": "delete"} in notified


def team_permissions(env: Env, layer_id: str) -> list[tuple[str, str, Any]]:
    rows = env.q(
        "SELECT team_id, action::text AS action, row_filter FROM karta.permissions "
        "WHERE layer_id = %s ORDER BY action",
        layer_id,
    )
    return [(str(r["team_id"]), r["action"], r["row_filter"]) for r in rows]


def test_the_uploads_team_gets_every_new_layer(env: Env) -> None:
    team_id = env.team()
    env.team()  # another team gets nothing
    upload_id, job_id = env.upload("two_layers.gpkg")
    result = env.ingest(upload_id, job_id, team_id=team_id)
    assert len(result["layer_ids"]) == 2
    assert "team_gone" not in result
    for layer_id in result["layer_ids"]:
        given = team_permissions(env, layer_id)
        assert sorted(a for _, a, _ in given) == ["export", "manage", "read", "write"]
        assert {(t, f) for t, _, f in given} == {(team_id, None)}


def test_without_a_team_the_layers_are_for_admins(env: Env) -> None:
    upload_id, job_id = env.upload("points.geojson")
    result = env.ingest(upload_id, job_id)
    assert "team_gone" not in result
    assert team_permissions(env, result["layer_ids"][0]) == []


def test_a_team_deleted_before_the_end(env: Env) -> None:
    upload_id, job_id = env.upload("points.geojson")
    result = env.ingest(upload_id, job_id, team_id=str(uuid.uuid4()))
    assert result["team_gone"] is True
    assert team_permissions(env, result["layer_ids"][0]) == []
    assert env.job(job_id)["result"]["team_gone"] is True
    assert env.upload_row(upload_id)["status"] == "done"


def test_a_team_deleted_during_the_last_transaction(env: Env) -> None:
    """The insert waits for the deletion, then the layer stays, without the team."""
    team_id = env.team()
    upload_id, job_id = env.upload("points.geojson")
    waiting = (
        "SELECT 1 AS x FROM pg_stat_activity WHERE datname = current_database() "
        "AND wait_event_type = 'Lock' AND query ILIKE '%%karta.permissions%%'"
    )
    dsn = env.admin.info.dsn + _password(env)
    with psycopg.connect(dsn) as deleting, ThreadPoolExecutor(1) as pool:
        deleting.execute("DELETE FROM karta.teams WHERE id = %s", (team_id,))
        run = pool.submit(env.ingest, upload_id, job_id, team_id=team_id)
        try:
            until = time.monotonic() + 30
            while env.one(waiting) is None and not run.done():
                assert time.monotonic() < until
                time.sleep(0.02)
            assert not run.done()
        finally:
            deleting.commit()
        result = run.result(30)
    assert result["team_gone"] is True
    assert team_permissions(env, result["layer_ids"][0]) == []
    row = env.upload_row(upload_id)
    assert row["status"] == "done"


def test_a_replace_that_must_keep_row_rules(env: Env) -> None:
    """A publisher's replace never removes a row rule, whatever it allows (D-169)."""
    before = load_points(env, points(3))
    layer_id = str(before["id"])
    env.q("UPDATE karta.layers SET time_attribute = 'observed' WHERE id = %s", layer_id)
    data = geojson([({"name": "Q"}, point(106.9, -6.3))])
    team_id = env.team()
    env.q(
        "INSERT INTO karta.permissions (team_id, layer_id, action, row_filter) "
        "VALUES (%s, %s, 'read', %s::jsonb)",
        team_id,
        layer_id,
        json.dumps({"attr": "district", "op": "eq", "value": "North"}),
    )
    given = team_permissions(env, layer_id)
    for allow in (True, None):
        upload_id = env.upload_data(data, "slim.geojson")
        with pytest.raises(IngestError):
            env.replace(layer_id, upload_id, allow=allow, keep_row_rules=True)
        assert assert_failed(env, upload_id, env.jobs[-1]) == vector_ingest.ROW_RULES_KEPT
        assert env.layer(layer_id)["source_table"] == before["source_table"]
        assert team_permissions(env, layer_id) == given

    # What isn't a row rule may still be reset, and a rule that fits stays.
    env.q(
        "UPDATE karta.permissions SET row_filter = %s::jsonb WHERE layer_id = %s",
        json.dumps({"attr": "name", "op": "eq", "value": "Q"}),
        layer_id,
    )
    upload_id = env.upload_data(data, "slim.geojson")
    _job, result = env.replace(layer_id, upload_id, allow=True, keep_row_rules=True)
    assert (result["reset"], result["removed_permissions"]) == (["time_attribute"], [])
    assert len(team_permissions(env, layer_id)) == 1


def test_a_schedule_never_replaces_rows_with_none(env: Env, tmp_path: Path) -> None:
    """D-176. The planner's estimate is wrong on purpose: only the rows count."""
    full = points(2)
    (tmp_path / "full.geojson").write_bytes(full)
    # Still a table of points, so nothing else about it is wrong.
    subprocess.run(  # noqa: S603
        [
            *("ogr2ogr", "-f", "GPKG", "-nlt", "POINT", "-where", "1 = 0"),
            *(str(tmp_path / "empty.gpkg"), str(tmp_path / "full.geojson")),
        ],
        check=True,
        capture_output=True,
    )
    empty = (tmp_path / "empty.gpkg").read_bytes()
    before = load_points(env, full)
    layer_id = str(before["id"])
    env.q("UPDATE pg_class SET reltuples = 0 WHERE relname = %s", before["source_table"])

    upload_id = env.upload_data(empty, "stops.gpkg")
    with pytest.raises(IngestError):
        env.replace(layer_id, upload_id, refuse_empty=True)
    assert assert_failed(env, upload_id, env.jobs[-1]) == vector_ingest.EMPTY_REFUSED
    after = env.layer(layer_id)
    assert (after["source_table"], after["revision"]) == (
        before["source_table"],
        before["revision"],
    )

    # By hand it is what the person asked for, and no rows may follow no rows.
    env.replace(layer_id, env.upload_data(empty, "stops.gpkg"))
    env.replace(layer_id, env.upload_data(empty, "stops.gpkg"), refuse_empty=True)
    env.replace(layer_id, env.upload_data(full, "stops.geojson"), refuse_empty=True)


def attach(env: Env, layer: dict[str, Any], **columns: Any) -> str:
    """An attachment on the layer's feature 1, as karta-app records it."""
    values = {
        "id": str(uuid.uuid4()),
        "layer_id": layer["id"],
        "source_table": layer["source_table"],
        "id_column": "karta_fid",
        "feature_id": "1",
        "status": "processing",
        "filename": "a.pdf",
        "content_type": "application/pdf",
        "position": 0,
        "original_key": f"attachments/{layer['id']}/{uuid.uuid4()}/original",
        "size": 1,
        **columns,
    }
    env.q(
        f"INSERT INTO karta.attachments ({', '.join(values)}) "  # noqa: S608
        f"VALUES ({', '.join(['%s'] * len(values))})",
        *values.values(),
    )
    return str(values["id"])


def test_attachments_go_with_the_data_only_when_agreed(env: Env) -> None:
    before = load_points(env, points(3))
    layer_id = str(before["id"])
    user = env.one("SELECT id FROM karta.users LIMIT 1")
    created_by = str(user["id"]) if user else None
    try:
        live = [attach(env, before), attach(env, before, status="pending")]
        earlier = attach(env, before, deleted_at="2026-01-01T00:00:00Z")
        others = [
            attach(env, before, status="failed"),
            attach(env, before, source_table="an_older_one"),
            attach(env, before, id_column="district"),
            # Its upload's address ended, and nothing came.
            attach(env, before, status="pending", created_at="2026-01-01T00:00:00Z"),
        ]
        for agreed in (None, False):
            upload_id = env.upload_data(points(3), "sites.geojson")
            with pytest.raises(IngestError):
                env.replace(layer_id, upload_id, drop_attachments=agreed)
            message = assert_failed(env, upload_id, env.jobs[-1], "2 photos and files", "was kept")
            assert message == vector_ingest.attachments_message(2)
            assert env.layer(layer_id) == before
            assert env.one(
                "SELECT count(*) AS n FROM karta.attachments "
                "WHERE layer_id = %s AND deleted_at IS NULL",
                layer_id,
            ) == {"n": 6}

        env.q(
            "INSERT INTO karta.attachment_imports (layer_id, source_table, id_column, filename, "
            "status) VALUES (%s, %s, 'karta_fid', 'photos.zip', 'preview')",
            layer_id,
            before["source_table"],
        )
        # The same numbers come back in the new table, for other features.
        upload_id = env.upload_data(points(3), "sites.geojson")
        _job, result = env.replace(
            layer_id, upload_id, drop_attachments=True, created_by=created_by
        )
        assert result["attachments_removed"] == 2
        for attachment_id in [*live, *others]:
            row = env.one("SELECT * FROM karta.attachments WHERE id = %s", attachment_id)
            assert row is not None and row["deleted_at"] is not None
            assert (str(row["deleted_by"]) if row["deleted_by"] else None) == created_by
            assert row["source_table"] != env.layer(layer_id)["source_table"]
        row = env.one("SELECT deleted_at FROM karta.attachments WHERE id = %s", earlier)
        assert row is not None and row["deleted_at"].isoformat().startswith("2026-01-01")

        waited = env.one("SELECT * FROM karta.attachment_imports WHERE layer_id = %s", layer_id)
        assert waited is not None
        assert (waited["status"], waited["error"]) == ("failed", attachment_imports.REPLACED)

        # None that is live: nothing to agree to.
        after = env.layer(layer_id)
        attach(env, after, status="failed")
        attach(env, after, deleted_at="2026-01-01T00:00:00Z")
        upload_id = env.upload_data(points(3), "sites.geojson")
        _job, result = env.replace(layer_id, upload_id)
        assert result["attachments_removed"] == 0
    finally:
        env.q("DELETE FROM karta.attachments WHERE layer_id = %s", layer_id)


def test_a_geometry_family_change_is_refused(env: Env) -> None:
    before = load_points(env, points(2))
    line = {"type": "LineString", "coordinates": [[106.8, -6.2], [106.9, -6.3]]}
    upload_id = env.upload_data(geojson([({"name": "L"}, line)]), "lines.geojson")
    with pytest.raises(IngestError):
        env.replace(str(before["id"]), upload_id)
    error = assert_failed(env, upload_id, env.jobs[-1])
    assert error == (
        "The new data has line geometries; this layer draws points. Upload a file with point "
        "geometries, or add the file as a new layer."
    )
    after = env.layer(str(before["id"]))
    assert after["source_table"] == before["source_table"]
    assert after["revision"] == before["revision"]


def test_replace_from_a_file_with_several_tables(env: Env) -> None:
    upload_id, job_id = env.upload("two_layers.gpkg")
    env.ingest(upload_id, job_id)
    parks = next(r for r in layer_rows(env, upload_id) if r["geometry_type"] == "MultiPolygon")
    layer_id = str(parks["id"])

    # Without source_table: refused, naming the tables.
    other = env.upload_data((FIXTURES / "two_layers.gpkg").read_bytes(), "update.gpkg")
    with pytest.raises(IngestError):
        env.replace(layer_id, other)
    error = assert_failed(env, other, env.jobs[-1])
    assert error == "The file holds several tables (rivers, Parks Area). Choose the one to load."

    # A table the file does not hold.
    other = env.upload_data((FIXTURES / "two_layers.gpkg").read_bytes(), "update.gpkg")
    with pytest.raises(IngestError):
        env.replace(layer_id, other, source_table="lakes")
    assert_failed(env, other, env.jobs[-1], 'no table named "lakes"', "rivers, Parks Area")

    # Named, ignoring case.
    other = env.upload_data((FIXTURES / "two_layers.gpkg").read_bytes(), "update.gpkg")
    _job, result = env.replace(layer_id, other, source_table="parks area")
    (table,) = result["tables"]
    assert table.startswith("parks_area_")
    layer = env.layer(layer_id)
    assert layer["source_table"] == table and str(layer["upload_id"]) == other
    assert env.tables_of(other) == [table]  # only the chosen table was loaded


def publish(env: Env, layer_id: str, max_zoom: int = 9) -> str:
    """A (fake) build for the layer, made current, as a vector_tile_build would."""
    build_id = str(uuid.uuid4())
    env.q(
        "INSERT INTO karta.builds (id, layer_id, format, storage_key, size, min_zoom, max_zoom) "
        "VALUES (%s, %s, 'pmtiles', %s, 1, 0, %s)",
        build_id,
        layer_id,
        f"builds/{layer_id}/{build_id}.pmtiles",
        max_zoom,
    )
    env.q(
        "UPDATE karta.layers SET current_build_id = %s, mode = 'published' WHERE id = %s",
        build_id,
        layer_id,
    )
    return build_id


def test_replace_of_a_published_layer_records_and_enqueues_a_rebuild(env: Env) -> None:
    before = load_points(env, points(2))
    layer_id = str(before["id"])
    build_id = publish(env, layer_id, max_zoom=9)
    user = env.one("SELECT id FROM karta.users LIMIT 1")
    created_by = str(user["id"]) if user else None
    upload_id = env.upload_data(points(3), "sites.geojson")
    _job, result = env.replace(layer_id, upload_id, created_by=created_by)
    rebuild_id = result["rebuild_job_id"]
    assert rebuild_id is not None
    rebuild = env.job(rebuild_id)
    payload = {"job_id": rebuild_id, "layer_id": layer_id, "max_zoom": 9}
    assert (rebuild["type"], rebuild["status"]) == ("vector_tile_build", "queued")
    assert rebuild["payload"] == payload
    assert str(rebuild["layer_id"]) == layer_id
    assert (str(rebuild["created_by"]) if rebuild["created_by"] else None) == created_by
    run = env.one(
        "SELECT t.queue_name, t.task_type, t.payload, t.tags, t.concurrency_key, t.max_attempts, "
        "r.state FROM workhorse.task t JOIN workhorse.task_runtime r ON r.task_id = t.id "
        "WHERE t.id = %s::uuid",
        rebuild["run_id"],
    )
    assert run == {
        "queue_name": "heavy",
        "task_type": "vector_tile_build",
        "payload": payload,
        "tags": [f"person:{created_by or 'nobody'}"],
        "concurrency_key": f"layer:{layer_id}",
        "max_attempts": 3,
        "state": "ready",
    }
    # The current build keeps serving until the rebuild swaps in.
    layer = env.layer(layer_id)
    assert (layer["mode"], str(layer["current_build_id"])) == ("published", build_id)

    # A rebuild already queued is the rebuild: nothing new is recorded.
    upload_id = env.upload_data(points(4), "sites.geojson")
    _job, result = env.replace(layer_id, upload_id)
    assert result["rebuild_job_id"] == rebuild_id


def test_a_rebuild_that_cannot_be_added_undoes_the_replace(
    env: Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    before = load_points(env, points(2))
    layer_id = str(before["id"])
    publish(env, layer_id, max_zoom=9)

    def refused(*_: Any) -> str:
        raise RuntimeError("no")

    monkeypatch.setattr("karta_worker.rebuild.add_run", refused)
    with pytest.raises(IngestError):
        env.replace(layer_id, env.upload_data(points(5), "sites.geojson"))
    assert env.layer(layer_id)["source_table"] == before["source_table"]
    builds = "SELECT 1 FROM karta.jobs WHERE type = 'vector_tile_build' AND layer_id = %s"
    assert env.q(builds, layer_id) == []


def test_retired_table_is_dropped_by_cleanup_after_the_grace_period(env: Env) -> None:
    before = load_points(env, points(2))
    layer_id, old_table = str(before["id"]), before["source_table"]
    upload_id = env.upload_data(points(2), "sites.geojson")
    _job, result = env.replace(layer_id, upload_id)
    assert result["replaced_table"] == old_table

    # Within the grace period: stays.
    counts = cleanup.cleanup(env.db, env.storage, grace=timedelta(hours=1), only_layers=[layer_id])
    assert counts["dropped_tables"] == 0 and env.table_exists(old_table)

    # A retired table a layer points at again is never dropped.
    env.q(
        "INSERT INTO karta.retired_tables (schema_name, table_name, layer_id) VALUES (%s, %s, %s)",
        env.schema,
        result["tables"][0],
        layer_id,
    )
    try:
        counts = cleanup.cleanup(env.db, env.storage, grace=timedelta(0), only_layers=[layer_id])
    finally:
        env.q(
            "DELETE FROM karta.retired_tables WHERE schema_name = %s AND table_name = %s",
            env.schema,
            result["tables"][0],
        )
    assert counts["dropped_tables"] == 1
    assert not env.table_exists(old_table)
    assert env.table_exists(result["tables"][0])
    assert (
        env.one("SELECT 1 AS x FROM karta.retired_tables WHERE table_name = %s", old_table) is None
    )
    assert env.layer(layer_id)["source_table"] == result["tables"][0]


def test_replace_refuses_a_layer_that_is_not_an_uploaded_vector_layer(env: Env) -> None:
    upload_id = env.upload_data(points(1), "sites.geojson")
    with pytest.raises(IngestError):
        env.replace(str(uuid.uuid4()), upload_id)
    job = env.job(env.jobs[-1])
    assert (job["status"], job["error"]) == ("failed", "The layer no longer exists.")

    # A layer whose table is outside the data schema (a registered table, say).
    layer = load_points(env, points(1))
    env.q("UPDATE karta.layers SET source_type = 'postgis_table' WHERE id = %s", layer["id"])
    try:
        upload_id = env.upload_data(points(1), "sites.geojson")
        with pytest.raises(IngestError):
            env.replace(str(layer["id"]), upload_id)
    finally:
        env.q("UPDATE karta.layers SET source_type = 'upload' WHERE id = %s", layer["id"])
    job = env.job(env.jobs[-1])
    assert job["error"] == "Only an uploaded vector layer can have its data replaced."
    assert env.layer(str(layer["id"]))["source_table"] == layer["source_table"]


# --- CSV and KML (D-119) -------------------------------------------------------------------


def load_file(
    env: Env, data: bytes, filename: str, source_srid: int | None = None
) -> tuple[str, str, dict[str, Any]]:
    """A new upload of bytes, ingested. Returns (upload id, job id, result)."""
    upload_id = env.upload_data(data, filename)
    payload: dict[str, Any] = {"upload_id": upload_id}
    if source_srid is not None:
        payload["source_srid"] = source_srid
    job_id = env.new_job("vector_ingest", payload, upload_id=upload_id)
    return upload_id, job_id, env.ingest(upload_id, job_id, source_srid=source_srid)


def load_fails(
    env: Env, data: bytes, filename: str, source_srid: int | None = None
) -> tuple[str, str]:
    upload_id = env.upload_data(data, filename)
    job_id = env.new_job("vector_ingest", {"upload_id": upload_id}, upload_id=upload_id)
    with pytest.raises(IngestError):
        env.ingest(upload_id, job_id, source_srid=source_srid)
    return upload_id, job_id


def rows(env: Env, table: str, columns: str = "*") -> list[dict[str, Any]]:
    return env.q(
        sql.SQL("SELECT {} FROM {} ORDER BY karta_fid").format(
            sql.SQL(columns), sql.Identifier(env.schema, table)
        )
    )


def column_names(env: Env, table: str) -> list[str]:
    return [
        r["attname"]
        for r in env.q(
            "SELECT attname FROM pg_attribute WHERE attrelid = to_regclass(%s) AND attnum > 0 "
            "AND NOT attisdropped ORDER BY attnum",
            sql.Identifier(env.schema, table).as_string(env.admin),
        )
    ]


SITES_CSV = (
    "\ufeffname;Latitude;LONGITUDE;visitors;opened\n"
    "Monas;-6,1754;106,8272;1200;1975-07-12\n"
    "Kota Tua;-6,1352;106,8133;800;\n"
    "Café Batavia;-6,1345;106,8130;;2001-01-01\n"
).encode()


def test_csv_with_lat_lon(env: Env) -> None:
    upload_id, job_id, result = load_file(env, SITES_CSV, "Jakarta sites.csv")
    (table,) = result["tables"]
    assert table.startswith("jakarta_sites_")
    assert result == {"layer_ids": result["layer_ids"], "tables": [table], "skipped_features": 0}
    assert env.job(job_id)["result"] == result
    assert_table_shape(env, table, "Point", 4326)
    # The coordinate columns are not kept; types are detected; empty text is null.
    assert column_names(env, table) == ["karta_fid", "name", "visitors", "opened", "geom"]
    got = rows(env, table, "name, visitors, opened::text, ST_X(geom) AS x, ST_Y(geom) AS y")
    assert got[0] == {
        "name": "Monas",
        "visitors": 1200,
        "opened": "1975-07-12",
        "x": 106.8272,
        "y": -6.1754,
    }
    assert got[1]["opened"] is None and got[2]["visitors"] is None
    assert got[2]["name"] == "Café Batavia"
    (layer,) = layer_rows(env, upload_id)
    assert layer["title"] == "Jakarta sites"
    assert layer["style"] == load_starting_styles()["point"]


XY_3857 = b"name,x,y\nMonas,11891853.4,-692226.3\nKota Tua,11890309.0,-687668.2\n"


def test_csv_with_x_y_in_a_chosen_coordinate_system(env: Env) -> None:
    _upload, _job, result = load_file(env, XY_3857, "sites_xy.csv", source_srid=3857)
    (table,) = result["tables"]
    assert_table_shape(env, table, "Point", 3857)
    (first, _second) = rows(env, table, "ST_X(geom) AS x, ST_Y(geom) AS y")
    assert first == {"x": 11891853.4, "y": -692226.3}


def test_csv_with_projected_coordinates_and_the_default_is_refused(env: Env) -> None:
    upload_id, job_id = load_fails(env, XY_3857, "sites_xy.csv")
    error = assert_failed(env, upload_id, job_id)
    assert error == vector_ingest.NOT_DEGREES
    assert env.job(job_id)["result"] == ASKS


def test_csv_with_an_srid_postgis_does_not_know(env: Env) -> None:
    upload_id, job_id = load_fails(env, XY_3857, "sites_xy.csv", source_srid=999999)
    error = assert_failed(env, upload_id, job_id)
    assert error == "PostGIS does not know the coordinate system with SRID 999999."


# --- The coordinate system a person chose (D-281) ------------------------------------------


def places(*spots: tuple[float, float], crs: str | None = None) -> bytes:
    """A GeoJSON file, with the old ``crs`` member when ``crs`` is given."""
    data: dict[str, Any] = {"type": "FeatureCollection"}
    if crs is not None:
        data["crs"] = {"type": "name", "properties": {"name": crs}}
    data["features"] = [
        {
            "type": "Feature",
            "properties": {"n": n},
            "geometry": {"type": "Point", "coordinates": place},
        }
        for n, place in enumerate(spots)
    ]
    return json.dumps(data).encode()


def made(data: bytes, *steps: tuple[str, ...]) -> bytes:
    """What ogr2ogr makes of a GeoJSON file, step by step in one file ``out.*``; a Shapefile
    as a zip of all there are, without their .prj."""
    with tempfile.TemporaryDirectory() as tmp:
        source = Path(tmp) / "in.geojson"
        source.write_bytes(data)
        for name, *args in steps:
            subprocess.run(  # noqa: S603
                ["ogr2ogr", *args, str(Path(tmp) / name), str(source)],  # noqa: S607
                check=True,
                capture_output=True,
            )
        shapes = [p for p in Path(tmp).iterdir() if p.suffix in {".shp", ".shx", ".dbf"}]
        if not shapes:
            return (Path(tmp) / steps[0][0]).read_bytes()
        out = io.BytesIO()
        with zipfile.ZipFile(out, "w") as z:
            for path in shapes:
                z.write(path, path.name)
        return out.getvalue()


UTM = ((702000.0, 9317000.0), (703000.0, 9318000.0))
NO_SYSTEM = ("-a_srs", "None")


def check_utm(env: Env, result: dict[str, Any], layers: int = 1) -> None:
    """Every table is in UTM 48S with the file's own numbers, and lies near Jakarta."""
    assert len(result["tables"]) == layers
    for table, layer_id in zip(result["tables"], result["layer_ids"], strict=True):
        assert_table_shape(env, table, "Point", 32748)
        (first, _) = rows(env, table, "ST_X(geom) AS x, ST_Y(geom) AS y")
        assert (first["x"], first["y"]) == UTM[0]
        west, south, _east, _north = env.layer(layer_id)["extent"]
        assert 106 < west < 107.5 and -7 < south < -6


def test_geojson_in_metres_asks_for_its_system(env: Env) -> None:
    upload_id, job_id = load_fails(env, places(*UTM), "metres.geojson")
    assert assert_failed(env, upload_id, job_id) == vector_ingest.NOT_DEGREES
    assert env.job(job_id)["result"] == ASKS
    # A system in degrees doesn't help, and a right one does.
    _upload, job_id = load_fails(env, places(*UTM), "metres.geojson", source_srid=4258)
    assert env.job(job_id)["result"] == ASKS
    _upload, _job, result = load_file(env, places(*UTM), "metres.geojson", source_srid=32748)
    check_utm(env, result)


def test_geojson_with_a_crs_member(env: Env) -> None:
    named = places(*UTM, crs="urn:ogc:def:crs:EPSG::32748")
    _upload, _job, result = load_file(env, named, "named.geojson")
    check_utm(env, result)
    wrong = places(*UTM, crs="urn:ogc:def:crs:EPSG::32749")
    _upload, _job, result = load_file(env, wrong, "wrong.geojson", source_srid=32748)
    check_utm(env, result)


def test_geopackage_with_one_layer_without_a_system(env: Env) -> None:
    data = made(
        places(*UTM),
        ("out.gpkg", "-nln", "good", "-a_srs", "EPSG:32749"),
        ("out.gpkg", "-update", "-nln", "bare", *NO_SYSTEM),
    )
    upload_id, job_id = load_fails(env, data, "two.gpkg")
    assert_failed(env, upload_id, job_id, 'Layer "bare" doesn\'t say')
    assert env.job(job_id)["result"] == ASKS
    _upload, _job, result = load_file(env, data, "two.gpkg", source_srid=32748)
    check_utm(env, result, layers=2)


def test_geopackage_of_an_undefined_system(env: Env) -> None:
    data = made(places(*UTM), ("out.gpkg", *NO_SYSTEM, "-lco", "SRID=0"))
    upload_id, job_id = load_fails(env, data, "undefined.gpkg")
    assert_failed(env, upload_id, job_id, "This file doesn't say")
    _upload, _job, result = load_file(env, data, "undefined.gpkg", source_srid=32748)
    check_utm(env, result)


def test_zip_of_shapefiles_without_prj(env: Env) -> None:
    data = made(places(*UTM), ("north.shp", *NO_SYSTEM), ("south.shp", *NO_SYSTEM))
    upload_id, job_id = load_fails(env, data, "both.zip")
    assert_failed(env, upload_id, job_id, 'Layer "north" doesn\'t say')
    _upload, _job, result = load_file(env, data, "both.zip", source_srid=32748)
    check_utm(env, result, layers=2)


@pytest.mark.parametrize("srid", [4258, 4674])
def test_a_chosen_system_in_degrees_keeps_longitude_first(env: Env, srid: int) -> None:
    """EPSG defines these with the latitude first; in a file, x is the longitude."""
    place = (10.5, 52.25)
    shapes = made(places(place), ("places.shp", *NO_SYSTEM))
    named = made(places(place), ("places.fgb",))
    for data, name in ((places(place), "p.geojson"), (shapes, "p.zip"), (named, "p.fgb")):
        _upload, _job, result = load_file(env, data, name, source_srid=srid)
        (table,) = result["tables"]
        assert_table_shape(env, table, "Point", srid)
        (row,) = rows(env, table, "ST_X(geom) AS x, ST_Y(geom) AS y")
        assert (row["x"], row["y"]) == place
        extent = env.layer(result["layer_ids"][0])["extent"]
        assert extent[:2] == pytest.approx(place, abs=0.01)


def test_a_system_that_postgis_does_not_know(env: Env) -> None:
    """One that somebody made, without a number. GDAL can't add it, and a choice replaces it."""
    data = geojson([({"n": i}, point(x, y)) for i, (x, y) in enumerate(UTM)])
    own = "+proj=laea +lat_0=-6 +lon_0=106 +datum=WGS84"
    upload_id = env.upload_data(made(data, ("out.gpkg", "-a_srs", own)), "own.gpkg")
    job_id = env.new_job("vector_ingest", {"upload_id": upload_id}, upload_id=upload_id)
    with pytest.raises(IngestError):
        env.ingest(upload_id, job_id)
    assert_failed(env, upload_id, job_id, "isn't one that PostGIS knows")
    assert env.job(job_id)["result"] == ASKS
    _upload, _job, result = load_file(
        env, made(data, ("out.gpkg", "-a_srs", own)), "own.gpkg", source_srid=32748
    )
    check_utm(env, result)


def test_a_chosen_system_that_the_coordinates_do_not_fit(env: Env) -> None:
    far = places((1e9, 1e9), (1.1e9, 1.1e9))
    upload_id, job_id = load_fails(env, far, "far.geojson", source_srid=32748)
    assert assert_failed(env, upload_id, job_id) == vector_ingest.NOT_ON_EARTH
    assert env.job(job_id)["result"] == ASKS


def test_kml_ignores_a_chosen_system(env: Env) -> None:
    _upload, _job, result = load_file(env, kml(), "Sites.kml", source_srid=32748)
    for layer_id in result["layer_ids"]:
        assert env.layer(layer_id)["srid"] == 4326


def test_replace_in_a_chosen_system(env: Env) -> None:
    _upload, _job, first = load_file(env, places((106.8, -6.2)), "p.geojson")
    layer_id = first["layer_ids"][0]
    data = made(places(*UTM), ("places.shp", *NO_SYSTEM))
    other = env.upload_data(data, "places.zip")
    with pytest.raises(IngestError):
        env.replace(layer_id, other)
    assert env.job(env.jobs[-1])["result"] == ASKS
    far = env.upload_data(places((1e9, 1e9), (1.1e9, 1.1e9)), "far.geojson")
    with pytest.raises(IngestError):
        env.replace(layer_id, far, source_srid=32748)
    assert_failed_replace(env, far, first["tables"][0], layer_id)
    _job, result = env.replace(layer_id, env.upload_data(data, "places.zip"), source_srid=32748)
    assert env.layer(layer_id)["srid"] == 32748
    assert_table_shape(env, result["tables"][0], "Point", 32748)


def assert_failed_replace(env: Env, upload_id: str, table: str, layer_id: str) -> None:
    """The layer keeps its data, and the person is asked for the system."""
    job = env.job(env.jobs[-1])
    assert (job["status"], job["result"]) == ("failed", ASKS)
    assert job["error"] == vector_ingest.NOT_ON_EARTH
    assert env.tables_of(upload_id) == []
    assert env.layer(layer_id)["source_table"] == table


def test_csv_with_wkt(env: Env) -> None:
    data = (
        b'id,WKT,kind\n1,"LINESTRING (106.8 -6.2, 106.9 -6.1)",road\n'
        b'2,"MULTILINESTRING ((106.7 -6.3, 106.75 -6.25))",road\n'
    )
    upload_id, _job, result = load_file(env, data, "roads.csv")
    (table,) = result["tables"]
    assert_table_shape(env, table, "MultiLineString", 4326)
    assert column_names(env, table) == ["karta_fid", "id", "kind", "geom"]
    assert result["skipped_features"] == 0
    (layer,) = layer_rows(env, upload_id)
    assert layer["geometry_type"] == "MultiLineString"
    assert layer["style"] == load_starting_styles()["line"]

    # WKT points stay points; mixed families stay a mixed layer.
    _upload, _job, result = load_file(env, b'wkt\n"POINT (106.8 -6.2)"\n', "spots.csv")
    assert_table_shape(env, result["tables"][0], "Point", 4326)
    data = b'wkt\n"POINT (106.8 -6.2)"\n"LINESTRING (106.8 -6.2, 106.9 -6.1)"\n'
    _upload, _job, result = load_file(env, data, "mixed.csv")
    assert_table_shape(env, result["tables"][0], "Geometry", 4326)


SQUARE = [[[106.8, -6.2], [106.9, -6.2], [106.9, -6.1], [106.8, -6.2]]]
SQUARE_Z = [[[*p, 5.0] for p in SQUARE[0]]]


@pytest.mark.parametrize(
    ("geometries", "type_"),
    [
        (
            [
                {"type": "Polygon", "coordinates": SQUARE},
                {"type": "MultiPolygon", "coordinates": [SQUARE]},
                None,
            ],
            "MultiPolygon",
        ),
        (
            [
                {"type": "LineString", "coordinates": SQUARE[0]},
                {"type": "MultiLineString", "coordinates": SQUARE},
            ],
            "MultiLineString",
        ),
        (
            [
                {"type": "Point", "coordinates": [106.8, -6.2]},
                {"type": "Polygon", "coordinates": SQUARE},
            ],
            "Geometry",
        ),
    ],
)
def test_single_and_multi_parts_are_one_kind(
    env: Env, geometries: list[dict[str, Any] | None], type_: str
) -> None:
    data = geojson([({"n": n}, g) for n, g in enumerate(geometries)])
    upload_id, _job, result = load_file(env, data, "parts.geojson")
    (table,) = result["tables"]
    assert_table_shape(env, table, type_, 4326)
    assert len(rows(env, table)) == len(geometries)
    (layer,) = layer_rows(env, upload_id)
    styles = {"MultiPolygon": "polygon", "MultiLineString": "line"}
    assert layer["style"] == load_starting_styles()[styles.get(type_, "geometry")]


def test_one_kind_keeps_its_heights(env: Env, tmp_path: Path) -> None:
    shapes = [("Polygon", SQUARE_Z), ("MultiPolygon", [SQUARE_Z])]
    (tmp_path / "in.geojson").write_bytes(
        geojson([({}, {"type": t, "coordinates": c}) for t, c in shapes])
    )
    made = tmp_path / "heights.gpkg"
    subprocess.run(  # noqa: S603
        ["ogr2ogr", str(made), str(tmp_path / "in.geojson"), "-nlt", "GEOMETRYZ"],  # noqa: S607
        check=True,
    )
    _upload, _job, result = load_file(env, made.read_bytes(), "heights.gpkg")
    assert_table_shape(env, result["tables"][0], "MultiPolygonZ", 4326)


def test_a_mixed_layer_takes_new_data_of_any_kind(env: Env) -> None:
    square = {"type": "Polygon", "coordinates": SQUARE}
    spot = {"type": "Point", "coordinates": [106.8, -6.2]}
    _upload, _job, first = load_file(env, geojson([({}, square), ({}, spot)]), "any.geojson")
    layer_id = first["layer_ids"][0]
    parts = {"type": "MultiPolygon", "coordinates": [SQUARE]}
    for shapes in ([square, parts], [square, spot]):
        other = env.upload_data(geojson([({}, g) for g in shapes]), "any.geojson")
        _job, result = env.replace(layer_id, other)
        assert_table_shape(env, result["tables"][0], "Geometry", 4326)


def test_csv_without_coordinate_columns_is_refused(env: Env) -> None:
    upload_id, job_id = load_fails(env, b"name,city\nMonas,Jakarta\n", "names.csv")
    error = assert_failed(env, upload_id, job_id)
    assert error == (
        'No coordinate columns were found in "names.csv". Name them lat and lon (or '
        "latitude/longitude, x/y, easting/northing), or put WKT geometries in a column named wkt."
    )


def test_csv_rows_without_coordinates_are_skipped_and_counted(env: Env) -> None:
    data = b"name,lat,lon\nA,-6.2,106.8\nB,,\nC,-6.1,106.9\nD,,\n"
    upload_id, job_id, result = load_file(env, data, "partial.csv")
    (table,) = result["tables"]
    assert result["skipped_features"] == 2
    assert [r["name"] for r in rows(env, table, "name")] == ["A", "C"]
    assert env.job(job_id)["result"]["skipped_features"] == 2
    assert env.upload_row(upload_id)["status"] == "done"


def test_csv_where_no_row_has_coordinates_is_refused(env: Env) -> None:
    upload_id, job_id = load_fails(env, b"name,lat,lon\nA,,\nB,,\n", "empty.csv")
    error = assert_failed(env, upload_id, job_id)
    assert error == vector_ingest.CSV_NO_ROWS


WESTERN = "name,Größe,lat,lon\nCafé “Zoë” 5 €,1,-6.13,106.81\nŽižkov,2,50.08,14.45\n"


def test_csv_in_windows_1252_is_loaded_and_says_so(
    env: Env, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    upload_id, job_id, result = load_file(env, WESTERN.encode("cp1252"), "Western sites.csv")
    (table,) = result["tables"]
    assert table.startswith("western_sites_")
    assert result["read_as"] == "windows-1252" and result["skipped_features"] == 0
    assert env.job(job_id)["result"]["read_as"] == "windows-1252"
    assert column_names(env, table) == ["karta_fid", "name", "größe", "geom"]
    assert [r["name"] for r in rows(env, table, "name")] == ["Café “Zoë” 5 €", "Žižkov"]
    assert env.upload_row(upload_id)["status"] == "done"
    (layer,) = layer_rows(env, upload_id)
    assert layer["title"] == "Western sites"
    # The UTF-8 copy is gone from the worker's disk.
    assert list(tmp_path.iterdir()) == []

    # Replacing the layer's data says it too.
    other = env.upload_data(WESTERN.encode("cp1252"), "Western sites.csv")
    _job, replaced = env.replace(result["layer_ids"][0], other)
    assert replaced["read_as"] == "windows-1252"
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize("encoding", ["utf-16", "utf-16-be", "utf-32"])
def test_csv_with_a_byte_order_mark_is_loaded(
    env: Env, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, encoding: str
) -> None:
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    text = WESTERN if encoding != "utf-16-be" else "\ufeff" + WESTERN
    _upload, _job, result = load_file(env, text.encode(encoding), "wide.csv")
    (table,) = result["tables"]
    assert "read_as" not in result  # the mark says what it is: nothing to warn about
    assert column_names(env, table) == ["karta_fid", "name", "größe", "geom"]
    assert [r["name"] for r in rows(env, table, "name")] == ["Café “Zoë” 5 €", "Žižkov"]
    assert list(tmp_path.iterdir()) == []


def test_the_copy_of_a_csv_goes_when_the_load_fails(
    env: Env, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    upload_id, job_id = load_fails(env, "name,city\nCafé,Jakarta\n".encode("cp1252"), "names.csv")
    error = assert_failed(env, upload_id, job_id)
    assert error.startswith('No coordinate columns were found in "names.csv".')
    assert str(tmp_path) not in error
    assert list(tmp_path.iterdir()) == []


def kml(network_link: str = "") -> bytes:
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>Trip</name>
{network_link}
<Folder><name>Sites</name>
<Placemark><name>Monas</name><description>The monument</description>
<ExtendedData><Data name="visitors"><value>1200</value></Data></ExtendedData>
<Point><coordinates>106.8272,-6.1754,30</coordinates></Point></Placemark>
<Placemark><name>Kota Tua</name><Point><coordinates>106.8133,-6.1352</coordinates></Point>
</Placemark>
</Folder>
<Folder><name>Routes</name>
<Placemark><name>Walk</name><LineString><coordinates>106.8272,-6.1754,0 106.8133,-6.1352,0
</coordinates></LineString></Placemark>
</Folder>
<Folder><name>Notes</name></Folder>
</Document></kml>
""".encode()


def check_two_folders(env: Env, upload_id: str, result: dict[str, Any]) -> None:
    assert len(result["tables"]) == 2  # the empty folder is skipped
    assert "skipped_features" not in result
    by_table = {r["source_table"]: r for r in layer_rows(env, upload_id)}
    sites = next(t for t in result["tables"] if t.startswith("sites_"))
    routes = next(t for t in result["tables"] if t.startswith("routes_"))
    assert (by_table[sites]["title"], by_table[routes]["title"]) == ("Sites", "Routes")
    assert_table_shape(env, sites, "Point", 4326)  # 2D (-dim XY), not promoted
    assert_table_shape(env, routes, "MultiLineString", 4326)
    assert column_names(env, sites)[:3] == ["karta_fid", "name", "description"]
    assert "visitors" not in column_names(env, sites)  # ExtendedData is not read
    assert [r["name"] for r in rows(env, sites, "name")] == ["Monas", "Kota Tua"]
    assert rows(env, sites, "ST_NDims(geom) AS d")[0] == {"d": 2}


def test_kml_with_two_folders(env: Env) -> None:
    upload_id, _job, result = load_file(env, kml(), "Trip.kml")
    check_two_folders(env, upload_id, result)


def kmz(members: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in members.items():
            z.writestr(name, data)
    return buffer.getvalue()


def test_kmz(env: Env) -> None:
    data = kmz({"doc.kml": kml(), "files/icon.png": b"\x89PNG", "files/other.kml": b"<kml/>"})
    upload_id, _job, result = load_file(env, data, "Trip.kmz")
    check_two_folders(env, upload_id, result)


def test_kmz_without_a_kml_document_is_refused(env: Env) -> None:
    data = kmz({"files/doc.kml": kml(), "a.txt": b"x"})
    upload_id, job_id = load_fails(env, data, "Trip.kmz")
    error = assert_failed(env, upload_id, job_id)
    assert error == "The KMZ file has no KML document (doc.kml) in it."


def test_kml_network_link_is_not_followed(env: Env) -> None:
    link = (
        "<NetworkLink><name>remote</name><Link>"
        "<href>http://10.255.255.1/remote.kml</href></Link></NetworkLink>"
    )
    upload_id, job_id, result = load_file(env, kml(link), "Linked.kml")
    check_two_folders(env, upload_id, result)
    assert env.job(job_id)["status"] == "succeeded"


def test_csv_replacing_a_csv_made_layer(env: Env) -> None:
    _upload, _job, first = load_file(env, SITES_CSV, "sites.csv")
    layer_id = first["layer_ids"][0]
    old_table = first["tables"][0]
    data = b"name;lat;lon;visitors;opened\nMonas;-6.1754;106.8272;1300;\nX;;;5;\nY;;;6;\n"
    other = env.upload_data(data, "sites v2.csv")
    _job, result = env.replace(layer_id, other)
    (table,) = result["tables"]
    assert result["replaced_table"] == old_table
    assert result["skipped_features"] == 2
    assert (result["features_before"], result["features_after"]) == (3, 1)
    assert (result["columns_added"], result["columns_removed"]) == ([], [])
    layer = env.layer(layer_id)
    assert layer["source_table"] == table and layer["srid"] == 4326

    # With a chosen coordinate system, from x/y.
    other = env.upload_data(XY_3857, "sites_xy.csv")
    _job, result = env.replace(layer_id, other, source_srid=3857, allow=True)
    assert result["skipped_features"] == 0
    assert env.layer(layer_id)["srid"] == 3857


# --- Editing grants at start (D-127) ------------------------------------------------------


def test_start_up_sweep_grants_editing_on_an_older_table(env: Env) -> None:
    if not env.one("SELECT 1 AS x FROM pg_roles WHERE rolname = 'karta_app'"):
        pytest.skip("role karta_app does not exist")
    table = f"older_{secrets.token_hex(4)}"
    env.tables.add(table)
    name = sql.Identifier(env.schema, table)
    # A table as the worker made it before D-127: owned by the worker, SELECT only.
    with env.db.transaction() as conn:
        conn.execute(
            sql.SQL("CREATE TABLE {} (karta_fid bigserial PRIMARY KEY, name text)").format(name)
        )
        conn.execute(sql.SQL("REVOKE ALL ON {} FROM karta_app").format(name))
        seq = conn.execute(
            "SELECT pg_get_serial_sequence(%s, 'karta_fid') AS seq", (name.as_string(conn),)
        ).fetchone()["seq"]
        conn.execute(sql.SQL("REVOKE ALL ON SEQUENCE {} FROM karta_app").format(sql.SQL(seq)))
        conn.execute(sql.SQL("GRANT SELECT ON {} TO karta_app").format(name))
    before = env.one(
        "SELECT has_table_privilege('karta_app', to_regclass(%s), 'INSERT') AS i, "
        "has_sequence_privilege('karta_app', %s, 'USAGE') AS u",
        name.as_string(env.admin),
        seq,
    )
    assert before == {"i": False, "u": False}

    grants.sweep_at_start(env.db)
    assert_editing_grants(env, table)
    grants.sweep_at_start(env.db)  # idempotent
    assert_editing_grants(env, table)
