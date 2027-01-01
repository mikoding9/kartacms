"""cleanup against PostgreSQL and the object store (D-081).

Runs when KARTA_TEST_ADMIN_DATABASE_URL is set and KARTA_TEST_STORAGE=true, on
the host or in the worker container. The test makes its own layer, build rows
and files under ``builds/<its layer id>/``, runs the cleanup limited to that
layer (``only_layers``), and removes everything at the end.
"""

from __future__ import annotations

import json
import os
import time
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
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
    assert job["result"] == {
        "deleted_tiles": 0,
        "deleted_builds": 1,
        "deleted_orphans": 0,
        "build_errors": 0,
        "deleted_exports": 0,
        "deleted_export_orphans": 0,
        "export_errors": 0,
        "dropped_tables": 0,
        "deleted_thumbnails": 0,
        "thumbnail_errors": 0,
        "deleted_asset_files": 0,
        "asset_errors": 0,
        "deleted_audit_events": 0,
        "deleted_webhook_deliveries": 0,
        "deleted_feature_edits": 0,
        "deleted_attachments": 0,
        "deleted_attachment_files": 0,
        "ended_attachment_imports": 0,
        "deleted_attachment_imports": 0,
        "deleted_attachment_zips": 0,
        "attachment_errors": 0,
        "bytes": 120,
    }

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


