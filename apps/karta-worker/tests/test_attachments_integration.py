"""attachment_process and the cleanup of attachments, with PostgreSQL and storage (D-186, D-187).

Needs what test_cleanup_integration.py needs, with every migration applied. Each test has
its own layer; whatever it makes is removed. The tasks run directly, without the queue.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import sys
import uuid
from collections.abc import Callable, Iterator
from datetime import UTC, datetime, timedelta
from typing import Any

import psycopg
import pytest
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.rows import dict_row

from karta_job_types import AttachmentProcessJob
from karta_worker import attachment_files
from karta_worker.db import Database
from karta_worker.storage import Storage
from karta_worker.tasks import attachment_process as task
from karta_worker.tasks import cleanup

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

PDF = b"%PDF-1.7\n%%EOF\n"


def photo() -> bytes:
    image = pytest.importorskip("PIL.Image")
    exif = image.Exif()
    exif[0x0112] = 6  # stored lying down
    out = io.BytesIO()
    image.new("RGB", (600, 900), (200, 30, 30)).save(out, "JPEG", exif=exif)
    return out.getvalue()


class Env:
    def __init__(self) -> None:
        self.db = Database.from_env()
        self.storage = Storage.from_env()
        params = conninfo_to_dict(os.environ["KARTA_TEST_ADMIN_DATABASE_URL"])
        params["dbname"] = conninfo_to_dict(self.db.settings.url).get("dbname", "karta")
        self.admin = psycopg.connect(make_conninfo(**params), autocommit=True, row_factory=dict_row)
        self.layer_id = str(uuid.uuid4())
        self.table = f"trees_{self.layer_id[:8]}"
        self.q(
            "INSERT INTO karta.layers (id, slug, kind, source_type, title, source_schema, "
            "source_table, primary_key) "
            "VALUES (%s, %s, 'vector', 'upload', 'Trees', 'karta_data', %s, 'karta_fid')",
            self.layer_id,
            f"test-attachments-{self.layer_id[:8]}",
            self.table,
        )
        self.jobs: list[str] = []

    def q(self, query: Any, *params: Any) -> list[dict[str, Any]]:
        cur = self.admin.execute(query, params or None)
        return cur.fetchall() if cur.description else []

    def attachment(self, data: bytes | None, status: str = "processing", **columns: Any) -> str:
        """A row as karta-app leaves it, and its file (None: it never arrived)."""
        attachment_id = str(uuid.uuid4())
        key = f"attachments/{self.layer_id}/{attachment_id}/original"
        if data is not None:
            self.storage.put(key, data, "image/png")
        values = {
            "id": attachment_id,
            "layer_id": self.layer_id,
            "source_table": self.table,
            "id_column": "karta_fid",
            "feature_id": "1",
            "status": status,
            "filename": "photo.png",
            "content_type": "image/png",
            "position": 0,
            "original_key": key,
            "size": len(data or b"x"),
            **columns,
        }
        self.q(
            f"INSERT INTO karta.attachments ({', '.join(values)}) "  # noqa: S608
            f"VALUES ({', '.join(['%s'] * len(values))})",
            *values.values(),
        )
        return attachment_id

    def done(self, **columns: Any) -> str:
        """A ready photo with its three files."""
        attachment_id = self.attachment(b"o" * 100)
        keys = {n: self.key(attachment_id, f"{n}-x-1.webp") for n in ("large", "small")}
        for key in keys.values():
            self.storage.put(key, b"v" * 10)
        self.set(
            attachment_id,
            status="ready",
            kind="image",
            **{f"{n}_key": key for n, key in keys.items()},
            **columns,
        )
        return attachment_id

    def set(self, attachment_id: str, **columns: Any) -> None:
        sets = ", ".join(f"{name} = %s" for name in columns)
        self.q(
            f"UPDATE karta.attachments SET {sets} WHERE id = %s",  # noqa: S608
            *columns.values(),
            attachment_id,
        )

    def key(self, attachment_id: str, name: str) -> str:
        return f"attachments/{self.layer_id}/{attachment_id}/{name}"

    def row(self, attachment_id: str) -> dict[str, Any] | None:
        rows = self.q("SELECT * FROM karta.attachments WHERE id = %s", attachment_id)
        return rows[0] if rows else None

    def files(self, attachment_id: str | None = None) -> set[str]:
        """File names under the attachment's directory, or keys under the layer's."""
        prefix = f"attachments/{self.layer_id}/" + (f"{attachment_id}/" if attachment_id else "")
        return {o.key.removeprefix(prefix) for o in self.storage.list(prefix)}

    def job(self, attachment_id: str, status: str = "queued") -> str:
        job_id = str(uuid.uuid4())
        self.q(
            "INSERT INTO karta.jobs (id, type, status, payload, layer_id) "
            "VALUES (%s, 'attachment_process', %s::karta.job_status, %s::jsonb, "
            "(SELECT id FROM karta.layers WHERE id = %s))",
            job_id,
            status,
            json.dumps({"job_id": job_id, "attachment_id": attachment_id}),
            self.layer_id,
        )
        self.jobs.append(job_id)
        return job_id

    def job_row(self) -> dict[str, Any]:
        return self.q("SELECT * FROM karta.jobs WHERE id = %s", self.jobs[-1])[0]

    def process(self, attachment_id: str, job_id: str | None = None, **kw: Any) -> dict[str, Any]:
        payload = AttachmentProcessJob.model_validate(
            {"job_id": job_id or self.job(attachment_id), "attachment_id": attachment_id}
        )
        return task.run(payload, db=self.db, storage=self.storage, **kw)

    def before_first_put(self, monkeypatch: pytest.MonkeyPatch, do: Callable[[], None]) -> None:
        """Something that happens after the file was looked at, before anything is stored."""
        put, waiting = self.storage.put_file, [do]

        def first(*args: Any) -> None:
            if waiting:
                waiting.pop()()
            put(*args)

        monkeypatch.setattr(self.storage, "put_file", first)

    def clean(self, grace: timedelta = timedelta(hours=1), ahead: bool = False) -> dict[str, Any]:
        """The cleanup of this layer. ``ahead``: files count as older than the grace period."""
        now = datetime.now(UTC) + (grace + timedelta(minutes=1) if ahead else timedelta(0))
        result = cleanup.cleanup(
            self.db, self.storage, grace=grace, only_layers=[self.layer_id], now=lambda: now
        )
        assert result["complete"] is True
        return result

    def close(self) -> None:
        for key in self.files():
            self.storage.delete(f"attachments/{self.layer_id}/{key}")
        self.q(
            "DELETE FROM karta.attachments WHERE split_part(original_key, '/', 2) = %s",
            self.layer_id,
        )
        self.q("DELETE FROM karta.jobs WHERE id = ANY(%s::uuid[])", self.jobs)
        self.q("DELETE FROM karta.layers WHERE id = %s", self.layer_id)
        self.admin.close()


@pytest.fixture
def env() -> Iterator[Env]:
    e = Env()
    try:
        yield e
    finally:
        e.close()


def ago(**kw: float) -> datetime:
    return datetime.now(UTC) - timedelta(**kw)


# --- The task ------------------------------------------------------------------------


@pytest.mark.parametrize("status", ["pending", "processing"])
def test_a_photo(env: Env, status: str) -> None:
    data = photo()  # declared as PNG, and it is a JPEG
    attachment_id = env.attachment(data, status)
    result = env.process(attachment_id)
    assert result == {
        "kind": "image",
        "content_type": "image/jpeg",
        "width": 900,
        "height": 600,
    }
    row = env.row(attachment_id)
    assert row is not None
    assert (row["status"], row["kind"], row["content_type"]) == ("ready", "image", "image/jpeg")
    assert (row["width"], row["height"], row["error"]) == (900, 600, None)
    assert row["content_hash"] == hashlib.sha256(data).hexdigest()
    names = {n: f"{n}-{env.jobs[-1]}-1.webp" for n in ("large", "small")}
    names["original"] = f"original-{env.jobs[-1]}-1.jpg"
    assert row["original_key"] == env.key(attachment_id, names["original"])
    assert row["large_key"] == env.key(attachment_id, names["large"])
    assert row["small_key"] == env.key(attachment_id, names["small"])
    assert env.files(attachment_id) == set(names.values())
    sizes = [int(env.storage.head(row[k])["size"]) for k in ("large_key", "small_key")]
    assert row["versions_size"] == sum(sizes)
    assert env.storage.get(row["large_key"])[8:12] == b"WEBP"
    assert env.storage.get(row["original_key"]) == data  # as it came
    job = env.job_row()
    assert (job["status"], job["result"], str(job["layer_id"])) == (
        "succeeded",
        result,
        env.layer_id,
    )


def test_a_pdf(env: Env) -> None:
    attachment_id = env.attachment(PDF)
    env.process(attachment_id)
    row = env.row(attachment_id)
    assert row is not None
    assert (row["status"], row["kind"], row["content_type"]) == ("ready", "pdf", "application/pdf")
    assert (row["large_key"], row["width"], row["versions_size"]) == (None, None, 0)
    assert row["content_hash"] == hashlib.sha256(PDF).hexdigest()
    name = f"original-{env.jobs[-1]}-1.pdf"
    assert row["original_key"] == env.key(attachment_id, name)
    assert env.files(attachment_id) == {name}
    assert env.storage.get(row["original_key"]) == PDF


@pytest.mark.parametrize("when", ["before the commit", "after it"])
@pytest.mark.parametrize("kind", ["image", "pdf"])
def test_nothing_takes_the_place_of_what_was_checked(
    env: Env, monkeypatch: pytest.MonkeyPatch, when: str, kind: str
) -> None:
    """The upload's address works for some minutes after the check (D-187)."""
    data = photo() if kind == "image" else PDF
    attachment_id = env.attachment(data)
    address = env.key(attachment_id, "original")

    def overwrite() -> None:
        env.storage.put(address, b"<script>" + b"x" * 100, "text/html")

    if when == "before the commit":
        env.before_first_put(monkeypatch, overwrite)
    env.process(attachment_id)
    row = env.row(attachment_id)
    assert row is not None and row["original_key"] != address
    assert not env.storage.exists(address)
    if when == "after it":
        overwrite()
        # In the folder of an attachment that is in use, and named by nobody.
        assert env.clean()["deleted_attachment_files"] == 0
        assert env.clean(ahead=True)["deleted_attachment_files"] == 1
    assert not env.storage.exists(address)
    assert env.storage.get(row["original_key"]) == data
    assert len(env.files(attachment_id)) == (3 if kind == "image" else 1)


