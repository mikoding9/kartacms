"""Unit tests for the cleanup's icon, sprite and font step (D-157): fake database and storage.

The fake database answers the two queries from Python data; the SQL itself is
tested against PostgreSQL in test_cleanup_assets_integration.py.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

from karta_worker.storage import StoredObject
from karta_worker.tasks import cleanup

NOW = datetime(2026, 12, 23, 12, 0, tzinfo=UTC)
OLD = NOW - timedelta(days=30)
NEW = NOW - timedelta(minutes=1)
CUTOFF = NOW - timedelta(hours=24)


class FakeDb:
    """``rows``: set or font id -> updated_at; ``used``: what rows point at."""

    def __init__(self) -> None:
        self.rows: dict[str, datetime] = {}
        self.used: set[str] = set()
        self.building: set[str] = set()
        self.queries: list[tuple[str, list[str]]] = []

    @contextmanager
    def connect(self) -> Iterator[FakeDb]:
        yield self

    def execute(self, query: str, params: dict[str, Any]) -> FakeDb:
        self._rows: list[dict[str, Any]] = []
        if query not in (cleanup.UNUSED_SPRITES_SQL, cleanup.UNUSED_FONTS_SQL):
            return self  # the other steps, scoped to nothing
        self.queries.append((query, list(params["targets"])))
        for owner, target in zip(params["owners"], params["targets"], strict=True):
            fresh = owner in self.rows and self.rows[owner] > params["cutoff"]
            if target not in self.used and not fresh and owner not in self.building:
                self._rows.append({"target": target})
        return self

    def fetchall(self) -> list[dict[str, Any]]:
        return self._rows


class FakeStorage:
    def __init__(self) -> None:
        self.objects: list[StoredObject] = []
        self.deleted: list[str] = []
        self.listed: list[str] = []
        self.fail_delete: set[str] = set()
        self.fail_list: set[str] = set()

    def add(self, key: str, modified: datetime = OLD, size: int = 10) -> str:
        self.objects.append(StoredObject(key=key, size=size, last_modified=modified))
        return key

    def list(self, prefix: str) -> Iterator[StoredObject]:
        self.listed.append(prefix)
        yield from [o for o in self.objects if o.key.startswith(prefix)]
        if prefix in self.fail_list:
            raise OSError("listing failed")

    def delete(self, key: str) -> None:
        if key in self.fail_delete:
            raise OSError("delete failed")
        self.deleted.append(key)


@pytest.fixture
def db() -> FakeDb:
    return FakeDb()


@pytest.fixture
def storage() -> FakeStorage:
    return FakeStorage()


def _id() -> str:
    return str(uuid.uuid4())


def _run(db: Any, storage: Any, only: list[str] | None = None, **kw: Any) -> Any:
    counts = {"deleted_asset_files": 0, "asset_errors": 0, "bytes": 0}
    done = cleanup.cleanup_assets(
        db, storage, counts, only, kw.get("keep_going", lambda: True), CUTOFF
    )
    return done, counts


def test_parse_asset_key() -> None:
    owner, other = uuid.uuid4(), uuid.uuid4()
    icon = f"sprites/{owner}/icons/{other}.svg"
    assert cleanup.parse_asset_key(icon) == (owner, icon)
    for name in ("sprite.json", "sprite@2x.png"):
        build = f"sprites/{owner}/builds/{other}"
        assert cleanup.parse_asset_key(f"{build}/{name}") == (owner, build)
    for ext in ("ttf", "otf"):
        source = f"fonts/{owner}/source.{ext}"
        assert cleanup.parse_asset_key(source) == (owner, source)
    glyphs = f"fonts/{owner}/builds/{other}"
    assert cleanup.parse_asset_key(f"{glyphs}/65280-65535.pbf") == (owner, glyphs)


@pytest.mark.parametrize(
    "key",
    [
        "sprites/readme.txt",
        "sprites/{o}/readme.txt",
        "sprites/{o}/icons/star.svg",
        "sprites/{o}/icons/{b}.png",
        "sprites/{o}/icons/{b}.svg\n",
        "sprites/{o}/builds/{b}",
        "sprites/{o}/builds/{b}/deeper/sprite.json",
        "sprites/{O}/icons/{b}.svg",
        "fonts/{o}/source.woff",
        "fonts/{o}/builds/{b}/sprite.json",
        "fonts/{o}/builds/latest/0-255.pbf",
        "old/fonts/{o}/source.ttf",
        "builds/{o}/{b}.pmtiles",
    ],
)
def test_other_keys_do_not_parse_and_stay(db: FakeDb, storage: FakeStorage, key: str) -> None:
    owner = _id()
    key = storage.add(key.format(o=owner, b=_id(), O=owner.upper()))
    assert cleanup.parse_asset_key(key) is None
    assert _run(db, storage)[0] is True
    assert storage.deleted == []


def test_a_sheet_replaced_a_minute_ago_is_kept(db: FakeDb, storage: FakeStorage) -> None:
    # Built weeks ago and replaced a minute ago: a replica or a browser may still use it.
    set_id = _id()
    replaced, current = f"sprites/{set_id}/builds/{_id()}", f"sprites/{set_id}/builds/{_id()}"
    old_file = storage.add(f"{replaced}/sprite.json", OLD)
    storage.add(f"{current}/sprite.json", NEW)
    db.used.add(current)
    db.rows[set_id] = NOW - timedelta(minutes=1)
    done, counts = _run(db, storage)
    assert done and storage.deleted == []
    assert counts == {"deleted_asset_files": 0, "asset_errors": 0, "bytes": 0}

    # Once the set has not changed for the grace period, the replaced sheet goes.
    db.rows[set_id] = CUTOFF - timedelta(minutes=1)
    _run(db, storage)
    assert storage.deleted == [old_file]


def test_used_young_and_building_files_are_kept(db: FakeDb, storage: FakeStorage) -> None:
    set_id, font_id, building_set, building_font = (_id() for _ in range(4))
    db.rows = dict.fromkeys((set_id, font_id, building_set, building_font), OLD)
    db.building = {building_set, building_font}
    db.used.add(storage.add(f"sprites/{set_id}/icons/{_id()}.svg"))
    db.used.add(storage.add(f"fonts/{font_id}/source.ttf"))
    glyphs = f"fonts/{font_id}/builds/{_id()}"
    db.used.add(glyphs)
    storage.add(f"{glyphs}/0-255.pbf")
    storage.add(f"sprites/{set_id}/icons/{_id()}.svg", NEW)
    storage.add(f"fonts/{_id()}/source.otf", NEW)
    storage.add(f"sprites/{building_set}/icons/{_id()}.svg")
    storage.add(f"fonts/{building_font}/builds/{_id()}/0-255.pbf")
    done, counts = _run(db, storage)
    assert done and storage.deleted == [] and counts["bytes"] == 0


def test_unused_files_go(db: FakeDb, storage: FakeStorage) -> None:
    set_id, gone_set, gone_font = (_id() for _ in range(3))
    db.rows[set_id] = OLD
    expected = [
        storage.add(f"sprites/{set_id}/icons/{_id()}.svg", size=1),
        storage.add(f"sprites/{gone_set}/builds/{_id()}/sprite.png", size=2),
        storage.add(f"fonts/{gone_font}/source.ttf", size=4),
    ]
    done, counts = _run(db, storage)
    assert done and storage.deleted == expected
    assert counts == {"deleted_asset_files": 3, "asset_errors": 0, "bytes": 7}


def test_a_build_is_checked_once_not_per_file(db: FakeDb, storage: FakeStorage) -> None:
    glyphs = f"fonts/{_id()}/builds/{_id()}"
    for n in range(256):
        storage.add(f"{glyphs}/{n * 256}-{n * 256 + 255}.pbf")
    _, counts = _run(db, storage)
    assert counts["deleted_asset_files"] == 256
    assert db.queries == [(cleanup.UNUSED_FONTS_SQL, [glyphs])] * 2  # the batch, then again


def test_checked_again_before_deleting(db: FakeDb, storage: FakeStorage) -> None:
    set_id = _id()
    storage.add(f"sprites/{set_id}/icons/{_id()}.svg")

    def keep_going() -> bool:
        if db.queries:  # a build is queued after the batch was checked
            db.building.add(set_id)
        return True

    assert _run(db, storage, keep_going=keep_going)[0] is True
    assert len(db.queries) == 2 and storage.deleted == []


def test_only_limits_the_step(db: FakeDb, storage: FakeStorage) -> None:
    mine = _id()
    key = storage.add(f"sprites/{mine}/icons/{_id()}.svg")
    storage.add(f"sprites/{_id()}/icons/{_id()}.svg")
    assert _run(db, storage, [])[0] is True
    assert storage.listed == [] and storage.deleted == []
    _run(db, storage, [mine])
    assert storage.listed == [f"sprites/{mine}/", f"fonts/{mine}/"]
    assert storage.deleted == [key]


def test_storage_errors_are_counted_not_fatal(db: FakeDb, storage: FakeStorage) -> None:
    bad = storage.add(f"sprites/{_id()}/icons/{_id()}.svg")
    good = storage.add(f"sprites/{_id()}/icons/{_id()}.svg")
    font = storage.add(f"fonts/{_id()}/source.ttf")
    storage.fail_delete.add(bad)
    storage.fail_list.add("sprites/")
    done, counts = _run(db, storage)
    assert done and storage.deleted == [good, font]
    assert counts == {"deleted_asset_files": 2, "asset_errors": 2, "bytes": 20}


def test_database_errors_are_fatal(storage: FakeStorage) -> None:
    class BrokenDb(FakeDb):
        def execute(self, query: str, params: dict[str, Any]) -> FakeDb:
            raise RuntimeError("database down")

    storage.add(f"fonts/{_id()}/source.ttf")
    with pytest.raises(RuntimeError):
        _run(BrokenDb(), storage)
    assert storage.deleted == []


def test_cancel_stops_the_step(db: FakeDb, storage: FakeStorage) -> None:
    glyphs = f"fonts/{_id()}/builds/{_id()}"
    for n in range(3):
        storage.add(f"{glyphs}/{n * 256}-{n * 256 + 255}.pbf")
    done, _ = _run(db, storage, keep_going=lambda: len(storage.deleted) < 1)
    assert done is False and len(storage.deleted) == 1


def test_cleanup_runs_the_step_and_reports_it(db: FakeDb, storage: FakeStorage) -> None:
    font_id = _id()
    key = storage.add(f"fonts/{font_id}/source.ttf", size=7)

    def run(**only: Any) -> dict[str, Any]:
        return cleanup.cleanup(
            db,  # type: ignore[arg-type]
            storage,  # type: ignore[arg-type]
            grace=timedelta(hours=24),
            now=lambda: NOW,
            **only,
        )

    # Scoped to something else: the step is skipped.
    assert run(only_thumbnails=[])["deleted_asset_files"] == 0
    assert storage.deleted == []
    outcome = run(only_assets=[font_id])
    assert outcome["complete"] is True
    assert (outcome["deleted_asset_files"], outcome["asset_errors"]) == (1, 0)
    assert outcome["bytes"] == 7
    assert storage.deleted == [key]
