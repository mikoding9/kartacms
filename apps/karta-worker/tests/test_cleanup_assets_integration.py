"""The cleanup's icon, sprite and font step against PostgreSQL and the object store (D-157).

Runs like test_cleanup_integration.py. The test makes its own sprite sets,
fonts, jobs and files, limits every cleanup to those ids (``only_assets``), and
removes everything at the end. Files are always new here, so the tests move the
cutoff instead: a minute ahead makes every file old enough, and ``updated_at``
is set on either side of it.
"""

from __future__ import annotations

import json
import os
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
from karta_worker.tasks import cleanup, glyph_build, sprite_build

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
        self.cutoff = datetime.now(UTC) + timedelta(minutes=1)
        self.stale = self.cutoff - timedelta(seconds=1)
        self.fresh = self.cutoff + timedelta(seconds=1)
        self.ids: list[str] = []
        self.jobs: list[str] = []
        self.keys: list[str] = []

    def q(self, query: str, *params: Any) -> list[dict[str, Any]]:
        cur = self.admin.execute(query, params)
        return cur.fetchall() if cur.description else []

    def new_id(self) -> str:
        """A set or font id the cleanup may look at; it has no row yet."""
        self.ids.append(str(uuid.uuid4()))
        return self.ids[-1]

    def put(self, key: str) -> str:
        self.storage.put(key, b"x" * 10)
        self.keys.append(key)
        return key

    # --- Sprite sets ---

    def icon_file(self, set_id: str, icon_id: str | None = None) -> str:
        return self.put(f"sprites/{set_id}/icons/{icon_id or uuid.uuid4()}.svg")

    def sheet(self, set_id: str) -> tuple[str, list[str]]:
        prefix = sprite_build.build_prefix(set_id)
        return prefix, [self.put(f"{prefix}/{name}") for name in sprite_build.OUTPUTS]

    def sprite_set(self, prefix: str | None, updated_at: datetime, set_id: str) -> None:
        self.q(
            "INSERT INTO karta.sprite_sets (id, name, slug, storage_prefix, updated_at) "
            "VALUES (%s, %s, %s, %s, %s)",
            set_id,
            f"Test cleanup {set_id[:8]}",
            f"test-cleanup-{set_id[:8]}",
            prefix,
            updated_at,
        )

    def icon(self, set_id: str) -> str:
        icon_id = str(uuid.uuid4())
        key = self.icon_file(set_id, icon_id)
        self.q(
            "INSERT INTO karta.icons (id, sprite_set_id, name, storage_key) "
            "VALUES (%s, %s, %s, %s)",
            icon_id,
            set_id,
            f"icon-{icon_id[:8]}",
            key,
        )
        return key

    # --- Fonts ---

    def glyphs(self, font_id: str) -> tuple[str, list[str]]:
        prefix = glyph_build.build_prefix(font_id)
        return prefix, [self.put(f"{prefix}/{r}.pbf") for r in ("0-255", "256-511")]

    def font(self, prefix: str | None, updated_at: datetime, font_id: str) -> str:
        key = self.put(f"fonts/{font_id}/source.ttf")
        self.q(
            "INSERT INTO karta.fonts (id, filename, source_key, storage_prefix, updated_at) "
            "VALUES (%s, 'test.ttf', %s, %s, %s)",
            font_id,
            key,
            prefix,
            updated_at,
        )
        return key

    def job(self, job_type: str, payload: dict[str, str], status: str) -> str:
        job_id = str(uuid.uuid4())
        self.jobs.append(job_id)
        self.q(
            "INSERT INTO karta.jobs (id, type, status, payload) VALUES (%s, %s, %s, %s::jsonb)",
            job_id,
            job_type,
            status,
            json.dumps({"job_id": job_id, **payload}),
        )
        return job_id

    # --- The step ---

    def step(self) -> dict[str, int]:
        """Only the asset step, limited to this test's ids."""
        counts = {"deleted_asset_files": 0, "asset_errors": 0, "bytes": 0}
        assert cleanup.cleanup_assets(
            self.db, self.storage, counts, self.ids, lambda: True, self.cutoff
        )
        assert counts["asset_errors"] == 0
        return counts

    def left(self) -> set[str]:
        return {k for k in self.keys if self.storage.exists(k)}

    def close(self) -> None:
        self.q("DELETE FROM karta.sprite_sets WHERE id = ANY(%s::uuid[])", self.ids)
        self.q("DELETE FROM karta.fonts WHERE id = ANY(%s::uuid[])", self.ids)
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


