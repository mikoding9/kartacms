"""tile_cache_purge and tile_cache_sweep against PostgreSQL (D-076). No GDAL needed.

The DB tests run when KARTA_TEST_ADMIN_DATABASE_URL is set. They connect as
the ``karta_worker`` role when KARTA_WORKER_DB_PASSWORD is set (so the grants
are checked too), otherwise with the worker's usual settings. They create their
own layers, tiles and jobs rows with the admin connection and remove them
again; the sweep is limited to the test's layers, so no other tile is touched.
"""

from __future__ import annotations

import json
import os
import secrets
import uuid
from collections.abc import Iterator
from typing import Any

import psycopg
import pytest
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.rows import dict_row

from karta_job_types import TileCachePurgeJob
from karta_worker.db import Database, DbSettings
from karta_worker.tasks import tile_cache_purge as purge_task
from karta_worker.tasks.tile_cache_purge import PurgeError, sweep_crons

# --- Unit: the cron setting ---------------------------------------------------


def test_sweep_cron_default_and_off() -> None:
    assert sweep_crons({}) == ["*/15 * * * *"]
    assert sweep_crons({"KARTA_TILE_CACHE_SWEEP_CRON": "  "}) == ["*/15 * * * *"]
    assert sweep_crons({"KARTA_TILE_CACHE_SWEEP_CRON": "OFF"}) == []
    assert sweep_crons({"KARTA_TILE_CACHE_SWEEP_CRON": "0  3 * * *"}) == ["0 3 * * *"]
    with pytest.raises(ValueError, match="five-field"):
        sweep_crons({"KARTA_TILE_CACHE_SWEEP_CRON": "hourly"})


def test_scope_all_needs_layers() -> None:
    with pytest.raises(PurgeError):
        purge_task.purge(lambda: None, layer_ids=None, scope="all")


# --- Against PostgreSQL ---------------------------------------------------------

needs_db = pytest.mark.skipif(
    not os.environ.get("KARTA_TEST_ADMIN_DATABASE_URL"),
    reason="set KARTA_TEST_ADMIN_DATABASE_URL to run the PostgreSQL tests",
)


