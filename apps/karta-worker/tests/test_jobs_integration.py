"""Which Hatchet run and which attempt owns a job row, against PostgreSQL (D-155, D-246).

Runs when KARTA_TEST_ADMIN_DATABASE_URL is set. Each test makes one job row and
removes it; nothing is enqueued.
"""

from __future__ import annotations

import os
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import psycopg
import pytest
from attempts import overtaken
from psycopg.conninfo import conninfo_to_dict, make_conninfo

from karta_worker.db import Database, DbSettings
from karta_worker.job_run import JobRun
from karta_worker.jobs import JobNotRunning, JobRecord
from karta_worker.queue import JobQueue

pytestmark = pytest.mark.skipif(
    not os.environ.get("KARTA_TEST_ADMIN_DATABASE_URL"),
    reason="set KARTA_TEST_ADMIN_DATABASE_URL to run the PostgreSQL tests",
)

Row = tuple[str, str | None, int]


class Job:
    """One queued job row, with a run id or none."""

    def __init__(self, admin: psycopg.Connection, db: Database) -> None:
        self.admin, self.db, self.id = admin, db, str(uuid.uuid4())

    def insert(self, run_id: str | None) -> None:
        self.admin.execute(
            "INSERT INTO karta.jobs (id, type, status, payload, hatchet_run_id) "
            "VALUES (%s, 'noop', 'queued', '{}'::jsonb, %s)",
            (self.id, run_id),
        )

    def start(self, run_id: str | None) -> bool:
        return JobRecord(self.id, lambda: self.db.connect()).start(run_id) is not None

    def row(self) -> Row:
        row = self.admin.execute(
            "SELECT status, hatchet_run_id, attempts FROM karta.jobs WHERE id = %s", (self.id,)
        ).fetchone()
        assert row is not None
        return row


@pytest.fixture
def job() -> Iterator[Job]:
    admin_info = conninfo_to_dict(os.environ["KARTA_TEST_ADMIN_DATABASE_URL"])
    base_url = os.environ.get("KARTA_WORKER_DATABASE_URL") or os.environ.get("KARTA_DATABASE_URL")
    admin_info["dbname"] = (
        conninfo_to_dict(base_url).get("dbname", "karta") if base_url else "karta"
    )
    password = os.environ.get("KARTA_WORKER_DB_PASSWORD")
    if password:
        worker = {**admin_info, "user": "karta_worker", "password": password}
        db = Database(DbSettings(url=make_conninfo(**worker)))
    else:
        db = Database.from_env()
    with psycopg.connect(make_conninfo(**admin_info), autocommit=True) as admin:
        j = Job(admin, db)
        try:
            yield j
        finally:
            admin.execute("DELETE FROM karta.jobs WHERE id = %s", (j.id,))


@pytest.mark.parametrize(
    ("stored", "own", "expected"),
    [
        (None, "run-own", "run-own"),  # the enqueuer never stored it
        ("run-own", "run-own", "run-own"),
        ("run-stored", None, "run-stored"),  # a direct call, no run
        (None, None, None),
    ],
)
def test_a_run_starts_its_own_job(
    job: Job, stored: str | None, own: str | None, expected: str | None
) -> None:
    job.insert(stored)
    assert job.start(own)
    assert job.row() == ("running", expected, 1)


def test_another_runs_job_is_not_started(job: Job) -> None:
    job.insert("run-other")
    assert not job.start("run-own")
    assert job.row() == ("queued", "run-other", 0)


def test_the_first_of_two_runs_owns_the_job(job: Job) -> None:
    job.insert(None)
    assert job.start("run-1")
    assert not job.start("run-2")
    assert job.start("run-1")  # Hatchet gives a run to another worker after a crash
    assert job.row() == ("running", "run-1", 2)


@pytest.mark.parametrize(("claimed", "expected"), [(None, "run-new"), ("run-1", "run-1")])
def test_the_queue_does_not_take_a_job_from_the_run_that_started_it(
    job: Job, claimed: str | None, expected: str
) -> None:
    job.insert(None)
    if claimed:
        assert job.start(claimed)
    queue = JobQueue(lambda: job.db.connect(), lambda task, payload: "run-new")
    queue.enqueue({"id": job.id, "type": "noop", "payload": {}})
    assert job.row()[1] == expected


# --- Two attempts of one run (D-246) ---------------------------------------------------


