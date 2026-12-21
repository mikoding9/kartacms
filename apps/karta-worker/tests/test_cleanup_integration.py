"""cleanup against PostgreSQL and the object store (D-081).

Runs when KARTA_TEST_ADMIN_DATABASE_URL is set and KARTA_TEST_STORAGE=true, on
the host or in the worker container. The test makes its own layer, build rows
and files under ``builds/<its layer id>/``, runs the cleanup limited to that
layer (``only_layers``), and removes everything at the end.
"""

from __future__ import annotations

import os
import uuid
from collections.abc import Iterator
from datetime import timedelta
from typing import Any

import psycopg
import pytest
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.rows import dict_row

from karta_worker.db import Database, DbSettings
from karta_worker.storage import Storage
from karta_worker.tasks import cleanup
from karta_worker.tasks.vector_tile_build import build_key

pytestmark = [
    pytest.mark.skipif(
        not os.environ.get("KARTA_TEST_ADMIN_DATABASE_URL"),
        reason="set KARTA_TEST_ADMIN_DATABASE_URL to run the PostgreSQL tests",
    ),
    pytest.mark.skipif(
        os.environ.get("KARTA_TEST_STORAGE", "").lower() != "true",
        reason="set KARTA_TEST_STORAGE=true to run the storage tests",
    ),
]


class Env:
    def __init__(self) -> None:
        admin = conninfo_to_dict(os.environ["KARTA_TEST_ADMIN_DATABASE_URL"])
        base_url = os.environ.get("KARTA_WORKER_DATABASE_URL") or os.environ.get(
            "KARTA_DATABASE_URL"
        )
        admin["dbname"] = conninfo_to_dict(base_url).get("dbname", "karta") if base_url else "karta"
        self.admin = psycopg.connect(make_conninfo(**admin), autocommit=True, row_factory=dict_row)
        password = os.environ.get("KARTA_WORKER_DB_PASSWORD")
        if password:
            worker = {**admin, "user": "karta_worker", "password": password}
            self.db = Database(DbSettings(url=make_conninfo(**worker)))
        else:
            self.db = Database.from_env()
        self.storage = Storage.from_env()
        self.layer_id = str(uuid.uuid4())
        suffix = self.layer_id[:8]
        self.q(
            "INSERT INTO karta.layers (id, slug, kind, source_type, title) "
            "VALUES (%s, %s, 'vector', 'upload', %s)",
            self.layer_id,
            f"test-cleanup-{suffix}",
            f"Test cleanup {suffix}",
        )
        self.jobs: list[str] = []
        self.keys: list[str] = []

    def q(self, query: str, *params: Any) -> list[dict[str, Any]]:
        cur = self.admin.execute(query, params)
        return cur.fetchall() if cur.description else []

    def file(self, build_id: str | None = None, size: int = 100) -> tuple[str, str]:
        build_id = build_id or str(uuid.uuid4())
        key = build_key(self.layer_id, build_id)
        self.storage.put(key, b"x" * size, "application/vnd.pmtiles")
        self.keys.append(key)
        return build_id, key

    def build(self, *, superseded_ago: timedelta | None, size: int = 100) -> tuple[str, str]:
        build_id, key = self.file(size=size)
        self.q(
            "INSERT INTO karta.builds (id, layer_id, format, storage_key, size, min_zoom, "
            "max_zoom, superseded_at) VALUES (%s, %s, 'pmtiles', %s, %s, 0, 6, "
            "CASE WHEN %s::float8 IS NULL THEN NULL "
            "ELSE now() - make_interval(secs => %s::float8) END)",
            build_id,
            self.layer_id,
            key,
            size,
            superseded_ago.total_seconds() if superseded_ago is not None else None,
            superseded_ago.total_seconds() if superseded_ago is not None else None,
        )
        return build_id, key

    def has_row(self, build_id: str) -> bool:
        return bool(self.q("SELECT 1 FROM karta.builds WHERE id = %s", build_id))

    def run(self, grace: timedelta) -> dict[str, Any]:
        result = cleanup.run(
            db=self.db, storage=self.storage, grace=grace, only_layers=[self.layer_id]
        )
        if "job_id" in result:
            self.jobs.append(result["job_id"])
        return result

    def close(self) -> None:
        # Builds outlive their layer (D-081): unpoint and remove them first.
        self.q(
            "UPDATE karta.layers SET current_build_id = NULL, mode = 'live' WHERE id = %s",
            self.layer_id,
        )
        self.q("DELETE FROM karta.builds WHERE layer_id = %s", self.layer_id)
        self.q("DELETE FROM karta.layers WHERE id = %s", self.layer_id)
        self.q("DELETE FROM karta.jobs WHERE id = ANY(%s::uuid[])", self.jobs)
        for key in self.keys:
            self.storage.delete(key)
        self.admin.close()