def test_a_file_that_cannot_be_deleted_does_not_hold_up_the_others(
    env: Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    (_, stuck), (_, other) = env.file(), env.file()
    delete = Storage.delete

    def refused(self: Storage, key: str) -> None:
        if key == stuck:
            raise OSError("no")
        delete(self, key)

    with monkeypatch.context() as m:
        m.setattr(Storage, "delete", refused)
        result = env.run(timedelta(0))
    assert (result["deleted_orphans"], result["build_errors"]) == (1, 1)
    assert env.storage.exists(stuck) and not env.storage.exists(other)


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


# --- Exports (D-100) -------------------------------------------------------------------


class Exports:
    """Export rows and files for one test, with a user that owns them."""

    def __init__(self, env: Env) -> None:
        self.env = env
        self.user_id = str(uuid.uuid4())
        env.q(
            "INSERT INTO karta.users (id, name, email, role) VALUES (%s, 'Test', %s, 'viewer')",
            self.user_id,
            f"cleanup-{self.user_id[:8]}@example.test",
        )
        self.ids: list[str] = []

    def add(
        self,
        *,
        expires_in: timedelta,
        job_status: str = "succeeded",
        layer: bool = True,
        user: bool = True,
        size: int = 50,
    ) -> tuple[str, str]:
        env = self.env
        export_id, job_id = str(uuid.uuid4()), str(uuid.uuid4())
        key = f"exports/{export_id}/test-{export_id[:8]}.gpkg"
        env.storage.put(key, b"e" * size, "application/geopackage+sqlite3")
        env.keys.append(key)
        env.q(
            "INSERT INTO karta.jobs (id, type, status, payload, layer_id) "
            "VALUES (%s, 'export', %s, '{}'::jsonb, %s)",
            job_id,
            job_status,
            env.layer_id,
        )
        env.jobs.append(job_id)
        env.q(
            "INSERT INTO karta.exports (id, layer_id, job_id, requested_by, format, crs, "
            "layer_revision, storage_key, filename, expires_at) VALUES "
            "(%s, %s, %s, %s, 'gpkg', 'EPSG:4326', 1, %s, %s, "
            "now() + make_interval(secs => %s::float8))",
            export_id,
            env.layer_id if layer else None,
            job_id,
            self.user_id if user else None,
            key,
            key.rsplit("/", 1)[1],
            expires_in.total_seconds(),
        )
        self.ids.append(export_id)
        return export_id, key

    def has_row(self, export_id: str) -> bool:
        return bool(self.env.q("SELECT 1 FROM karta.exports WHERE id = %s", export_id))

    def run(self, grace: timedelta, extra: list[str] | None = None) -> dict[str, Any]:
        result = cleanup.run(
            db=self.env.db,
            storage=self.env.storage,
            grace=grace,
            only_exports=[*self.ids, *(extra or [])],
        )
        self.env.jobs.append(result["job_id"])
        return result

    def close(self) -> None:
        self.env.q("DELETE FROM karta.exports WHERE id = ANY(%s::uuid[])", self.ids)
        self.env.q("DELETE FROM karta.users WHERE id = %s", self.user_id)


@pytest.fixture
def exports(env: Env) -> Iterator[Exports]:
    e = Exports(env)
    try:
        yield e
    finally:
        e.close()


def test_cleanup_deletes_expired_and_orphaned_exports(env: Env, exports: Exports) -> None:
    expired, expired_key = exports.add(expires_in=timedelta(hours=-1), size=10)
    deleted, deleted_key = exports.add(expires_in=timedelta(0), size=20)  # DELETE sets now()
    no_layer, no_layer_key = exports.add(expires_in=timedelta(days=7), layer=False, size=30)
    no_user, no_user_key = exports.add(expires_in=timedelta(days=7), user=False, size=40)
    fresh, fresh_key = exports.add(expires_in=timedelta(days=7))
    running, running_key = exports.add(expires_in=timedelta(hours=-1), job_status="running")
    queued, queued_key = exports.add(expires_in=timedelta(hours=-1), job_status="queued")
    failed, failed_key = exports.add(expires_in=timedelta(hours=-1), job_status="failed", size=5)

    # A file whose row is gone, and one with a row (the fresh export's).
    orphan_id = str(uuid.uuid4())
    orphan_key = f"exports/{orphan_id}/lost-20260101.csv"
    env.storage.put(orphan_key, b"o" * 7)
    env.keys.append(orphan_key)

    # A one-hour grace: the orphan file was written just now, so it stays.
    result = exports.run(timedelta(hours=1), [orphan_id])
    assert result["deleted_exports"] == 5
    assert result["deleted_export_orphans"] == 0
    assert result["bytes"] == 10 + 20 + 30 + 40 + 5
    for export_id, key in (
        (expired, expired_key),
        (deleted, deleted_key),
        (no_layer, no_layer_key),
        (no_user, no_user_key),
        (failed, failed_key),
    ):
        assert not exports.has_row(export_id) and not env.storage.exists(key)
    for export_id, key in ((fresh, fresh_key), (running, running_key), (queued, queued_key)):
        assert exports.has_row(export_id) and env.storage.exists(key)
    assert env.storage.exists(orphan_key)
    [job] = env.q("SELECT result FROM karta.jobs WHERE id = %s", result["job_id"])
    assert job["result"]["deleted_exports"] == 5

    # No grace: the orphan file goes; files with a row stay.
    result = exports.run(timedelta(0), [orphan_id])
    assert (result["deleted_exports"], result["deleted_export_orphans"]) == (0, 1)
    assert not env.storage.exists(orphan_key)
    assert env.storage.exists(fresh_key) and env.storage.exists(running_key)

    # Once its job has finished, an expired export goes too.
    env.q(
        "UPDATE karta.jobs SET status = 'cancelled' WHERE id = "
        "(SELECT job_id FROM karta.exports WHERE id = %s)",
        running,
    )
    result = exports.run(timedelta(hours=1))
    assert result["deleted_exports"] == 1
    assert not exports.has_row(running) and not env.storage.exists(running_key)


def test_build_scoped_cleanup_leaves_exports_alone(env: Env, exports: Exports) -> None:
    expired, key = exports.add(expires_in=timedelta(hours=-1))
    result = env.run(timedelta(0))
    assert result["deleted_exports"] == 0
    assert exports.has_row(expired) and env.storage.exists(key)


# --- Thumbnails (D-123) ----------------------------------------------------------------


def test_cleanup_deletes_old_unreferenced_thumbnails(env: Env) -> None:
    map_id, basemap_id = str(uuid.uuid4()), str(uuid.uuid4())
    layer_thumb, map_thumb, basemap_thumb, old_orphan, new_orphan = (
        str(uuid.uuid4()) for _ in range(5)
    )
    ids = [layer_thumb, map_thumb, basemap_thumb, old_orphan, new_orphan]

    def put(thumbnail_id: str, size: int) -> str:
        key = f"thumbnails/{thumbnail_id}"
        env.storage.put(key, b"t" * size, "image/webp")
        env.keys.append(key)
        return key

    layer_key, map_key, old_key = put(layer_thumb, 11), put(map_thumb, 12), put(old_orphan, 13)
    basemap_key = put(basemap_thumb, 15)
    # Object times have a resolution of a second: make the last orphan clearly younger.
    time.sleep(2.2)
    new_key = put(new_orphan, 14)
    old_time = env.storage.head(old_key)["last_modified"]
    new_time = env.storage.head(new_key)["last_modified"]
    assert new_time - old_time >= timedelta(seconds=1)

    env.q(
        "UPDATE karta.layers SET thumbnail_id = %s, thumbnail_type = 'image/webp' WHERE id = %s",
        layer_thumb,
        env.layer_id,
    )
    env.q(
        "INSERT INTO karta.maps (id, slug, title, thumbnail_id, thumbnail_type) "
        "VALUES (%s, %s, 'Test cleanup map', %s, 'image/webp')",
        map_id,
        f"test-cleanup-{map_id[:8]}",
        map_thumb,
    )
    env.q(
        "INSERT INTO karta.basemaps (id, name, type, url, thumbnail_id, thumbnail_type) "
        "VALUES (%s, %s, 'raster_tiles', 'https://t.example/{z}/{x}/{y}.png', %s, 'image/webp')",
        basemap_id,
        f"test-cleanup-{basemap_id[:8]}",
        basemap_thumb,
    )
    try:
        # A one-hour grace: everything was written just now, so all stay.
        result = cleanup.run(
            db=env.db, storage=env.storage, grace=timedelta(hours=1), only_thumbnails=ids
        )
        env.jobs.append(result["job_id"])
        assert (result["deleted_thumbnails"], result["thumbnail_errors"]) == (0, 0)
        [job] = env.q("SELECT status, result FROM karta.jobs WHERE id = %s", result["job_id"])
        assert job["status"] == "succeeded"
        assert job["result"]["deleted_thumbnails"] == 0

        # A cutoff between the two orphans: the older one is old enough, the newer
        # one too new; the referenced ones stay, however old.
        middle = old_time + (new_time - old_time) / 2
        outcome = cleanup.cleanup(
            env.db,
            env.storage,
            grace=timedelta(hours=1),
            only_thumbnails=ids,
            now=lambda: middle.astimezone(UTC) + timedelta(hours=1),
        )
        assert outcome["complete"] is True
        assert (outcome["deleted_thumbnails"], outcome["thumbnail_errors"]) == (1, 0)
        assert outcome["bytes"] == 13
        assert not env.storage.exists(old_key)
        for key in (layer_key, map_key, basemap_key, new_key):
            assert env.storage.exists(key)

        # No grace: the newer orphan goes too; the referenced ones stay.
        result = cleanup.run(
            db=env.db, storage=env.storage, grace=timedelta(0), only_thumbnails=ids
        )
        env.jobs.append(result["job_id"])
        assert (result["deleted_thumbnails"], result["bytes"]) == (1, 14)
        assert not env.storage.exists(new_key)
        assert all(env.storage.exists(key) for key in (layer_key, map_key, basemap_key))
    finally:
        env.q("DELETE FROM karta.maps WHERE id = %s", map_id)
        env.q("DELETE FROM karta.basemaps WHERE id = %s", basemap_id)


def test_cleanup_keeps_the_catalogues_pictures(env: Env) -> None:
    used, unused, dark = f"{uuid.uuid4()}.png", f"{uuid.uuid4()}.webp", f"{uuid.uuid4()}.jpg"
    names = [used, unused, dark]
    for name in names:
        env.storage.put(f"catalogue/{name}", b"p" * 9, "image/png")
        env.keys.append(f"catalogue/{name}")
    before = env.q("SELECT value FROM karta.instance_settings WHERE key = 'catalogue'")
    env.q(
        "INSERT INTO karta.instance_settings (key, value) VALUES ('catalogue', %s::jsonb) "
        "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        json.dumps({"enabled": False, "logo": used, "logoDark": dark}),
    )
    counts = {"deleted_thumbnails": 0, "thumbnail_errors": 0, "bytes": 0}
    try:
        for cutoff, deleted in ((timedelta(hours=-1), 0), (timedelta(hours=1), 1)):
            assert cleanup.cleanup_catalogue_images(
                env.db, env.storage, counts, names, lambda: True, datetime.now(UTC) + cutoff
            )
            assert counts["deleted_thumbnails"] == deleted
        assert [env.storage.exists(f"catalogue/{n}") for n in names] == [True, False, True]
    finally:
        env.q("DELETE FROM karta.instance_settings WHERE key = 'catalogue'")
        for row in before:
            env.q(
                "INSERT INTO karta.instance_settings (key, value) VALUES ('catalogue', %s::jsonb)",
                json.dumps(row["value"]),
            )


def test_build_scoped_cleanup_leaves_thumbnails_alone(env: Env) -> None:
    thumbnail_id = str(uuid.uuid4())
    key = f"thumbnails/{thumbnail_id}"
    env.storage.put(key, b"t", "image/png")
    env.keys.append(key)
    result = env.run(timedelta(0))
    assert result["deleted_thumbnails"] == 0
    assert env.storage.exists(key)