class Env:
    def __init__(self) -> None:
        admin = conninfo_to_dict(os.environ["KARTA_TEST_ADMIN_DATABASE_URL"])
        dbname = "karta"
        base_url = os.environ.get("KARTA_WORKER_DATABASE_URL") or os.environ.get(
            "KARTA_DATABASE_URL"
        )
        if base_url:
            dbname = conninfo_to_dict(base_url).get("dbname", dbname)
        admin["dbname"] = dbname
        self.admin = psycopg.connect(make_conninfo(**admin), autocommit=True, row_factory=dict_row)
        password = os.environ.get("KARTA_WORKER_DB_PASSWORD")
        if password:
            worker = {**admin, "user": "karta_worker", "password": password}
            self.db = Database(DbSettings(url=make_conninfo(**worker)))
        else:
            self.db = Database.from_env()
        self.layers: list[str] = []
        self.jobs: list[str] = []

    def q(self, query: str, *params: Any) -> list[dict[str, Any]]:
        cur = self.admin.execute(query, params)
        return cur.fetchall() if cur.description else []

    def layer(self, *, mode: str = "cached", max_age: int | None = 3600, revision: int = 3) -> str:
        layer_id = str(uuid.uuid4())
        suffix = secrets.token_hex(4)
        self.q(
            "INSERT INTO karta.layers (id, slug, kind, source_type, title, mode, revision, "
            "cache_max_age_seconds) VALUES (%s, %s, 'vector', 'upload', %s, %s, %s, %s)",
            layer_id,
            f"test-purge-{suffix}",
            f"Test purge {suffix}",
            mode,
            revision,
            max_age,
        )
        self.layers.append(layer_id)
        return layer_id

    def tiles(
        self, layer_id: str, revision: int, count: int, age_seconds: int = 0, z: int = 14
    ) -> None:
        self.q(
            "INSERT INTO karta.tile_cache (layer_id, revision, z, x, y, gzipped, etag, created_at) "
            "SELECT %s, %s, %s, i, 0, '\\x1a00'::bytea, '\"e\"', "
            "now() - make_interval(secs => %s) FROM generate_series(0, %s - 1) i",
            layer_id,
            revision,
            z,
            age_seconds,
            count,
        )

    def count(self, layer_id: str, revision: int | None = None) -> int:
        if revision is None:
            rows = self.q(
                "SELECT count(*)::int n FROM karta.tile_cache WHERE layer_id = %s", layer_id
            )
        else:
            rows = self.q(
                "SELECT count(*)::int n FROM karta.tile_cache "
                "WHERE layer_id = %s AND revision = %s",
                layer_id,
                revision,
            )
        return rows[0]["n"]

    def job(self, layer_id: str | None, scope: str | None = "stale") -> str:
        job_id = str(uuid.uuid4())
        payload: dict[str, Any] = {"job_id": job_id}
        if layer_id:
            payload["layer_id"] = layer_id
        if scope:
            payload["scope"] = scope
        self.q(
            "INSERT INTO karta.jobs (id, type, status, payload, layer_id) "
            "VALUES (%s, 'tile_cache_purge', 'queued', %s::jsonb, %s)",
            job_id,
            json.dumps(payload),
            layer_id,
        )
        self.jobs.append(job_id)
        return job_id

    def job_row(self, job_id: str) -> dict[str, Any]:
        return self.q("SELECT * FROM karta.jobs WHERE id = %s", job_id)[0]

    def run(self, job_id: str, **kwargs: Any) -> dict[str, Any]:
        payload = TileCachePurgeJob.model_validate(self.job_row(job_id)["payload"])
        return purge_task.run(payload, db=self.db, **kwargs)

    def close(self) -> None:
        ids = self.layers
        self.q("DELETE FROM karta.tile_cache WHERE layer_id = ANY(%s::uuid[])", ids)
        self.q("DELETE FROM karta.jobs WHERE id = ANY(%s::uuid[])", self.jobs)
        self.q("DELETE FROM karta.layers WHERE id = ANY(%s::uuid[])", ids)
        self.admin.close()


@pytest.fixture
def env() -> Iterator[Env]:
    e = Env()
    try:
        yield e
    finally:
        e.close()


@needs_db
def test_stale_deletes_old_revisions_and_expired_tiles(env: Env) -> None:
    layer = env.layer(revision=3, max_age=600)
    env.tiles(layer, 2, 4)  # old revision
    env.tiles(layer, 3, 3, age_seconds=700)  # expired
    env.q(
        "INSERT INTO karta.tile_cache (layer_id, revision, z, x, y, gzipped, etag) "
        "SELECT %s, 3, 15, i, 0, '\\x'::bytea, '\"e\"' FROM generate_series(0, 4) i",
        layer,
    )  # current and fresh (empty tiles included)
    job_id = env.job(layer)

    result = env.run(job_id)

    assert result == {"deleted": 7, "layers": 1}
    assert env.count(layer) == 5
    row = env.job_row(job_id)
    assert row["status"] == "succeeded"
    assert row["result"] == {"deleted": 7, "layers": 1}
    assert str(row["layer_id"]) == layer
    assert row["attempts"] == 1


@needs_db
def test_stale_only_touches_its_layer(env: Env) -> None:
    layer = env.layer(revision=2)
    other = env.layer(revision=2)
    env.tiles(layer, 1, 2)
    env.tiles(other, 1, 2)

    env.run(env.job(layer))

    assert env.count(layer) == 0
    assert env.count(other) == 2


@needs_db
def test_layer_not_cached_loses_every_tile(env: Env) -> None:
    layer = env.layer(mode="live", max_age=3600, revision=1)
    env.tiles(layer, 1, 3)
    job_id = env.job(layer)

    assert env.run(job_id) == {"deleted": 3, "layers": 1}
    assert env.count(layer) == 0


@needs_db
def test_deleted_layer_loses_every_tile(env: Env) -> None:
    layer = env.layer()
    env.tiles(layer, 3, 3)
    job_id = env.job(layer)
    env.q("DELETE FROM karta.layers WHERE id = %s", layer)  # the job's layer_id becomes null

    assert env.run(job_id) == {"deleted": 3, "layers": 1}
    assert env.count(layer) == 0
    row = env.job_row(job_id)
    assert row["status"] == "succeeded"
    assert row["layer_id"] is None


