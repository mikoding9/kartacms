"""Unit tests for the cleanup's thumbnail step (D-123): fake database and storage."""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

from karta_worker.storage import StoredObject
from karta_worker.tasks import cleanup

NOW = datetime(2026, 12, 22, 12, 0, tzinfo=UTC)
OLD = NOW - timedelta(days=2)
NEW = NOW - timedelta(minutes=5)
CUTOFF = NOW - timedelta(hours=24)


class FakeDb:
    def __init__(self, known: set[str]) -> None:
        self.known = known
        self.queries: list[list[str]] = []

    @contextmanager
    def connect(self) -> Iterator[FakeDb]:
        yield self

    def execute(self, query: str, params: dict[str, Any]) -> FakeDb:
        if query != cleanup.KNOWN_THUMBNAILS_SQL:  # the build steps, scoped to no layer
            self._rows = []
            return self
        self.queries.append(list(params["ids"]))
        self._rows = [{"id": uuid.UUID(i)} for i in params["ids"] if i in self.known]
        return self

    def fetchall(self) -> list[dict[str, Any]]:
        return self._rows


class FakeStorage:
    def __init__(self, objects: list[StoredObject], *, fail_delete: set[str] | None = None):
        self.objects = objects
        self.deleted: list[str] = []
        self.fail_delete = fail_delete or set()
        self.fail_list_after: int | None = None

    def list(self, prefix: str) -> Iterator[StoredObject]:
        assert prefix == cleanup.THUMBNAILS_PREFIX
        for n, obj in enumerate(self.objects):
            if self.fail_list_after is not None and n >= self.fail_list_after:
                raise OSError("listing failed")
            yield obj

    def delete(self, key: str) -> None:
        if key in self.fail_delete:
            raise OSError("delete failed")
        self.deleted.append(key)


def _obj(thumbnail_id: str, modified: datetime, size: int = 10) -> StoredObject:
    return StoredObject(key=f"thumbnails/{thumbnail_id}", size=size, last_modified=modified)


def _counts() -> dict[str, int]:
    return {"deleted_thumbnails": 0, "thumbnail_errors": 0, "bytes": 0}


def _run(db: FakeDb, storage: FakeStorage, only: list[str] | None = None, **kw: Any) -> Any:
    counts = _counts()
    done = cleanup.cleanup_thumbnails(
        db,  # type: ignore[arg-type]
        storage,  # type: ignore[arg-type]
        counts,
        only,
        kw.get("keep_going", lambda: True),
        CUTOFF,
    )
    return done, counts


def test_parse_thumbnail_key() -> None:
    i = uuid.uuid4()
    assert cleanup.parse_thumbnail_key(f"thumbnails/{i}") == i
    for key in (
        "thumbnails/readme.txt",
        f"thumbnails/{i}/x",
        f"thumbnails/{i}.png",
        f"builds/{i}",
        f"thumbnails/{str(i).upper()}",
    ):
        assert cleanup.parse_thumbnail_key(key) is None


def test_deletes_only_old_unreferenced_thumbnails() -> None:
    referenced, young, orphan = (str(uuid.uuid4()) for _ in range(3))
    storage = FakeStorage(
        [
            _obj(referenced, OLD),
            _obj(young, NEW),
            _obj(orphan, OLD, size=42),
            StoredObject(key="thumbnails/notes.txt", size=1, last_modified=OLD),
        ]
    )
    db = FakeDb({referenced})
    done, counts = _run(db, storage)
    assert done is True
    assert storage.deleted == [f"thumbnails/{orphan}"]
    assert counts == {"deleted_thumbnails": 1, "thumbnail_errors": 0, "bytes": 42}
    # The young one is never asked about; the orphan is checked again before it goes.
    assert db.queries == [[referenced, orphan], [orphan]]


def test_only_limits_the_step() -> None:
    mine, other = str(uuid.uuid4()), str(uuid.uuid4())
    storage = FakeStorage([_obj(mine, OLD), _obj(other, OLD)])
    done, counts = _run(FakeDb(set()), storage, [mine])
    assert done and storage.deleted == [f"thumbnails/{mine}"]
    assert counts["deleted_thumbnails"] == 1

    storage = FakeStorage([_obj(mine, OLD)])
    done, counts = _run(FakeDb(set()), storage, [])
    assert done and storage.deleted == [] and counts["deleted_thumbnails"] == 0


def test_storage_errors_are_counted_not_fatal() -> None:
    bad, good, late = (str(uuid.uuid4()) for _ in range(3))
    storage = FakeStorage(
        [_obj(bad, OLD), _obj(good, OLD), _obj(late, OLD)], fail_delete={f"thumbnails/{bad}"}
    )
    storage.fail_list_after = 2  # the listing breaks before the third object
    done, counts = _run(FakeDb(set()), storage)
    assert done is True
    assert storage.deleted == [f"thumbnails/{good}"]
    assert counts == {"deleted_thumbnails": 1, "thumbnail_errors": 2, "bytes": 10}


def test_database_errors_are_fatal() -> None:
    class BrokenDb(FakeDb):
        def execute(self, query: str, params: dict[str, Any]) -> FakeDb:
            raise RuntimeError("database down")

    with pytest.raises(RuntimeError):
        _run(BrokenDb(set()), FakeStorage([_obj(str(uuid.uuid4()), OLD)]))


def test_cancel_stops_the_step() -> None:
    storage = FakeStorage([_obj(str(uuid.uuid4()), OLD)])
    done, counts = _run(FakeDb(set()), storage, keep_going=lambda: False)
    assert done is False
    assert storage.deleted == [] and counts["deleted_thumbnails"] == 0


def test_cleanup_runs_the_step_and_reports_it() -> None:
    orphan = str(uuid.uuid4())
    storage = FakeStorage([_obj(orphan, OLD, size=7)])
    outcome = cleanup.cleanup(
        FakeDb(set()),  # type: ignore[arg-type]
        storage,  # type: ignore[arg-type]
        grace=timedelta(hours=24),
        only_thumbnails=[orphan],
        now=lambda: NOW,
    )
    assert outcome["complete"] is True
    assert outcome["deleted_thumbnails"] == 1
    assert outcome["thumbnail_errors"] == 0
    assert outcome["bytes"] == 7
    assert storage.deleted == [f"thumbnails/{orphan}"]


def test_catalogue_pictures_use_their_own_prefix_and_question() -> None:
    used, orphan = f"{uuid.uuid4()}.png", f"{uuid.uuid4()}.webp"

    class Db(FakeDb):
        def execute(self, query: str, params: dict[str, Any]) -> FakeDb:
            assert query == cleanup.KNOWN_CATALOGUE_IMAGES_SQL
            self._rows = [{"id": i} for i in params["ids"] if i in self.known]
            return self

    class Files(FakeStorage):
        def list(self, prefix: str) -> Iterator[StoredObject]:
            assert prefix == "catalogue/"
            yield from self.objects

    storage = Files(
        [
            StoredObject(key=f"catalogue/{name}", size=1, last_modified=OLD)
            for name in (used, orphan, "notes.txt", f"{uuid.uuid4()}.svg")
        ]
    )
    counts = _counts()
    assert cleanup.cleanup_catalogue_images(
        Db({used}),  # type: ignore[arg-type]
        storage,  # type: ignore[arg-type]
        counts,
        None,
        lambda: True,
        CUTOFF,
    )
    assert storage.deleted == [f"catalogue/{orphan}"]