def test_replaced_while_it_is_read(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    attachment_id = env.attachment(PDF)
    monkeypatch.setattr(env.storage, "get_range", lambda *_: PDF[:-1])
    assert "not the one" in refused(env, attachment_id)


def refused(env: Env, attachment_id: str, **kw: Any) -> str:
    """The message; the job did its work, and no file is left."""
    result = env.process(attachment_id, **kw)
    row, job = env.row(attachment_id), env.job_row()
    assert row is not None
    assert (row["status"], row["error"]) == ("failed", result["refused"])
    assert (job["status"], job["result"], str(job["layer_id"])) == (
        "succeeded",
        result,
        env.layer_id,
    )
    assert env.files(attachment_id) == set()
    return str(result["refused"])


@pytest.mark.parametrize(
    ("data", "says"),
    [
        (b"<script>alert(1)</script>", "Only JPEG, PNG and WebP"),
        (b"\0\0\0\x18ftypheic\0\0\0\0mif1heic", "Save it as JPEG"),
        (b"", "empty"),
        (b"\xff\xd8\xff\xe0 and no more", "can't be read"),
    ],
)
def test_refused(env: Env, data: bytes, says: str) -> None:
    pytest.importorskip("PIL")
    assert says in refused(env, env.attachment(data))


def test_another_file_than_announced_is_refused(env: Env) -> None:
    """The upload address still works after the size was checked."""
    assert "not the one" in refused(env, env.attachment(PDF, size=len(PDF) - 1))
    assert "not the one" in refused(env, env.attachment(PDF, size=len(PDF) + 1))
    assert "did not arrive" in refused(env, env.attachment(None))


def fake_child(monkeypatch: pytest.MonkeyPatch, code: str) -> None:
    monkeypatch.setattr(attachment_files, "picture_args", lambda *_: [sys.executable, "-c", code])


JPEG = b"\xff\xd8\xff\xe0"


def test_a_file_that_breaks_the_decoder(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    fake_child(monkeypatch, "import os, signal; os.kill(os.getpid(), signal.SIGSEGV)")
    assert "can't be read" in refused(env, env.attachment(JPEG))
    fake_child(monkeypatch, "import time; time.sleep(30)")
    assert "too long" in refused(env, env.attachment(JPEG), picture_timeout=0.3)


@pytest.mark.parametrize(
    "code",
    [
        "import no_such_module",  # an image without Pillow
        "import os; os.kill(os.getpid(), 9)",  # the machine is out of memory
        "print('nonsense')",
    ],
)
def test_a_fault_of_ours_keeps_the_file(
    env: Env, monkeypatch: pytest.MonkeyPatch, code: str
) -> None:
    fake_child(monkeypatch, code)
    attachment_id = env.attachment(JPEG)
    with pytest.raises(task.AttachmentError):
        env.process(attachment_id)
    row, job = env.row(attachment_id), env.job_row()
    assert row is not None
    assert (row["status"], row["error"]) == ("failed", task.OUR_FAULT)
    assert job["status"] == "failed" and "the worker's log" in job["error"]
    assert env.files(attachment_id) == {"original"}


def test_storage_that_fails_leaves_no_versions(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    put, calls = env.storage.put_file, []

    def second_fails(*args: Any) -> None:
        calls.append(args)
        put(*args)
        if len(calls) == 2:
            raise OSError("the answer got lost")

    attachment_id = env.attachment(photo())
    monkeypatch.setattr(env.storage, "put_file", second_fails)
    with pytest.raises(task.AttachmentError):
        env.process(attachment_id)
    assert env.files(attachment_id) == {"original"}


def test_deleted_for_good_meanwhile(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    attachment_id = env.attachment(photo())

    def delete() -> None:
        env.storage.delete(env.key(attachment_id, "original"))
        env.q("DELETE FROM karta.attachments WHERE id = %s", attachment_id)

    env.before_first_put(monkeypatch, delete)
    assert env.process(attachment_id) == {"skipped": True}
    assert env.files(attachment_id) == set()
    assert env.job_row()["status"] == "succeeded"


def test_deleted_or_replaced_meanwhile_stays_deleted(
    env: Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    """It can come back with its feature, so its versions are made all the same."""
    attachment_id = env.attachment(photo())
    env.before_first_put(monkeypatch, lambda: env.set(attachment_id, deleted_at=ago(seconds=1)))
    env.process(attachment_id)
    row = env.row(attachment_id)
    assert row is not None and row["status"] == "ready" and row["deleted_at"] is not None


def test_nothing_waits(env: Env) -> None:
    ready = env.done()
    before = env.row(ready)
    assert env.process(ready) == {"skipped": True}
    assert env.row(ready) == before
    assert env.process(str(uuid.uuid4())) == {"skipped": True}
    assert (env.job_row()["status"], str(env.job_row()["layer_id"])) == ("succeeded", env.layer_id)


def test_a_job_started_twice(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    """The queue gives a run to another worker when one goes silent. The first to end wins."""
    attachment_id = env.attachment(photo())
    job_id = env.job(attachment_id)
    env.before_first_put(monkeypatch, lambda: env.process(attachment_id, job_id) and None)
    assert env.process(attachment_id, job_id) == {"status": "cancelled"}
    row = env.row(attachment_id)
    assert row is not None and row["status"] == "ready"
    assert row["large_key"].endswith(f"{job_id}-2.webp")
    assert env.files(attachment_id) == {
        f"original-{job_id}-2.jpg",
        f"large-{job_id}-2.webp",
        f"small-{job_id}-2.webp",
    }


@pytest.mark.parametrize("another", [False, True])
def test_cancelled(env: Env, monkeypatch: pytest.MonkeyPatch, another: bool) -> None:
    attachment_id = env.attachment(photo())
    job_id = env.job(attachment_id)

    def cancel() -> None:
        env.q("UPDATE karta.jobs SET status = 'cancelled' WHERE id = %s", job_id)
        if another:
            env.job(attachment_id)

    env.before_first_put(monkeypatch, cancel)
    assert env.process(attachment_id, job_id) == {"status": "cancelled"}
    row = env.row(attachment_id)
    assert row is not None and row["status"] == ("processing" if another else "failed")
    assert env.files(attachment_id) == {"original"}


# --- The cleanup ---------------------------------------------------------------------


def test_deleted_ones_are_kept_30_days(env: Env) -> None:
    kept, gone = env.done(deleted_at=ago(days=29)), env.done(deleted_at=ago(days=31))
    live = env.done()
    result = env.clean()
    assert (result["deleted_attachments"], result["attachment_errors"]) == (1, 0)
    assert result["bytes"] == 120
    assert env.row(gone) is None and env.files(gone) == set()
    for attachment_id in (kept, live):
        assert env.row(attachment_id) and len(env.files(attachment_id)) == 3


def test_never_ready_ones_go_after_a_day(env: Env) -> None:
    old, young = ago(hours=25), ago(hours=23)
    gone = [
        env.attachment(None, "pending", updated_at=old),
        env.attachment(b"late", "pending", updated_at=old),
        env.attachment(b"kept by a fault", "failed", updated_at=old),
        env.attachment(b"its job is gone", "processing", updated_at=old),
    ]
    kept = [
        env.attachment(b"x", "pending", updated_at=young),
        env.attachment(b"x", "failed", updated_at=young),
        env.done(updated_at=old),
    ]
    # The worker was off for a day; the photo still waits for its turn.
    kept.append(env.attachment(b"x", "processing", updated_at=old))
    env.job(kept[-1])
    assert env.clean()["deleted_attachments"] == len(gone)
    assert [env.row(i) for i in gone] == [None] * len(gone)
    assert all(env.row(i) for i in kept)


@pytest.mark.parametrize("change", ["deleted", "replaced", "other id"])
def test_ones_that_lost_their_feature_go_after_the_grace_period(env: Env, change: str) -> None:
    attachment_id = env.done()
    if change == "deleted":
        env.q("DELETE FROM karta.layers WHERE id = %s", env.layer_id)
    elif change == "replaced":
        env.q("UPDATE karta.layers SET source_table = 'new' WHERE id = %s", env.layer_id)
    else:
        env.q("UPDATE karta.layers SET feature_id_column = 'code' WHERE id = %s", env.layer_id)
    # Someone may still hold a signed address: the grace period starts now.
    assert env.clean()["deleted_attachments"] == 0
    row = env.row(attachment_id)
    assert row is not None and row["deleted_at"] is not None
    env.set(attachment_id, deleted_at=ago(minutes=59))
    assert env.clean()["deleted_attachments"] == 0
    env.set(attachment_id, deleted_at=ago(minutes=61))
    assert env.clean()["deleted_attachments"] == 1
    assert env.row(attachment_id) is None and env.files() == set()


def test_files_no_row_points_at(env: Env) -> None:
    ready = env.done()
    pending = env.attachment(b"just arrived", "pending")
    # What a run that died left beside a photo, and a photo whose row is gone.
    env.storage.put(env.key(ready, "large-y-1.webp"), b"left")
    env.storage.put(env.key(str(uuid.uuid4()), "original"), b"left")
    env.storage.put(f"attachments/{env.layer_id}/readme.txt", b"not ours to judge")
    before = env.files()
    assert env.clean()["deleted_attachment_files"] == 0  # younger than the grace period
    assert env.files() == before
    result = env.clean(ahead=True)
    assert (result["deleted_attachment_files"], result["deleted_attachments"]) == (2, 0)
    assert result["bytes"] == 8
    assert env.files(ready) == {"original", "large-x-1.webp", "small-x-1.webp"}
    assert env.files(pending) == {"original"}
    assert "readme.txt" in env.files()


@pytest.mark.parametrize("status", ["queued", "running"])
def test_files_a_job_is_about_to_name_are_kept(env: Env, status: str) -> None:
    attachment_id = env.attachment(b"uploaded")
    env.storage.put(env.key(attachment_id, "large-y-1.webp"), b"stored a moment ago")
    job_id = env.job(attachment_id, status)
    assert env.clean(ahead=True)["deleted_attachment_files"] == 0
    env.q("UPDATE karta.jobs SET status = 'failed' WHERE id = %s", job_id)
    assert env.clean(ahead=True)["deleted_attachment_files"] == 1
    assert env.files(attachment_id) == {"original"}


def test_storage_errors_are_counted_and_tried_again(
    env: Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    gone = [env.done(deleted_at=ago(days=31)) for _ in range(2)]
    delete, broken = env.storage.delete, env.key(gone[0], "small-x-1.webp")

    def fails(key: str) -> None:
        if key == broken:
            raise OSError("no")
        delete(key)

    monkeypatch.setattr(env.storage, "delete", fails)
    result = env.clean()
    assert (result["deleted_attachments"], result["attachment_errors"]) == (1, 1)
    assert env.row(gone[0]) is not None  # the row still says where its files are
    monkeypatch.setattr(env.storage, "delete", delete)
    assert env.clean()["deleted_attachments"] == 1
    assert env.files() == set()


def test_one_being_restored_is_left_alone(env: Env) -> None:
    attachment_id = env.done(deleted_at=ago(days=31))
    with psycopg.connect(env.admin.info.dsn, password=env.admin.info.password) as conn:
        conn.execute(
            "UPDATE karta.attachments SET deleted_at = NULL WHERE id = %s", (attachment_id,)
        )
        assert env.clean()["deleted_attachments"] == 0
    assert len(env.files(attachment_id)) == 3
    assert env.clean()["deleted_attachments"] == 0
