"""An import of photos from a zip, with PostgreSQL and storage (D-190).

Needs what test_attachments_integration.py needs. karta-app's part, matching the files with
the features, is done by hand here. The tasks run directly, without the queue.
"""

from __future__ import annotations

import hashlib
import io
import json
import sys
import uuid
from collections.abc import Callable, Iterator
from datetime import timedelta
from typing import Any

import psycopg
import pytest
from psycopg import sql
from test_attachments_integration import PDF, ago
from test_attachments_integration import Env as AttachmentEnv
from test_attachments_integration import pytestmark as needs_services
from zips import DEFLATED, Member, backwards, make_zip

from karta_job_types import AttachmentImportJob, AttachmentImportReadJob
from karta_worker import attachment_files, attachment_imports
from karta_worker.attachment_files import Limits
from karta_worker.jobs import JobRecord
from karta_worker.storage import StorageError
from karta_worker.tasks import attachment_import, attachment_import_read

pytestmark = needs_services

GPS = 0x8825


class Killed(BaseException):
    """The worker is gone, in the middle of something: no handler of ours runs."""


def pdf(text: str) -> bytes:
    return PDF + text.encode()


def photo(colour: int = 0, *, gps: bool = False) -> bytes:
    image = pytest.importorskip("PIL.Image")
    exif = image.Exif()
    if gps:
        exif.get_ifd(GPS).update({1: "N", 2: (52.0, 30.0, 0.0), 3: "E", 4: (13.0, 24.0, 0.0)})
        exif[0x010F] = "SecretCamera"
    out = io.BytesIO()
    image.new("RGB", (640, 480), (colour, 90, 30)).save(out, "JPEG", exif=exif)
    return out.getvalue()


class Env(AttachmentEnv):
    def __init__(self) -> None:
        super().__init__()
        self.tables: list[str] = []
        self.uploads: list[str] = []
        self.import_id = ""
        self.make_table(self.table)

    def make_table(self, name: str, id_type: str = "bigint", ids: tuple[Any, ...] = ()) -> None:
        table = sql.Identifier("karta_data", name)
        with self.db.connect() as conn:  # the worker's own, as an ingest makes it
            conn.execute(
                sql.SQL("CREATE TABLE {} (karta_fid {} PRIMARY KEY)").format(
                    table, sql.SQL(id_type)
                )
            )
            for i in ids or range(1, 10):
                conn.execute(sql.SQL("INSERT INTO {} VALUES (%s)").format(table), (i,))
        self.tables.append(name)

    def replace(self) -> None:
        """New data for the layer, with the same numbers for other features."""
        new = f"{self.table}_{uuid.uuid4().hex[:6]}"
        self.make_table(new)
        self.q("UPDATE karta.layers SET source_table = %s WHERE id = %s", new, self.layer_id)

    def zip(self, data: bytes, status: str = "reading") -> str:
        """An import whose zip has arrived."""
        upload_id = str(uuid.uuid4())
        self.uploads.append(upload_id)
        self.storage.put(f"uploads/{upload_id}/photos.zip", data)
        self.q(
            "INSERT INTO karta.uploads (id, storage_key, filename, size, content_type, status, "
            "for_attachments) VALUES (%s, %s, 'photos.zip', %s, 'application/zip', 'uploaded', "
            "true)",
            upload_id,
            f"uploads/{upload_id}/photos.zip",
            len(data),
        )
        self.import_id = str(uuid.uuid4())
        self.q(
            "INSERT INTO karta.attachment_imports (id, layer_id, source_table, id_column, "
            "upload_id, filename, status) SELECT %s, id, source_table, "
            "coalesce(feature_id_column, primary_key), %s, 'photos.zip', "
            "%s::karta.attachment_import_status FROM karta.layers WHERE id = %s",
            self.import_id,
            upload_id,
            status,
            self.layer_id,
        )
        return self.import_id

    @property
    def zip_key(self) -> str:
        return f"uploads/{self.uploads[-1]}/photos.zip"

    def import_job(self, kind: str) -> str:
        job_id = str(uuid.uuid4())
        self.q(
            "INSERT INTO karta.jobs (id, type, status, payload, layer_id, upload_id) "
            "VALUES (%s, %s, 'queued', %s::jsonb, %s, %s)",
            job_id,
            kind,
            json.dumps({"job_id": job_id, "import_id": self.import_id}),
            self.layer_id,
            self.uploads[-1],
        )
        self.jobs.append(job_id)
        return job_id

    def read(self, job_id: str | None = None, **kw: Any) -> dict[str, Any]:
        job_id = job_id or self.import_job("attachment_import_read")
        payload = AttachmentImportReadJob.model_validate(
            {"job_id": job_id, "import_id": self.import_id}
        )
        return attachment_import_read.run(payload, db=self.db, storage=self.storage, **kw)

    def start(self, features: dict[str, Any]) -> str:
        """As karta-app does when the person says so: path -> feature."""
        for path, feature in features.items():
            self.q(
                "UPDATE karta.attachment_import_files SET status = 'matched', feature_id = %s "
                "WHERE import_id = %s AND path = %s AND status = 'found'",
                str(feature),
                self.import_id,
                path,
            )
        self.q(
            "UPDATE karta.attachment_import_files SET status = 'unmatched' "
            "WHERE import_id = %s AND status = 'found'",
            self.import_id,
        )
        self.q(
            "UPDATE karta.attachment_imports SET status = 'importing' WHERE id = %s", self.import_id
        )
        return self.import_job("attachment_import")

    def add(self, job_id: str, **kw: Any) -> dict[str, Any]:
        payload = AttachmentImportJob.model_validate(
            {"job_id": job_id, "import_id": self.import_id}
        )
        kw.setdefault("limits", Limits(per_feature=5))
        return attachment_import.run(payload, db=self.db, storage=self.storage, **kw)

    def ready(self, files: dict[str, bytes], features: dict[str, Any]) -> str:
        """A zip that was read and matched; returns the import's job."""
        self.zip(make_zip(*(Member(name, data) for name, data in files.items())))
        assert self.read()["files"] == len(files)
        return self.start(features)

    def imported(self) -> dict[str, Any]:
        return self.q("SELECT * FROM karta.attachment_imports WHERE id = %s", self.import_id)[0]

    def listed(self) -> list[dict[str, Any]]:
        return self.q(
            "SELECT * FROM karta.attachment_import_files WHERE import_id = %s ORDER BY n",
            self.import_id,
        )

    def outcome(self) -> dict[str, str]:
        return {row["path"]: row["status"] for row in self.listed()}

    def attached(self) -> list[tuple[str, str]]:
        """(feature, file name) of what is live, in the order people see."""
        rows = self.q(
            "SELECT feature_id, filename FROM karta.attachments WHERE layer_id = %s "
            "AND status = 'ready' AND deleted_at IS NULL ORDER BY feature_id, position",
            self.layer_id,
        )
        return [(r["feature_id"], r["filename"]) for r in rows]

    def assert_whole(self) -> None:
        """Every row has its files, and no other file is there."""
        rows = self.q(
            "SELECT original_key, large_key, small_key FROM karta.attachments WHERE layer_id = %s",
            self.layer_id,
        )
        keys = {k for row in rows for k in row.values() if k}
        assert {f"attachments/{self.layer_id}/{f}" for f in self.files()} == keys

    def assert_zip_gone(self) -> None:
        assert not self.storage.exists(self.zip_key)
        # The row stays for a while: karta-app deletes what still arrives for an aborted one.
        (row,) = self.q("SELECT * FROM karta.uploads WHERE id = %s", self.uploads[-1])
        assert (row["status"], row["storage_key"]) == ("aborted", self.zip_key)
        assert row["updated_at"] > ago(minutes=5)

    def at_insert(self, monkeypatch: pytest.MonkeyPatch, nth: int, do: Callable[[], Any]) -> None:
        """``do`` right before the nth file's transaction: it is unpacked, looked at, stored."""
        settle, calls = attachment_import.AttachmentImport.transaction, []

        def transaction(run: Any, work: Any) -> Any:
            if work.__qualname__.startswith("AttachmentImport._add.<locals>"):
                calls.append(work)
                if len(calls) == nth:
                    do()
            return settle(run, work)

        monkeypatch.setattr(attachment_import.AttachmentImport, "transaction", transaction)

    def close(self) -> None:
        self.q(
            "DELETE FROM karta.attachments WHERE split_part(original_key, '/', 2) = %s",
            self.layer_id,
        )
        for upload_id in self.uploads:
            self.storage.delete(f"uploads/{upload_id}/photos.zip")
        self.q("DELETE FROM karta.attachment_imports WHERE layer_id = %s", self.layer_id)
        self.q("DELETE FROM karta.jobs WHERE id = ANY(%s::uuid[])", self.jobs)
        self.q("DELETE FROM karta.uploads WHERE id = ANY(%s::uuid[])", self.uploads)
        for name in self.tables:
            self.q(sql.SQL("DROP TABLE {}").format(sql.Identifier("karta_data", name)))
        super().close()