@pytest.fixture
def env() -> Iterator[Env]:
    e = Env()
    try:
        yield e
    finally:
        e.close()


def test_cleanup_deletes_old_superseded_builds_and_orphans(env: Env) -> None:
    old_id, old_key = env.build(superseded_ago=timedelta(days=2), size=120)
    current_id, current_key = env.build(superseded_ago=None)
    env.q(
        "UPDATE karta.layers SET mode = 'published', current_build_id = %s WHERE id = %s",
        current_id,
        env.layer_id,
    )
    young_id, young_key = env.build(superseded_ago=timedelta(minutes=1), size=130)
    _, orphan_key = env.file(size=140)
    junk_key = f"builds/{env.layer_id}/readme.txt"
    env.storage.put(junk_key, b"not a build")
    env.keys.append(junk_key)

    # A one-hour grace: only the build superseded two days ago goes. The orphan was
    # written just now, so it is young.
    result = env.run(timedelta(hours=1))
    assert result["deleted_builds"] == 1
    assert result["deleted_orphans"] == 0
    assert result["bytes"] == 120
    assert not env.has_row(old_id) and not env.storage.exists(old_key)
    assert env.has_row(current_id) and env.storage.exists(current_key)
    assert env.has_row(young_id) and env.storage.exists(young_key)
    assert env.storage.exists(orphan_key)

    job = env.q("SELECT * FROM karta.jobs WHERE id = %s", result["job_id"])[0]
    assert job["type"] == "cleanup"
    assert job["status"] == "succeeded"
    assert job["layer_id"] is None
    assert job["payload"] == {"job_id": result["job_id"]}
    assert job["result"] == {"deleted_builds": 1, "deleted_orphans": 0, "bytes": 120}

    # No grace: the young superseded build and the orphan go too; the current
    # build and the file that is not a build stay.
    result = env.run(timedelta(0))
    assert (result["deleted_builds"], result["deleted_orphans"]) == (1, 1)
    assert result["bytes"] == 130 + 140
    assert not env.has_row(young_id) and not env.storage.exists(young_key)
    assert not env.storage.exists(orphan_key)
    assert env.has_row(current_id) and env.storage.exists(current_key)
    assert env.storage.exists(junk_key)


def test_superseded_build_whose_file_is_gone(env: Env) -> None:
    build_id, key = env.build(superseded_ago=timedelta(days=2))
    env.storage.delete(key)
    result = env.run(timedelta(hours=1))
    assert (result["deleted_builds"], result["bytes"]) == (1, 0)
    assert not env.has_row(build_id)


def test_cancel_stops_the_run(env: Env) -> None:
    env.build(superseded_ago=timedelta(days=2))
    result = cleanup.run(
        db=env.db,
        storage=env.storage,
        grace=timedelta(hours=1),
        only_layers=[env.layer_id],
        stop=lambda: True,
    )
    env.jobs.append(result["job_id"])
    assert result["status"] == "cancelled"
    assert result["deleted_builds"] == 0
    job = env.q("SELECT status, error FROM karta.jobs WHERE id = %s", result["job_id"])[0]
    assert job["status"] == "failed"
    assert "stopped" in job["error"]


def test_detached_builds_start_their_grace_when_first_seen(env: Env) -> None:
    # A layer deleted outside kartaCMS: its build keeps a row with no layer and no
    # superseded_at. Cleanup supersedes it now, so it waits the full grace period.
    build_id, _ = env.build(superseded_ago=None)
    env.q("UPDATE karta.builds SET layer_id = NULL WHERE id = %s", build_id)
    try:
        with env.db.connect() as conn:
            assert cleanup.supersede_detached(conn) >= 1
        [row] = env.q(
            "SELECT superseded_at > now() - interval '1 minute' AS just_now "
            "FROM karta.builds WHERE id = %s",
            build_id,
        )
        assert row["just_now"] is True
    finally:
        env.q("DELETE FROM karta.builds WHERE id = %s", build_id)