def test_an_old_attempt_writes_nothing(job: Job) -> None:
    job.insert("run-1")
    old, new = (JobRecord(job.id, lambda: job.db.connect()) for _ in range(2))
    assert old.start("run-1")
    assert new.start("run-1")
    before = job.admin.execute("SELECT * FROM karta.jobs WHERE id = %s", (job.id,)).fetchone()

    assert not old.is_running()
    assert not old.progress(0.5, force=True)
    assert not old.fail("too late")
    with pytest.raises(JobNotRunning), job.db.transaction() as conn:
        old.complete(conn, {"by": "old"})
    with job.db.transaction() as conn:
        assert not old.is_latest(conn)
        assert new.is_latest(conn)
    after = job.admin.execute("SELECT * FROM karta.jobs WHERE id = %s", (job.id,)).fetchone()
    assert after == before

    assert new.progress(0.5, force=True)
    with job.db.transaction() as conn:
        new.complete(conn, {"by": "new"})
    assert job.row() == ("succeeded", "run-1", 2)


class FakeStorage:
    def __init__(self) -> None:
        self.files: set[str] = set()

    def delete(self, key: str) -> None:
        self.files.discard(key)


class Making(JobRun):
    """Makes a file, as the tasks do."""

    name = "test"
    error = RuntimeError
    fault = "It failed."
    released: list[tuple[int, str]]
    breaks = False

    def release(self, conn: psycopg.Connection[Any], message: str) -> None:
        self.released.append((self.job.attempt, message))

    def work(self, tmp: Path) -> dict[str, Any]:
        self.uploaded.append(f"file-{self.job.attempt}")
        self.storage.files.add(self.uploaded[0])  # type: ignore[attr-defined]
        self.finish()
        self.uploaded.clear()
        return {"by": self.job.attempt}

    def finish(self) -> None:
        if self.breaks and self.job.attempt == 1:
            raise ValueError("it broke while it slept")
        with self.db.transaction() as conn:
            self.job.complete(conn, {"by": self.job.attempt})


@pytest.mark.parametrize("ended", [True, False], ids=["after", "during"])
@pytest.mark.parametrize("breaks", [False, True], ids=["completes", "fails"])
def test_an_old_attempt_that_wakes_up_last_changes_nothing(
    job: Job, monkeypatch: pytest.MonkeyPatch, ended: bool, breaks: bool
) -> None:
    job.insert("run-1")
    storage = FakeStorage()
    released: list[tuple[int, str]] = []
    monkeypatch.setattr(Making, "released", released, raising=False)
    monkeypatch.setattr(Making, "breaks", breaks)

    def attempt() -> Any:
        making = Making(
            job.id, db=job.db, storage=storage, run_id="run-1", stop=lambda: False, timeout=60
        )  # type: ignore[arg-type]
        return making.run()

    old, new = overtaken(monkeypatch, Making, "finish", attempt, ended=ended)
    assert old == {"status": "cancelled"}
    assert new == {"by": 2}
    assert job.row() == ("succeeded", "run-1", 2)
    assert storage.files == {"file-2"}
    assert released == []


def test_a_cancelled_attempt_tells_what_waits_for_it(
    job: Job, monkeypatch: pytest.MonkeyPatch
) -> None:
    job.insert("run-1")
    storage = FakeStorage()
    released: list[tuple[int, str]] = []
    monkeypatch.setattr(Making, "released", released, raising=False)
    finish = Making.finish

    def cancelled_first(self: Making) -> None:
        job.admin.execute("UPDATE karta.jobs SET status = 'cancelled' WHERE id = %s", (job.id,))
        finish(self)

    monkeypatch.setattr(Making, "finish", cancelled_first)
    run = Making(job.id, db=job.db, storage=storage, run_id="run-1", stop=lambda: False, timeout=60)  # type: ignore[arg-type]
    assert run.run() == {"status": "cancelled"}
    assert storage.files == set()
    assert released == [(1, "The job was cancelled.")]


def test_a_progress_write_that_times_out_is_made_later(
    job: Job, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A real statement timeout: someone else holds the row (D-273)."""
    monkeypatch.setattr("karta_worker.db.QUICK_SECONDS", 1)
    now = 0.0
    job.insert(None)
    record = JobRecord(
        job.id,
        lambda: job.db.connect(),
        quick=lambda: job.db.connect(quick=True),
        clock=lambda: now,
    )
    assert record.start() is not None

    def progress() -> float:
        row = job.admin.execute(
            "SELECT progress FROM karta.jobs WHERE id = %s", (job.id,)
        ).fetchone()
        assert row is not None
        return float(row[0])

    with job.admin.transaction():
        job.admin.execute("SELECT 1 FROM karta.jobs WHERE id = %s FOR UPDATE", (job.id,))
        assert record.progress(0.5)
    assert progress() == 0
    now = 6.0
    assert record.heartbeat()
    assert progress() == pytest.approx(0.5)