@pytest.fixture
def env() -> Iterator[Env]:
    e = Env()
    try:
        yield e
    finally:
        e.close()


def raising(error: BaseException) -> Callable[..., Any]:
    def fails(*_: Any, **__: Any) -> Any:
        raise error

    return fails


# --- Reading the zip ---------------------------------------------------------------------------


def test_the_list(env: Env) -> None:
    good = pdf("good")
    env.zip(
        make_zip(
            Member("photos/", b""),
            Member("photos/A-12_1.pdf", good, DEFLATED),
            Member("photos/Straße/x\0\x07.jpg".encode("cp437"), photo()),
            Member("photos/.DS_Store", b"x"),
            Member("photos/note.txt", b"hello"),
            Member("photos/i.heic", b"\0\0\0\x18ftypheic\0\0\0\0"),
            Member("photos/empty.jpg", b""),
            Member("photos/film.mp4", b"\0" * 3000),
            Member("photos/large.pdf", pdf("x" * 30_000), DEFLATED),
            Member("photos/secret.jpg", b"x", flags=1),
            Member("photos/broken.pdf", pdf("broken"), crc=1),
            Member("photos/" + "d/" * 600 + "x.pdf", good),
            Member("photos/zip.zip", make_zip(Member("a.pdf", good))),
        )
    )
    result = env.read(limits=Limits(max_bytes=20_000))
    assert result == {"files": 11, "unusable": 9}
    rows = env.listed()
    assert [r["n"] for r in rows] == [1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12]
    first, second, *rest = rows
    assert (first["path"], first["size"]) == ("photos/A-12_1.pdf", len(good))
    assert first["content_hash"] == hashlib.sha256(good).hexdigest()
    assert first["value_names"] == ["A-12_1", "A-12"]
    assert first["folder_names"] == ["photos"]
    assert (first["file_names"], first["status"]) == (["A-12_1.pdf"], "found")
    assert (second["path"], second["value_names"]) == ("photos/Straße/x.jpg", ["x"])
    assert second["folder_names"] == ["Straße", "photos"]
    says = [
        *("Only JPEG", "Save it as JPEG", "empty", "Only JPEG", "larger than", "password"),
        *("damaged", "longer than 1,000", "Only JPEG"),
    ]
    for row, problem in zip(rest, says, strict=True):
        assert row["status"] == "unusable" and problem in row["problem"], row["path"]
        assert (row["content_hash"], row["value_names"], row["file_names"]) == (None, [], [])
        assert row["folder_names"] == []
    assert env.imported()["status"] == "preview"
    assert env.imported()["finished_at"] is None
    job = env.job_row()
    assert (job["status"], job["result"], job["progress"]) == ("succeeded", result, 1)
    assert env.storage.exists(env.zip_key)


