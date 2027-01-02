"""vector_tile_build against PostgreSQL, ogr2ogr, tippecanoe and the object store.

Runs only when KARTA_TEST_INGEST=true and KARTA_TEST_STORAGE=true, with the
tools on PATH, which in practice means inside the worker container (see
AGENTS.md for the command). KARTA_TEST_ADMIN_DATABASE_URL is a superuser: the
test uses it to create its own schema and table (granting them to
``karta_worker`` as a database owner would), its layer and job rows, and to
check and remove them. The task runs as the worker's role, without the queue.
"""

from __future__ import annotations

import json
import os
import secrets
import shutil
import subprocess
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import psycopg
import pytest
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.rows import dict_row

from karta_job_types import VectorTileBuildJob
from karta_worker import pmtiles
from karta_worker.db import Database
from karta_worker.storage import Storage
from karta_worker.tasks import vector_tile_build as build
from karta_worker.tasks.vector_tile_build import BuildDeps, BuildError

pytestmark = [
    pytest.mark.skipif(
        os.environ.get("KARTA_TEST_INGEST", "").lower() != "true"
        or os.environ.get("KARTA_TEST_STORAGE", "").lower() != "true",
        reason="set KARTA_TEST_INGEST=true and KARTA_TEST_STORAGE=true to run the build tests",
    ),
    pytest.mark.skipif(
        shutil.which("ogr2ogr") is None or shutil.which("tippecanoe") is None,
        reason="ogr2ogr and tippecanoe not on PATH (run inside the worker image)",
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


class Env:
    def __init__(self) -> None:
        self.storage = Storage.from_env()
        self.db = Database.from_env()
        admin = conninfo_to_dict(os.environ["KARTA_TEST_ADMIN_DATABASE_URL"])
        admin["dbname"] = conninfo_to_dict(self.db.settings.url).get("dbname", "karta")
        self.admin = psycopg.connect(make_conninfo(**admin), autocommit=True, row_factory=dict_row)
        self.schema = f"karta_test_build_{secrets.token_hex(4)}"
        self.table = 'places "test"'
        self.ident = sql.Identifier(self.schema, self.table)
        self.layers: list[str] = []
        self.jobs: list[str] = []
        self.keys: list[str] = []
        self.teams: list[str] = []
        self.q(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(self.schema)))
        self.q(
            sql.SQL(
                "CREATE TABLE {} (id integer PRIMARY KEY, name text, price numeric(10,2), "
                'opened timestamptz, tags jsonb, "odd col" text, secret text, '
                "geom geometry(Point, 3857))"
            ).format(self.ident)
        )
        self.q(
            sql.SQL(
                "INSERT INTO {} VALUES "
                "(7, 'Seven', 12.5, '2024-05-01 12:00:00+02', '{{\"a\": 1}}', 'x y', 's', "
                "ST_Transform(ST_SetSRID(ST_MakePoint(10, 20), 4326), 3857)), "
                "(8, 'Eight', NULL, NULL, NULL, NULL, 's', "
                "ST_Transform(ST_SetSRID(ST_MakePoint(11, 21), 4326), 3857)), "
                "(9, 'No geometry', NULL, NULL, NULL, NULL, 's', NULL)"
            ).format(self.ident)
        )
        schema = sql.Identifier(self.schema)
        self.q(sql.SQL("GRANT USAGE ON SCHEMA {} TO karta_worker").format(schema))
        self.q(sql.SQL("GRANT SELECT ON {} TO karta_worker").format(self.ident))

    def q(self, query: Any, *params: Any) -> list[dict[str, Any]]:
        cur = self.admin.execute(query, params or None)
        return cur.fetchall() if cur.description else []

    def one(self, query: Any, *params: Any) -> dict[str, Any]:
        rows = self.q(query, *params)
        assert rows
        return rows[0]

    def layer(self, *, min_zoom: int = 0, max_zoom: int = 22, mode: str = "live") -> str:
        layer_id = str(uuid.uuid4())
        slug = f"test-build-{layer_id[:8]}"
        self.q(
            "INSERT INTO karta.layers (id, slug, kind, source_type, source_schema, source_table, "
            "geometry_column, geometry_type, srid, primary_key, attributes, title, min_zoom, "
            "max_zoom, mode, cache_max_age_seconds) VALUES (%s, %s, 'vector', 'postgis_table', "
            "%s, %s, 'geom', 'Point', 3857, 'id', %s::jsonb, %s, %s, %s, %s, %s)",
            layer_id,
            slug,
            self.schema,
            self.table,
            json.dumps(ATTRIBUTES),
            f"Test build {layer_id[:8]}",
            min_zoom,
            max_zoom,
            mode,
            3600 if mode == "cached" else None,
        )
        self.layers.append(layer_id)
        return layer_id

    def job(self, layer_id: str, max_zoom: int) -> VectorTileBuildJob:
        job_id = str(uuid.uuid4())
        payload = {"job_id": job_id, "layer_id": layer_id, "max_zoom": max_zoom}
        self.q(
            "INSERT INTO karta.jobs (id, type, status, payload, layer_id) "
            "VALUES (%s, 'vector_tile_build', 'queued', %s::jsonb, %s)",
            job_id,
            json.dumps(payload),
            layer_id,
        )
        self.jobs.append(job_id)
        return VectorTileBuildJob.model_validate(payload)

    def permission(self, layer_id: str, row_filter: dict[str, Any] | None) -> None:
        """A read permission for a new test team, with a row rule or for the whole layer."""
        team_id = str(uuid.uuid4())
        self.q(
            "INSERT INTO karta.teams (id, name) VALUES (%s, %s)",
            team_id,
            f"karta-test-build-{team_id[:8]}",
        )
        self.teams.append(team_id)
        self.q(
            "INSERT INTO karta.permissions (team_id, layer_id, action, row_filter) "
            "VALUES (%s, %s, 'read', %s::jsonb)",
            team_id,
            layer_id,
            None if row_filter is None else json.dumps(row_filter),
        )

    def run(self, payload: VectorTileBuildJob, **kw: Any) -> dict[str, Any]:
        result = build.run(payload, deps=BuildDeps(db=self.db, storage=self.storage), **kw)
        if "build_id" in result:
            self.keys.append(build.build_key(payload.layer_id, result["build_id"]))
        return result

    def close(self) -> None:
        if self.teams:
            self.q("DELETE FROM karta.permissions WHERE team_id = ANY(%s::uuid[])", self.teams)
        if self.layers:
            # Builds outlive their layer (D-081): unpoint and remove them first.
            self.q(
                "UPDATE karta.layers SET current_build_id = NULL, mode = 'live' "
                "WHERE id = ANY(%s::uuid[])",
                self.layers,
            )
            self.q("DELETE FROM karta.builds WHERE layer_id = ANY(%s::uuid[])", self.layers)
            self.q("DELETE FROM karta.layers WHERE id = ANY(%s::uuid[])", self.layers)
        if self.teams:
            self.q("DELETE FROM karta.teams WHERE id = ANY(%s::uuid[])", self.teams)
        if self.jobs:
            self.q("DELETE FROM karta.jobs WHERE id = ANY(%s::uuid[])", self.jobs)
        for key in self.keys:
            self.storage.delete(key)
        self.q(sql.SQL("DROP SCHEMA IF EXISTS {} CASCADE").format(sql.Identifier(self.schema)))
        self.admin.close()


@pytest.fixture
def env() -> Iterator[Env]:
    e = Env()
    try:
        yield e
    finally:
        e.close()


def _decode(path: Path, z: int, x: int, y: int) -> dict[str, Any]:
    out = subprocess.run(  # noqa: S603
        ["tippecanoe-decode", str(path), str(z), str(x), str(y)],  # noqa: S607
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    return json.loads(out)


def test_build_publishes_the_layer(env: Env, tmp_path: Path) -> None:
    layer_id = env.layer(min_zoom=1, mode="cached")
    revision = env.one("SELECT revision FROM karta.layers WHERE id = %s", layer_id)["revision"]
    payload = env.job(layer_id, 6)
    result = env.run(payload)

    build_id = result["build_id"]
    key = f"builds/{layer_id}/{build_id}.pmtiles"
    assert result["features"] == 2  # the row without geometry is left out
    assert (result["min_zoom"], result["max_zoom"]) == (1, 6)

    row = env.one("SELECT * FROM karta.builds WHERE id = %s", build_id)
    assert row["layer_id"] == uuid.UUID(layer_id)
    assert row["format"] == "pmtiles"
    assert row["storage_key"] == key
    assert row["job_id"] == payload.job_id
    [source] = env.q("SELECT source_table FROM karta.layers WHERE id = %s", layer_id)
    assert row["source_table"] == source["source_table"]
    assert row["superseded_at"] is None
    assert row["size"] == result["size"]
    assert row["bounds"] == pytest.approx([10, 20, 11, 21], abs=1e-4)

    layer = env.one("SELECT * FROM karta.layers WHERE id = %s", layer_id)
    assert layer["mode"] == "published"
    assert layer["current_build_id"] == uuid.UUID(build_id)
    assert layer["revision"] == revision  # no bump (D-078)

    job = env.one("SELECT * FROM karta.jobs WHERE id = %s", str(payload.job_id))
    assert job["status"] == "succeeded"
    assert job["result"] == result
    assert job["layer_id"] == uuid.UUID(layer_id)

    # The file: its header zooms match the row, and its tiles look like live tiles.
    local = tmp_path / "build.pmtiles"
    local.write_bytes(env.storage.get(key))
    assert len(local.read_bytes()) == row["size"]
    header = pmtiles.read(local)
    assert (header.min_zoom, header.max_zoom) == (row["min_zoom"], row["max_zoom"])
    assert header.tile_compression == "gzip"

    tile = _decode(local, 6, 33, 28)  # holds the point at (10, 20)
    [layer_fc] = tile["features"]
    assert layer_fc["properties"]["layer"] == layer["slug"]
    features = {f["id"]: f["properties"] for f in layer_fc["features"]}
    assert features[7] == {
        "name": "Seven",
        "price": "12.50",
        "opened": "2024-05-01 10:00:00+00",
        "tags": '{"a": 1}',
        "odd col": "x y",
    }

    # A rebuild supersedes the first build and moves the pointer.
    second = env.run(env.job(layer_id, 4))
    assert second["max_zoom"] == 4
    first = env.one("SELECT superseded_at FROM karta.builds WHERE id = %s", build_id)
    assert first["superseded_at"] is not None
    layer = env.one("SELECT * FROM karta.layers WHERE id = %s", layer_id)
    assert layer["current_build_id"] == uuid.UUID(second["build_id"])
    assert layer["mode"] == "published"
    assert env.storage.exists(key)  # the cleanup removes it after the grace period


def test_few_points_stay_at_every_zoom(env: Env, tmp_path: Path) -> None:
    """tippecanoe thins points below the maximum zoom by default; a small layer keeps its own."""
    layer_id = env.layer()
    env.q(
        sql.SQL(
            "INSERT INTO {} (id, name, geom) SELECT 100 + n, 'Point', "
            "ST_Transform(ST_SetSRID(ST_MakePoint(-150 + 10 * n, 40), 4326), 3857) "
            "FROM generate_series(1, 30) n"
        ).format(env.ident)
    )
    env.run(env.job(layer_id, 12))
    build = env.one("SELECT storage_key FROM karta.builds WHERE layer_id = %s", layer_id)
    local = tmp_path / "build.pmtiles"
    local.write_bytes(env.storage.get(build["storage_key"]))
    [layer_fc] = _decode(local, 0, 0, 0)["features"]
    ids = {f["id"] for f in layer_fc["features"]}
    assert ids == {7, 8, *range(101, 131)}


def test_unreadable_table(env: Env) -> None:
    layer_id = env.layer()
    env.q(sql.SQL("REVOKE SELECT ON {} FROM karta_worker").format(env.ident))
    payload = env.job(layer_id, 6)
    with pytest.raises(BuildError):
        env.run(payload)
    job = env.one("SELECT status, error FROM karta.jobs WHERE id = %s", str(payload.job_id))
    assert job["status"] == "failed"
    assert job["error"] == (
        f"The worker cannot read {env.schema}.{env.table}. "
        "The database owner must grant SELECT on it to karta_worker."
    )
    layer = env.one("SELECT mode, current_build_id FROM karta.layers WHERE id = %s", layer_id)
    assert (layer["mode"], layer["current_build_id"]) == ("live", None)
    assert not env.q("SELECT 1 FROM karta.builds WHERE layer_id = %s", layer_id)


def test_zoom_outside_the_layer_fails(env: Env) -> None:
    layer_id = env.layer(min_zoom=5, max_zoom=12)
    payload = env.job(layer_id, 13)
    with pytest.raises(BuildError):
        env.run(payload)
    job = env.one("SELECT error FROM karta.jobs WHERE id = %s", str(payload.job_id))
    assert job["error"] == "The maximum zoom must be between 5 and 12."


def test_cancel_after_upload_removes_the_file(env: Env) -> None:
    layer_id = env.layer()
    payload = env.job(layer_id, 3)
    keys_before = {o.key for o in env.storage.list(f"builds/{layer_id}/")}
    real_put = env.storage.put_file

    def put_then_cancel(*args: Any, **kwargs: Any) -> None:
        real_put(*args, **kwargs)
        env.q("UPDATE karta.jobs SET status = 'cancelled' WHERE id = %s", str(payload.job_id))

    env.storage.put_file = put_then_cancel  # type: ignore[method-assign]
    try:
        result = env.run(payload)
    finally:
        del env.storage.put_file
    assert result == {"status": "cancelled"}
    assert {o.key for o in env.storage.list(f"builds/{layer_id}/")} == keys_before
    layer = env.one("SELECT mode FROM karta.layers WHERE id = %s", layer_id)
    assert layer["mode"] == "live"


# A row rule in the language of packages/schemas/rules; the build never reads it.
ROW_RULE = {"attr": "name", "op": "eq", "value": "Seven"}


def _assert_row_rule_failure(env: Env, layer_id: str, payload: VectorTileBuildJob) -> None:
    job = env.one("SELECT status, error FROM karta.jobs WHERE id = %s", str(payload.job_id))
    assert (job["status"], job["error"]) == ("failed", build.ROW_RULES_MESSAGE)
    layer = env.one("SELECT mode, current_build_id FROM karta.layers WHERE id = %s", layer_id)
    assert (layer["mode"], layer["current_build_id"]) == ("live", None)
    assert not env.q("SELECT 1 FROM karta.builds WHERE layer_id = %s", layer_id)
    assert not list(env.storage.list(f"builds/{layer_id}/"))


def test_row_rule_fails_the_build(env: Env) -> None:
    layer_id = env.layer()
    env.permission(layer_id, ROW_RULE)
    payload = env.job(layer_id, 3)
    with pytest.raises(BuildError, match=r"^The layer has row rules"):
        env.run(payload)
    _assert_row_rule_failure(env, layer_id, payload)


def test_row_rule_added_during_the_build_fails_it_at_completion(env: Env) -> None:
    """The check in the completing transaction is the one that counts (D-086)."""
    layer_id = env.layer()
    payload = env.job(layer_id, 3)
    real_put = env.storage.put_file
    uploaded: list[str] = []

    def put_then_add_a_rule(key: str, *args: Any, **kwargs: Any) -> None:
        real_put(key, *args, **kwargs)
        uploaded.append(key)
        env.permission(layer_id, ROW_RULE)

    env.storage.put_file = put_then_add_a_rule  # type: ignore[method-assign]
    try:
        with pytest.raises(BuildError, match=r"^The layer has row rules"):
            env.run(payload)
    finally:
        del env.storage.put_file
    assert uploaded  # the file was uploaded, then deleted
    env.keys.extend(uploaded)  # in case the deletion failed
    _assert_row_rule_failure(env, layer_id, payload)


def test_a_build_names_the_table_it_read(env: Env) -> None:
    """Not the one a replace swapped in meanwhile: a number there is another feature (D-186)."""
    layer_id = env.layer()
    payload = env.job(layer_id, 3)
    [read] = env.q("SELECT source_table FROM karta.layers WHERE id = %s", layer_id)
    real_put = env.storage.put_file

    def put_then_replace(*args: Any, **kwargs: Any) -> None:
        real_put(*args, **kwargs)
        env.q("UPDATE karta.layers SET source_table = 'the_new_one' WHERE id = %s", layer_id)

    env.storage.put_file = put_then_replace  # type: ignore[method-assign]
    try:
        result = env.run(payload)
    finally:
        del env.storage.put_file
    row = env.one("SELECT source_table FROM karta.builds WHERE id = %s", result["build_id"])
    assert row["source_table"] == read["source_table"] != "the_new_one"


def test_whole_layer_permission_builds(env: Env) -> None:
    layer_id = env.layer()
    env.permission(layer_id, None)
    result = env.run(env.job(layer_id, 3))
    layer = env.one("SELECT mode, current_build_id FROM karta.layers WHERE id = %s", layer_id)
    assert layer["mode"] == "published"
    assert layer["current_build_id"] == uuid.UUID(result["build_id"])