def test_unused_files_of_a_settled_set_and_font_go(env: Env) -> None:
    set_id, font_id = env.new_id(), env.new_id()
    current, current_files = env.sheet(set_id)
    _, old_files = env.sheet(set_id)
    env.sprite_set(current, env.stale, set_id)
    icon = env.icon(set_id)
    deleted_icon = env.icon_file(set_id)
    glyphs, glyph_files = env.glyphs(font_id)
    _, old_glyphs = env.glyphs(font_id)
    source = env.font(glyphs, env.stale, font_id)
    junk = env.put(f"sprites/{set_id}/readme.txt")

    counts = env.step()
    assert counts["deleted_asset_files"] == len([*old_files, deleted_icon, *old_glyphs])
    assert counts["bytes"] == 10 * counts["deleted_asset_files"]
    assert env.left() == {*current_files, icon, *glyph_files, source, junk}


def test_replaced_a_minute_ago_is_kept(env: Env) -> None:
    set_id, font_id = env.new_id(), env.new_id()
    current, _ = env.sheet(set_id)
    env.sheet(set_id)
    env.icon_file(set_id)
    env.sprite_set(current, env.fresh, set_id)
    glyphs, _ = env.glyphs(font_id)
    env.glyphs(font_id)
    env.font(glyphs, env.fresh, font_id)
    assert env.step()["deleted_asset_files"] == 0
    assert env.left() == set(env.keys)


@pytest.mark.parametrize("status", ["queued", "running"])
@pytest.mark.parametrize("upper", [False, True])
def test_a_build_queued_or_running_keeps_everything(env: Env, status: str, upper: bool) -> None:
    # One set and font with a row, and one whose row is gone.
    jobs = []
    for with_row in (True, False):
        set_id, font_id = env.new_id(), env.new_id()
        env.icon_file(set_id)
        env.sheet(set_id)
        env.glyphs(font_id)
        if with_row:
            env.sprite_set(None, env.stale, set_id)
            env.font(None, env.stale, font_id)
        for job_type, name, i in (
            ("sprite_build", "sprite_set_id", set_id),
            ("glyph_build", "font_id", font_id),
        ):
            jobs.append(env.job(job_type, {name: i.upper() if upper else i}, status))
    assert env.step()["deleted_asset_files"] == 0
    assert env.left() == set(env.keys)

    env.q("UPDATE karta.jobs SET status = 'failed' WHERE id = ANY(%s::uuid[])", jobs)
    env.step()
    # Only the source of the font that still exists.
    assert len(env.left()) == 1 and env.left().pop().endswith("/source.ttf")


def test_files_of_a_deleted_set_and_font_go_and_young_files_stay(env: Env) -> None:
    set_id, font_id = env.new_id(), env.new_id()
    env.icon_file(set_id)
    env.sheet(set_id)
    env.glyphs(font_id)
    env.put(f"fonts/{font_id}/source.otf")
    env.cutoff -= timedelta(hours=1)  # the files are younger than the grace period now
    assert env.step()["deleted_asset_files"] == 0
    env.cutoff += timedelta(hours=1)
    assert env.step()["deleted_asset_files"] == len(env.keys)
    assert env.left() == set()


def test_the_run_records_the_counts_and_other_scopes_skip_the_step(env: Env) -> None:
    font_id = env.new_id()
    env.put(f"fonts/{font_id}/source.ttf")

    def run(grace: timedelta, **only: Any) -> dict[str, Any]:
        result = cleanup.run(db=env.db, storage=env.storage, grace=grace, **only)
        env.jobs.append(result["job_id"])
        [job] = env.q("SELECT status, result FROM karta.jobs WHERE id = %s", result["job_id"])
        assert job["status"] == "succeeded"
        return job["result"]

    assert run(timedelta(0), only_thumbnails=[])["deleted_asset_files"] == 0
    assert run(timedelta(hours=1), only_assets=[font_id])["deleted_asset_files"] == 0
    assert env.left() == set(env.keys)
    # Object times are rounded to a second, perhaps up: a cutoff a minute ahead.
    outcome = cleanup.cleanup(
        env.db,
        env.storage,
        grace=timedelta(0),
        only_assets=[font_id],
        now=lambda: env.cutoff,
    )
    assert outcome["complete"] is True
    assert (outcome["deleted_asset_files"], outcome["asset_errors"]) == (1, 0)
    assert outcome["bytes"] == 10
    assert env.left() == set()