@pytest.mark.parametrize(
    ("data", "says"),
    [
        (b"no zip", "not a zip"),
        (make_zip(Member("a/", b"")), "no files"),
        (make_zip(Member("a.pdf", b"x", flags=1), Member("b.pdf", b"x", flags=1)), "password"),
        (make_zip(*(Member(f"{i}.pdf", pdf("x" * 900), DEFLATED) for i in range(9))), "16 GB"),
    ],
)
def test_refused_as_a_whole(env: Env, data: bytes, says: str) -> None:
    env.zip(data)
    result = env.read(max_unpacked=5000)
    row = env.imported()
    assert says in result["refused"]
    assert (row["status"], row["error"]) == ("failed", result["refused"])
    assert row["finished_at"] is not None
    assert env.job_row()["status"] == "succeeded"
    env.assert_zip_gone()


def test_read_again_after_a_crash(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(attachment_import_read, "BATCH", 2)
    env.zip(make_zip(*(Member(f"{i}.pdf", pdf(str(i))) for i in range(7))))
    job_id = env.import_job("attachment_import_read")
    check, calls = attachment_import_read.AttachmentImportRead._check, []

    def dies(run: Any, *args: Any) -> Any:
        calls.append(args)
        if len(calls) == 6:
            raise Killed
        return check(run, *args)

    monkeypatch.setattr(attachment_import_read.AttachmentImportRead, "_check", dies)
    with pytest.raises(Killed):
        env.read(job_id)
    assert len(env.listed()) == 4
    assert env.read(job_id) == {"files": 7, "unusable": 0}
    assert len(env.listed()) == 7
    assert env.job_row()["attempts"] == 2


def test_a_directory_that_runs_backwards(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    """Each file is read where the last one ended, and keeps its number in the directory."""
    env.zip(backwards(make_zip(*(Member(f"{i}.pdf", pdf(str(i))) for i in range(5)))))
    check, read = attachment_import_read.AttachmentImportRead._check, []

    def watched(run: Any, *args: Any) -> Any:
        read.append(args[1].path)
        return check(run, *args)

    monkeypatch.setattr(attachment_import_read.AttachmentImportRead, "_check", watched)
    env.read()
    assert read == [f"{i}.pdf" for i in range(5)]
    assert [(r["n"], r["path"]) for r in env.listed()] == [(i, f"{4 - i}.pdf") for i in range(5)]


def test_read_twice_at_once(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    """The first run was only silent, not gone: it must not write beside the second."""
    monkeypatch.setattr(attachment_import_read, "BATCH", 2)
    env.zip(make_zip(*(Member(f"{i}.pdf", pdf(str(i))) for i in range(7))))
    job_id = env.import_job("attachment_import_read")
    check, second = attachment_import_read.AttachmentImportRead._check, []

    def slow(run: Any, *args: Any) -> Any:
        if run.job.attempt == 1 and args[1].n == 5 and not second:
            second.append(env.read(job_id))
        return check(run, *args)

    monkeypatch.setattr(attachment_import_read.AttachmentImportRead, "_check", slow)
    assert env.read(job_id) == {"status": "cancelled"}
    assert second == [{"files": 7, "unusable": 0}]
    assert len(env.listed()) == 7
    assert env.imported()["status"] == "preview"
    assert env.storage.exists(env.zip_key)


def test_given_up_while_it_is_read(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    env.zip(make_zip(Member("a.pdf", PDF)))
    check = attachment_import_read.AttachmentImportRead._check

    def meanwhile(run: Any, *args: Any) -> Any:
        env.q("DELETE FROM karta.attachment_imports WHERE id = %s", env.import_id)
        return check(run, *args)

    monkeypatch.setattr(attachment_import_read.AttachmentImportRead, "_check", meanwhile)
    assert env.read() == {"skipped": True}
    assert env.job_row()["status"] == "succeeded"
    env.assert_zip_gone()


def test_nothing_waits_to_be_read(env: Env) -> None:
    env.zip(make_zip(Member("a.pdf", PDF)), status="preview")
    assert env.read() == {"skipped": True}
    assert env.listed() == []
    assert env.storage.exists(env.zip_key)


def test_storage_that_fails_while_it_is_read(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    env.zip(make_zip(Member("a.pdf", PDF)))
    monkeypatch.setattr(env.storage, "get_range", raising(OSError("no")))
    job_id = env.import_job("attachment_import_read")
    with pytest.raises(attachment_imports.Interrupted):
        env.read(job_id)  # the next attempt may have more luck
    assert (env.imported()["status"], env.job_row()["status"]) == ("reading", "running")
    with pytest.raises(attachment_imports.ImportFailed):
        env.read(job_id, last_try=True)
    row = env.imported()
    assert (row["status"], env.job_row()["status"]) == ("failed", "failed")
    assert "Upload it again" in row["error"]
    env.assert_zip_gone()


@pytest.mark.parametrize("cancelled", [False, True])
def test_reading_is_stopped(env: Env, cancelled: bool) -> None:
    """By the queue's time limit, or because the job was cancelled."""
    env.zip(make_zip(Member("a.pdf", PDF)))
    job_id = env.import_job("attachment_import_read")

    def stop() -> bool:
        if cancelled:
            env.q("UPDATE karta.jobs SET status = 'cancelled' WHERE id = %s", job_id)
        return True

    env.read(job_id, stop=stop)
    assert env.job_row()["status"] == ("cancelled" if cancelled else "failed")
    assert env.imported()["status"] == "failed"
    env.assert_zip_gone()


# --- Adding the files ----------------------------------------------------------------------------


def test_an_import(env: Env) -> None:
    data = photo(gps=True)
    assert b"SecretCamera" in data
    by_hand = env.attachment(PDF, "ready", kind="pdf", feature_id="2", position=4)
    env.set(by_hand, original_key=env.key(by_hand, "original"))
    user = str(uuid.uuid4())
    env.q(
        "INSERT INTO karta.users (id, name, email, role) VALUES (%s, 'U', %s, 'viewer')",
        user,
        f"{user}@x.example",
    )
    try:
        job_id = env.ready(
            {"b/2.jpg": data, "a/2.pdf": pdf("two"), "1.pdf": pdf("one"), "no.pdf": pdf("no")},
            {"b/2.jpg": 2, "a/2.pdf": 2, "1.pdf": 1},
        )
        env.q(
            "UPDATE karta.attachment_imports SET created_by = %s WHERE id = %s", user, env.import_id
        )
        assert env.add(job_id) == {"added": 3, "skipped": 0, "refused": 0}
        assert env.outcome() == {
            **{"b/2.jpg": "added", "a/2.pdf": "added", "1.pdf": "added"},
            "no.pdf": "unmatched",
        }
        assert env.attached() == [
            ("1", "1.pdf"),
            ("2", "photo.png"),
            ("2", "2.pdf"),
            ("2", "2.jpg"),
        ]
        row = env.q(
            "SELECT * FROM karta.attachments WHERE layer_id = %s AND filename = '2.jpg'",
            env.layer_id,
        )[0]
        attachment_id = str(row["id"])
        assert (row["kind"], row["content_type"], row["position"]) == ("image", "image/jpeg", 6)
        assert (row["width"], row["height"], row["size"]) == (640, 480, len(data))
        assert (row["source_table"], row["id_column"]) == (env.table, "karta_fid")
        assert (str(row["import_id"]), str(row["created_by"])) == (env.import_id, user)
        assert row["content_hash"] == hashlib.sha256(data).hexdigest()
        assert row["original_key"] == env.key(attachment_id, f"original-{job_id}-1.jpg")
        assert row["large_key"] == env.key(attachment_id, f"large-{job_id}-1.webp")
        assert env.storage.get(row["original_key"]) == data
        image = pytest.importorskip("PIL.Image")
        for key in (row["large_key"], row["small_key"]):
            version = env.storage.get(key)
            assert b"SecretCamera" not in version
            assert not image.open(io.BytesIO(version)).getexif()
        env.assert_whole()
        done = env.imported()
        assert (done["status"], done["error"]) == ("done", None)
        assert done["finished_at"] is not None
        assert (env.job_row()["status"], env.job_row()["progress"]) == ("succeeded", 1)
        env.assert_zip_gone()
    finally:
        env.q("DELETE FROM karta.users WHERE id = %s", user)


def test_the_same_zip_again_adds_nothing(env: Env) -> None:
    """Also when the feature is full; and what doesn't fit is refused."""
    files = {f"{i}.pdf": pdf(str(i)) for i in range(4)}
    limits = Limits(per_feature=3)
    assert env.add(env.ready(files, dict.fromkeys(files, 1)), limits=limits) == {
        **{"added": 3, "skipped": 0},
        "refused": 1,
    }
    assert "as many" in env.listed()[3]["problem"]
    before = env.attached()
    assert len(before) == 3
    assert env.add(env.ready(files, dict.fromkeys(files, 1)), limits=limits) == {
        **{"added": 0, "skipped": 3},
        "refused": 1,
    }
    assert env.attached() == before
    assert [r["reason"] for r in env.listed()] == [*["existing"] * 3, None]
    env.assert_whole()


def test_the_same_content_twice(env: Env) -> None:
    files = {"a.pdf": PDF, "b.pdf": PDF, "c.pdf": PDF}
    job_id = env.ready(files, {"a.pdf": 1, "b.pdf": 1, "c.pdf": 2})
    assert env.add(job_id) == {"added": 2, "skipped": 1, "refused": 0}
    assert env.attached() == [("1", "a.pdf"), ("2", "c.pdf")]
    assert [r["reason"] for r in env.listed()] == [None, "repeated", None]


def test_a_deleted_one_can_come_back(env: Env) -> None:
    env.add(env.ready({"a.pdf": PDF}, {"a.pdf": 1}))
    env.q("UPDATE karta.attachments SET deleted_at = now() WHERE layer_id = %s", env.layer_id)
    assert env.add(env.ready({"a.pdf": PDF}, {"a.pdf": 1}))["added"] == 1


FILES = {f"{i}.pdf": pdf(str(i)) for i in range(1, 6)}
FEATURES = {f"{i}.pdf": i for i in range(1, 6)}


def test_replaced_before_it_begins(env: Env) -> None:
    job_id = env.ready(FILES, FEATURES)
    env.replace()
    result = env.add(job_id)
    assert result["added"] == 0
    assert env.imported()["error"] == attachment_imports.REPLACED
    assert env.imported()["status"] == "failed"
    assert env.attached() == []
    assert env.files() == set()
    env.assert_zip_gone()


def test_replaced_in_the_middle(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    """At the worst moment: the third file is stored and about to be added."""
    job_id = env.ready(FILES, FEATURES)
    env.at_insert(monkeypatch, 3, env.replace)
    env.add(job_id)
    row = env.imported()
    assert (row["status"], row["error"]) == ("failed", attachment_imports.REPLACED)
    rows = env.q(
        "SELECT source_table, feature_id FROM karta.attachments WHERE layer_id = %s", env.layer_id
    )
    # They belong to the old table, so nobody sees them on the new one's features.
    assert {(r["source_table"], r["feature_id"]) for r in rows} == {
        *((env.table, "1"), (env.table, "2"))
    }
    env.assert_whole()
    assert list(env.outcome().values()) == ["added", "added", "matched", "matched", "matched"]


def test_a_replace_waits_for_the_file_being_added(
    env: Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    job_id = env.ready({"1.pdf": PDF}, {"1.pdf": 1})
    exists, refused = attachment_import.AttachmentImport._feature_exists, []

    def meanwhile(run: Any, *args: Any) -> bool:
        with psycopg.connect(env.admin.info.dsn, password=env.admin.info.password) as conn:
            conn.execute("SET lock_timeout = '200ms'")
            try:
                conn.execute("SELECT 1 FROM karta.layers WHERE id = %s FOR UPDATE", (env.layer_id,))
            except psycopg.errors.LockNotAvailable:
                refused.append(True)
        return exists(run, *args)

    monkeypatch.setattr(attachment_import.AttachmentImport, "_feature_exists", meanwhile)
    assert env.add(job_id)["added"] == 1
    assert refused == [True]


def test_a_feature_deleted_meanwhile(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    job_id = env.ready(FILES, FEATURES)
    table = sql.Identifier("karta_data", env.table)
    env.at_insert(
        monkeypatch,
        2,
        lambda: env.q(sql.SQL("DELETE FROM {} WHERE karta_fid IN (2, 4)").format(table)),
    )
    assert env.add(job_id) == {"added": 3, "skipped": 0, "refused": 2}
    assert [f for f, _ in env.attached()] == ["1", "3", "5"]
    assert "deleted" in env.listed()[1]["problem"]
    env.assert_whole()


@pytest.mark.parametrize(
    ("id_type", "ids"),
    [
        ("text", ("a'b", "ä")),
        ("character varying(20)", ("x", "%s")),
        ("integer", (5, -6)),
        ("uuid", (str(uuid.UUID(int=1)), str(uuid.UUID(int=2)))),
    ],
)
def test_kinds_of_feature_ids(env: Env, id_type: str, ids: tuple[Any, ...]) -> None:
    name = f"{env.table}_ids"
    env.make_table(name, id_type, ids)
    env.q("UPDATE karta.layers SET source_table = %s WHERE id = %s", name, env.layer_id)
    job_id = env.ready({"a.pdf": PDF, "b.pdf": PDF}, {"a.pdf": ids[0], "b.pdf": ids[1]})
    assert env.add(job_id)["added"] == 2
    assert {f for f, _ in env.attached()} == {str(i) for i in ids}


@pytest.mark.parametrize("how", ["other files", "no zip", "gone"])
def test_the_zip_is_replaced_after_it_was_read(env: Env, how: str) -> None:
    """The address it was sent to may still work."""
    job_id = env.ready(FILES, FEATURES)
    if how == "gone":
        env.storage.delete(env.zip_key)
    else:
        files = {**FILES, "2.pdf": pdf("X"), "3.pdf": b"<script>"}
        del files["5.pdf"]
        other = make_zip(*(Member(n, d) for n, d in files.items()))
        env.storage.put(env.zip_key, other if how == "other files" else b"no zip")
    result = env.add(job_id)
    if how == "other files":
        assert result == {"added": 2, "skipped": 0, "refused": 3}
        assert all("not the one" in env.listed()[i]["problem"] for i in (1, 2, 4))
        assert env.attached() == [("1", "1.pdf"), ("4", "4.pdf")]
    else:
        assert env.imported()["status"] == "failed" and env.attached() == []
    env.assert_whole()


def test_a_photo_that_is_broken_and_the_others(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    pytest.importorskip("PIL")
    files = {"1.jpg": b"\xff\xd8\xff\xe0 and no more", "2.jpg": photo()}
    job_id = env.ready(files, {"1.jpg": 1, "2.jpg": 2})
    assert env.add(job_id) == {"added": 1, "skipped": 0, "refused": 1}
    assert "can't be read" in env.listed()[0]["problem"]
    env.assert_whole()


def test_a_fault_of_ours_with_one_file(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    job_id = env.ready({"1.jpg": photo(), "2.pdf": PDF}, {"1.jpg": 1, "2.pdf": 2})
    monkeypatch.setattr(
        attachment_files,
        "picture_args",
        lambda *_: [sys.executable, "-c", "import os; os.kill(os.getpid(), 9)"],
    )
    assert env.add(job_id) == {"added": 1, "skipped": 0, "refused": 1}
    assert env.listed()[0]["problem"] == attachment_import.FAULT


def test_faults_without_end(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(attachment_import, "MAX_FAULTS", 3)
    monkeypatch.setattr(attachment_files, "look", raising(RuntimeError("a bug")))
    with pytest.raises(attachment_imports.ImportFailed):
        env.add(env.ready(FILES, FEATURES))
    assert list(env.outcome().values()) == ["refused", "refused", *["matched"] * 3]


@pytest.mark.parametrize("how", ["slow", "never ready"])
def test_slow_pictures_end_the_import(env: Env, monkeypatch: pytest.MonkeyPatch, how: str) -> None:
    monkeypatch.setattr(attachment_import, "MAX_SLOW", 2)
    files = {f"{i}.jpg": photo(i) for i in range(1, 6)}
    job_id = env.ready(files, {f"{i}.jpg": i for i in range(1, 6)})
    if how == "slow":
        monkeypatch.setattr(attachment_import, "SLOW_SECONDS", 0.0)
        result = env.add(job_id)
        counts = {"added": 2, "skipped": 0, "refused": 0}
    else:
        sleep = [sys.executable, "-c", "import time; time.sleep(60)"]
        monkeypatch.setattr(attachment_files, "picture_args", lambda *_: sleep)
        result = env.add(job_id, picture_timeout=0.3)
        counts = {"added": 0, "skipped": 0, "refused": 2}
    assert result == {"refused": attachment_import.TOO_SLOW, **counts}
    row = env.imported()
    assert (row["status"], row["error"]) == ("failed", attachment_import.TOO_SLOW)
    env.assert_whole()
    env.assert_zip_gone()
    assert env.imported()["status"] == "failed"


@pytest.mark.parametrize("nth", [1, 3, 5])
def test_killed_before_a_file_is_added(env: Env, monkeypatch: pytest.MonkeyPatch, nth: int) -> None:
    job_id = env.ready(FILES, FEATURES)
    with monkeypatch.context() as m:
        # Killed for good: nothing is tidied up.
        m.setattr(attachment_import.AttachmentImport, "_delete", lambda *_: None)
        env.at_insert(m, nth, raising(Killed()))
        with pytest.raises(Killed):
            env.add(job_id)
    assert len(env.attached()) == nth - 1
    assert env.imported()["status"] == "importing"
    assert env.add(job_id) == {"added": 5, "skipped": 0, "refused": 0}
    assert env.attached() == [(str(i), f"{i}.pdf") for i in range(1, 6)]
    # What it had stored is named by nobody, and goes with the cleanup.
    assert len(env.files()) == 6
    assert env.clean(ahead=True)["deleted_attachment_files"] == 1
    env.assert_whole()


def test_killed_after_a_file_is_added(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    job_id = env.ready(FILES, FEATURES)
    with monkeypatch.context() as m:

        def progress(*_: Any, **__: Any) -> bool:
            if env.attached() == [("1", "1.pdf"), ("2", "2.pdf")]:
                raise Killed
            return True

        m.setattr(JobRecord, "progress", progress)
        with pytest.raises(Killed):
            env.add(job_id)
    assert len(env.attached()) == 2
    assert env.add(job_id)["added"] == 5
    assert env.attached() == [(str(i), f"{i}.pdf") for i in range(1, 6)]
    env.assert_whole()


def test_the_answer_to_a_commit_is_lost(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    """The file was added, and we were told that the connection broke."""
    job_id = env.ready(FILES, FEATURES)
    transaction, calls = attachment_import.AttachmentImport.transaction, []

    def breaks(run: Any, work: Any) -> Any:
        done = transaction(run, work)
        if work.__qualname__.startswith("AttachmentImport._add.<locals>"):
            calls.append(done)
            if len(calls) == 2:
                raise psycopg.OperationalError("the connection is lost")
        return done

    monkeypatch.setattr(attachment_import.AttachmentImport, "transaction", breaks)
    with pytest.raises(attachment_imports.Interrupted):
        env.add(job_id)
    assert len(env.attached()) == 2
    env.assert_whole()  # the second one's files are still there
    assert (env.job_row()["status"], env.imported()["status"]) == ("running", "importing")
    assert env.add(job_id) == {"added": 5, "skipped": 0, "refused": 0}
    env.assert_whole()


def test_two_runs_at_once(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    """The first was only silent. It wakes up with a file stored and ready to add."""
    job_id = env.ready(FILES, FEATURES)
    second: list[Any] = []
    env.at_insert(monkeypatch, 2, lambda: second.append(env.add(job_id)))
    assert env.add(job_id) == {"status": "cancelled"}
    assert second == [{"added": 5, "skipped": 0, "refused": 0}]
    assert env.attached() == [(str(i), f"{i}.pdf") for i in range(1, 6)]
    assert env.imported()["status"] == "done"
    env.assert_whole()


def test_out_of_time_and_on_again(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    job_id = env.ready(FILES, FEATURES)
    with monkeypatch.context() as m:
        now = attachment_import.time.monotonic()
        env.at_insert(
            m, 2, lambda: m.setattr(attachment_import.time, "monotonic", lambda: now + 10**6)
        )
        with pytest.raises(attachment_imports.Interrupted):
            env.add(job_id)
    assert (env.job_row()["status"], env.imported()["status"]) == ("running", "importing")
    assert len(env.attached()) == 2
    assert env.add(job_id)["added"] == 5
    assert len(env.attached()) == 5


def test_out_of_time_at_the_last_try(env: Env) -> None:
    job_id = env.ready(FILES, FEATURES)
    assert env.add(job_id, last_try=True, time_left=timedelta(seconds=-1)) == {"status": "stopped"}
    assert (env.job_row()["status"], env.imported()["status"]) == ("failed", "failed")
    assert "took too long" in env.imported()["error"]
    env.assert_zip_gone()


def test_stopped_by_a_person(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    job_id = env.ready(FILES, FEATURES)

    def stop() -> None:
        env.q(
            "UPDATE karta.attachment_imports SET status = 'stopped', finished_at = now() "
            "WHERE id = %s",
            env.import_id,
        )
        env.q("UPDATE karta.jobs SET status = 'cancelled' WHERE id = %s", job_id)

    env.at_insert(monkeypatch, 3, stop)
    assert env.add(job_id) == {"status": "cancelled"}
    assert len(env.attached()) == 2
    assert env.imported()["status"] == "stopped"
    env.assert_whole()
    env.assert_zip_gone()


def test_the_layer_is_deleted_meanwhile(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    job_id = env.ready(FILES, FEATURES)
    env.at_insert(
        monkeypatch, 2, lambda: env.q("DELETE FROM karta.layers WHERE id = %s", env.layer_id)
    )
    assert env.add(job_id) == {"skipped": True}
    assert len(env.files()) == 1  # the first one's, which goes with its layer
    env.assert_zip_gone()


@pytest.mark.parametrize("last", [False, True])
@pytest.mark.parametrize(
    "error",
    [
        *(OSError("lost"), StorageError("lost")),
        *(psycopg.OperationalError("lost"), psycopg.InterfaceError("lost")),
    ],
)
def test_one_fault_from_outside(
    env: Env, monkeypatch: pytest.MonkeyPatch, error: Exception, last: bool
) -> None:
    """The next attempt goes on; only the last one ends the import."""
    job_id = env.ready(FILES, FEATURES)
    put, calls = env.storage.put_file, []

    def third_fails(*args: Any) -> None:
        put(*args)
        calls.append(args)
        if len(calls) == 3:
            raise error

    monkeypatch.setattr(env.storage, "put_file", third_fails)
    with pytest.raises(attachment_imports.ImportFailed if last else attachment_imports.Interrupted):
        env.add(job_id, last_try=last)
    assert len(env.attached()) == 2
    if last:
        assert (env.job_row()["status"], env.imported()["status"]) == ("failed", "failed")
        env.assert_zip_gone()
        return
    assert (env.job_row()["status"], env.imported()["status"]) == ("running", "importing")
    assert env.add(job_id) == {"added": 5, "skipped": 0, "refused": 0}
    assert len(env.attached()) == 5


@pytest.mark.parametrize("how", ["fault", "out of time"])
def test_killed_while_it_fails(env: Env, monkeypatch: pytest.MonkeyPatch, how: str) -> None:
    """The job never fails alone: nobody would free the import then."""
    job_id = env.ready(FILES, FEATURES)
    fail = JobRecord.fail

    def dies(job: JobRecord, *args: Any) -> bool:
        fail(job, *args)
        raise Killed

    monkeypatch.setattr(JobRecord, "fail", dies)
    if how == "fault":
        monkeypatch.setattr(attachment_import.AttachmentImport, "_add_all", raising(ValueError()))
    with pytest.raises(Killed):
        env.add(job_id, last_try=True, time_left=timedelta(seconds=-1))
    assert (env.job_row()["status"], env.imported()["status"]) == ("running", "importing")


def test_a_database_that_is_gone_is_tried_again(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    job_id = env.ready(FILES, FEATURES)
    with monkeypatch.context() as m:
        env.at_insert(
            m,
            2,
            lambda: m.setattr(env.db, "connect", raising(psycopg.OperationalError("refused"))),
        )
        with pytest.raises(attachment_imports.Interrupted):
            env.add(job_id)
    assert env.job_row()["status"] == "running"
    assert env.add(job_id)["added"] == 5
    assert len(env.attached()) == 5


def test_a_busy_database_is_asked_again(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    job_id = env.ready({"1.pdf": PDF}, {"1.pdf": 1})
    settle, calls = attachment_import.AttachmentImport._settle, []

    def deadlocks(run: Any, *args: Any) -> bool:
        calls.append(args)
        settled = settle(run, *args)
        if len(calls) == 1:
            raise psycopg.errors.DeadlockDetected
        return settled

    monkeypatch.setattr(attachment_import.AttachmentImport, "_settle", deadlocks)
    assert env.add(job_id)["added"] == 1
    assert (len(calls), len(env.attached())) == (2, 1)


# --- The cleanup ---------------------------------------------------------------------


def age(env: Env, **columns: Any) -> None:
    for name, value in columns.items():
        for table, id_ in (("attachment_imports", env.import_id), ("uploads", env.uploads[-1])):
            if table == "uploads" and name != "updated_at":
                continue
            env.q(
                sql.SQL("UPDATE karta.{} SET {} = %s WHERE id = %s").format(
                    sql.Identifier(table), sql.Identifier(name)
                ),
                value,
                id_,
            )


@pytest.mark.parametrize("status", ["uploading", "reading", "preview"])
def test_an_import_nobody_answers_goes_after_a_day(env: Env, status: str) -> None:
    data = make_zip(Member("a.pdf", PDF))
    env.zip(data, status)
    age(env, updated_at=ago(hours=23))
    assert env.clean()["deleted_attachment_imports"] == 0
    age(env, updated_at=ago(hours=25))
    if status == "reading":
        job_id = env.import_job("attachment_import_read")
        assert env.clean()["deleted_attachment_imports"] == 0
        env.q("UPDATE karta.jobs SET status = 'failed' WHERE id = %s", job_id)
    result = env.clean()
    assert (result["deleted_attachment_imports"], result["deleted_attachment_zips"]) == (1, 1)
    assert result["bytes"] == len(data)
    assert env.q("SELECT 1 FROM karta.attachment_imports WHERE id = %s", env.import_id) == []
    env.assert_zip_gone()


def test_a_running_import_is_never_cleaned_up(env: Env) -> None:
    job_id = env.ready({"1.pdf": PDF}, {"1.pdf": 1})
    age(env, updated_at=ago(days=40))
    # It may have stored this a moment ago, for a row it is about to add.
    env.storage.put(env.key(str(uuid.uuid4()), "original-x-1.pdf"), b"left")
    result = env.clean(ahead=True)
    assert (result["deleted_attachment_imports"], result["deleted_attachment_zips"]) == (0, 0)
    assert result["deleted_attachment_files"] == 0
    env.add(job_id)
    assert env.clean(ahead=True)["deleted_attachment_files"] == 1


def test_an_import_whose_job_is_over_is_ended(env: Env) -> None:
    job_id = env.ready({"1.pdf": PDF}, {"1.pdf": 1})
    age(env, updated_at=ago(minutes=11))
    assert env.clean()["ended_attachment_imports"] == 0
    env.q("UPDATE karta.jobs SET status = 'failed' WHERE id = %s", job_id)
    age(env, updated_at=ago(minutes=9))  # its worker may be at it
    assert env.clean()["ended_attachment_imports"] == 0
    age(env, updated_at=ago(minutes=11))
    assert env.clean()["ended_attachment_imports"] == 1
    row = env.imported()
    assert (row["status"], row["error"]) == ("failed", attachment_import.AttachmentImport.fault)
    assert row["finished_at"] is not None
    age(env, updated_at=ago(minutes=61))
    assert env.clean()["deleted_attachment_zips"] == 1
    env.assert_zip_gone()


def test_a_zip_that_takes_days_to_send_keeps_its_import(env: Env) -> None:
    """Only the upload's row changes while its parts arrive."""
    env.zip(b"", "uploading")
    age(env, updated_at=ago(hours=60))
    env.q("UPDATE karta.uploads SET status = 'pending' WHERE id = %s", env.uploads[-1])
    assert env.clean()["deleted_attachment_imports"] == 0
    assert env.imported()["status"] == "uploading"
    # karta-app deletes the import when it gives the upload up. If not, it goes here.
    env.q("UPDATE karta.uploads SET status = 'aborted' WHERE id = %s", env.uploads[-1])
    assert env.clean()["deleted_attachment_imports"] == 1


def test_an_aborted_zip_is_known_until_nothing_can_arrive(env: Env) -> None:
    env.zip(make_zip(Member("a.pdf", PDF)), "failed")
    env.q("UPDATE karta.uploads SET status = 'aborted' WHERE id = %s", env.uploads[-1])
    age(env, updated_at=ago(days=7))
    assert env.clean()["deleted_attachment_zips"] == 0
    assert env.q("SELECT 1 FROM karta.uploads WHERE id = %s", env.uploads[-1]) != []
    age(env, updated_at=ago(days=9))
    env.clean()
    assert env.q("SELECT 1 FROM karta.uploads WHERE id = %s", env.uploads[-1]) == []


def test_a_finished_import_is_kept_30_days(env: Env) -> None:
    env.add(env.ready({"1.pdf": PDF}, {"1.pdf": 1}))
    age(env, finished_at=ago(days=29))
    assert env.clean()["deleted_attachment_imports"] == 0
    age(env, finished_at=ago(days=31))
    assert env.clean()["deleted_attachment_imports"] == 1
    assert env.attached() == [("1", "1.pdf")]
    env.assert_whole()


def test_a_zip_no_import_waits_for(env: Env) -> None:
    env.zip(make_zip(Member("a.pdf", PDF)), "failed")
    assert env.clean()["deleted_attachment_zips"] == 0
    age(env, updated_at=ago(minutes=61))
    env.q("UPDATE karta.uploads SET status = 'pending' WHERE id = %s", env.uploads[-1])
    assert env.clean()["deleted_attachment_zips"] == 0  # karta-app aborts it first
    env.q("UPDATE karta.uploads SET status = 'uploaded' WHERE id = %s", env.uploads[-1])
    env.q("UPDATE karta.uploads SET for_attachments = false WHERE id = %s", env.uploads[-1])
    assert env.clean()["deleted_attachment_zips"] == 0
    env.q("UPDATE karta.uploads SET for_attachments = true WHERE id = %s", env.uploads[-1])
    assert env.clean()["deleted_attachment_zips"] == 1
    env.assert_zip_gone()
    assert env.imported()["status"] == "failed"


def test_storage_errors_of_a_zip_are_counted(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    env.zip(make_zip(Member("a.pdf", PDF)), "preview")
    age(env, updated_at=ago(hours=25))
    with monkeypatch.context() as m:
        m.setattr(env.storage, "delete", raising(OSError("no")))
        result = env.clean()
    assert (result["deleted_attachment_imports"], result["attachment_errors"]) == (0, 1)
    assert env.imported()["status"] == "preview"
    assert env.clean()["deleted_attachment_imports"] == 1


# --- New data ------------------------------------------------------------------------


@pytest.mark.parametrize("status", ["uploading", "reading", "preview", "importing", "done"])
def test_new_data_ends_an_import_that_waits(env: Env, status: str) -> None:
    env.zip(make_zip(Member("a.pdf", PDF)), status)
    with env.db.transaction() as conn:
        attachment_imports.end_by_replace(conn, env.layer_id)
    waits = status in ("uploading", "reading", "preview")
    row = env.imported()
    assert row["status"] == ("failed" if waits else status)
    assert (row["error"] is not None) == waits == (row["finished_at"] is not None)
