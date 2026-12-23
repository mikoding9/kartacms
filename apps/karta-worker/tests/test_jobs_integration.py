"""Which Hatchet run owns a job row, against PostgreSQL (D-155).

Runs when KARTA_TEST_ADMIN_DATABASE_URL is set. Each test makes one job row and
removes it; nothing is enqueued.
"""

from __future__ import annotations

import os
import uuid
from collections.abc import Iterator

import psycopg
import pytest
from psycopg.conninfo import conninfo_to_dict, make_conninfo

from karta_worker.db import Database, DbSettings
from karta_worker.jobs import JobRecord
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