@needs_db
def test_scope_all_empties_the_layer(env: Env) -> None:
    layer = env.layer(revision=3)
    other = env.layer(revision=3)
    env.tiles(layer, 3, 4)
    env.tiles(other, 3, 2)

    assert env.run(env.job(layer, "all")) == {"deleted": 4, "layers": 1}
    assert env.count(layer) == 0
    assert env.count(other) == 2


@needs_db
def test_scope_all_without_layer_fails_the_job(env: Env) -> None:
    job_id = env.job(None, "all")
    with pytest.raises(PurgeError):
        env.run(job_id)
    row = env.job_row(job_id)
    assert row["status"] == "failed"
    assert "needs a layer" in row["error"]


@needs_db
def test_batches_until_a_short_batch(env: Env) -> None:
    layer = env.layer(revision=2)
    env.tiles(layer, 1, 7)
    env.tiles(layer, 2, 2)

    assert env.run(env.job(layer), batch_size=3) == {"deleted": 7, "layers": 1}
    assert env.count(layer, 1) == 0
    assert env.count(layer, 2) == 2


@needs_db
def test_stop_between_batches(env: Env) -> None:
    layer = env.layer(revision=2)
    env.tiles(layer, 1, 7)
    job_id = env.job(layer)

    # Hatchet stopped the run: the row is still running, so it is marked failed.
    result = env.run(job_id, batch_size=3, stop=lambda: True)

    assert result == {"status": "cancelled", "deleted": 3}
    assert env.count(layer) == 4
    row = env.job_row(job_id)
    assert row["status"] == "failed"
    assert "stopped" in row["error"]


@needs_db
def test_cancel_from_the_app_between_batches(env: Env) -> None:
    layer = env.layer(revision=2)
    env.tiles(layer, 1, 7)
    job_id = env.job(layer)

    def stop() -> bool:
        env.q("UPDATE karta.jobs SET status = 'cancelled' WHERE id = %s", job_id)
        return True

    result = env.run(job_id, batch_size=3, stop=stop)

    assert result["status"] == "cancelled"
    assert env.count(layer) == 4
    assert env.job_row(job_id)["status"] == "cancelled"


@needs_db
def test_cancelled_job_does_nothing(env: Env) -> None:
    layer = env.layer(revision=2)
    env.tiles(layer, 1, 2)
    job_id = env.job(layer)
    env.q("UPDATE karta.jobs SET status = 'cancelled' WHERE id = %s", job_id)

    assert env.run(job_id) == {"status": "skipped"}
    assert env.count(layer) == 2


@needs_db
def test_sweep_records_its_own_job(env: Env) -> None:
    cached = env.layer(revision=2, max_age=60)
    live = env.layer(mode="live", revision=1)
    gone = env.layer()
    env.tiles(cached, 1, 2)  # old revision
    env.tiles(cached, 2, 1, age_seconds=120)  # expired
    env.tiles(cached, 2, 3, z=15)  # kept
    env.tiles(live, 1, 2)
    env.tiles(gone, 3, 2)
    env.q("DELETE FROM karta.layers WHERE id = %s", gone)

    result = purge_task.run_sweep(
        hatchet_run_id="test-run", db=env.db, batch_size=2, only_layers=env.layers
    )
    env.jobs.append(result["job_id"])

    assert result["deleted"] == 7
    assert result["layers"] == 3
    assert env.count(cached) == 3
    assert env.count(live) == 0
    assert env.count(gone) == 0
    row = env.job_row(result["job_id"])
    assert row["type"] == "tile_cache_purge"
    assert row["status"] == "succeeded"
    assert row["layer_id"] is None
    assert row["payload"] == {"job_id": result["job_id"], "scope": "stale"}
    assert row["hatchet_run_id"] == "test-run"
    assert row["result"] == {"deleted": 7, "layers": 3}
    assert row["started_at"] is not None and row["finished_at"] is not None
