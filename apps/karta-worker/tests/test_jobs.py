"""The job-record helper against a fake connection: SQL, guards and throttling."""

import json
import uuid
from contextlib import contextmanager
from typing import Any

import pytest

from karta_worker import jobs
from karta_worker.jobs import JobNotRunning, JobRecord, safe_error


class FakeCursor:
    def __init__(self, rowcount: int, row: Any) -> None:
        self.rowcount = rowcount
        self._row = row

    def fetchone(self) -> Any:
        return self._row


class FakeDb:
    """Records every statement; answers by the first word of a known statement."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, Any]] = []
        self.running = True
        self.connections = 0

    def execute(self, query: str, params: Any = None) -> FakeCursor:
        self.calls.append((query, params))
        if query is jobs.START_SQL:
            row = {"id": params["job_id"], "attempts": 1} if self.running else None
            return FakeCursor(1 if row else 0, row)
        if query is jobs.CHECK_SQL:
            return FakeCursor(0, {"?": 1} if self.running else None)
        return FakeCursor(1 if self.running else 0, None)

    @contextmanager
    def connect(self):
        self.connections += 1
        yield self

    def statements(self, query: str) -> list[Any]:
        return [p for q, p in self.calls if q is query]


class Clock:
    def __init__(self) -> None:
        self.now = 100.0

    def __call__(self) -> float:
        return self.now


@pytest.fixture
def db() -> FakeDb:
    return FakeDb()


@pytest.fixture
def clock() -> Clock:
    return Clock()


def record(db: FakeDb, clock: Clock) -> JobRecord:
    return JobRecord(uuid.UUID(int=1), db.connect, clock=clock)


def test_start_is_guarded_and_counts_the_attempt(db: FakeDb, clock: Clock) -> None:
    job = record(db, clock)
    assert job.start() == {"id": str(uuid.UUID(int=1)), "attempts": 1}
    assert "status IN ('queued', 'running')" in jobs.START_SQL
    assert "attempts = attempts + 1" in jobs.START_SQL
    assert "error = NULL" in jobs.START_SQL


def test_start_offers_its_run_id_and_never_replaces_one(db: FakeDb, clock: Clock) -> None:
    # What PostgreSQL makes of it is tested in test_jobs_integration.py.
    record(db, clock).start("run-1")
    record(db, clock).start()
    job_id = str(uuid.UUID(int=1))
    assert db.statements(jobs.START_SQL) == [
        {"run_id": "run-1", "job_id": job_id},
        {"run_id": None, "job_id": job_id},
    ]
    assert "hatchet_run_id = coalesce(hatchet_run_id, %(run_id)s::text)" in jobs.START_SQL


def test_start_returns_none_when_cancelled(db: FakeDb, clock: Clock) -> None:
    db.running = False
    job = record(db, clock)
    assert job.start() is None
    assert job.cancelled


def test_progress_is_throttled_by_step_and_time(db: FakeDb, clock: Clock) -> None:
    job = record(db, clock)
    job.start()
    assert job.progress(0.01)  # small step, too soon: not written
    assert db.statements(jobs.PROGRESS_SQL) == []
    assert job.progress(0.06)  # moved 6 %: written
    assert db.statements(jobs.PROGRESS_SQL) == [(0.06, job.job_id, 1)]
    assert job.progress(0.07)
    assert len(db.statements(jobs.PROGRESS_SQL)) == 1
    clock.now += 2.5  # 2 s passed: the small change is written
    assert job.progress(0.08)
    assert db.statements(jobs.PROGRESS_SQL)[-1] == (0.08, job.job_id, 1)


def test_progress_is_clamped(db: FakeDb, clock: Clock) -> None:
    job = record(db, clock)
    job.start()
    job.progress(7, force=True)
    job.progress(-1, force=True)
    assert [p[0] for p in db.statements(jobs.PROGRESS_SQL)] == [1.0, 0.0]


def test_progress_notices_a_cancel(db: FakeDb, clock: Clock) -> None:
    job = record(db, clock)
    job.start()
    db.running = False
    assert not job.progress(0.5)
    assert job.cancelled
    assert not job.progress(0.9)  # no more writes once cancelled
    assert len(db.statements(jobs.PROGRESS_SQL)) == 1


def test_heartbeat_checks_the_row_now_and_then(db: FakeDb, clock: Clock) -> None:
    job = record(db, clock)
    job.start()
    assert job.heartbeat()
    assert db.statements(jobs.CHECK_SQL) == []
    clock.now += jobs.CANCEL_CHECK_INTERVAL + 0.1
    db.running = False
    assert not job.heartbeat()
    assert len(db.statements(jobs.CHECK_SQL)) == 1


def test_complete_uses_the_callers_connection(db: FakeDb, clock: Clock) -> None:
    job = record(db, clock)
    job.start()
    before = db.connections
    job.complete(db, {"layer_ids": ["a"]}, "a")
    assert db.connections == before  # no connection of its own
    (params,) = db.statements(jobs.COMPLETE_SQL)
    assert json.loads(params[0]) == {"layer_ids": ["a"]}
    assert params[1:] == ("a", job.job_id, 1)
    assert "status = 'running'" in jobs.COMPLETE_SQL
    assert "progress = 1" in jobs.COMPLETE_SQL


def test_complete_raises_when_cancelled(db: FakeDb, clock: Clock) -> None:
    job = record(db, clock)
    job.start()
    db.running = False
    with pytest.raises(JobNotRunning):
        job.complete(db, {}, None)
    assert job.cancelled


def test_fail_stores_a_safe_message(db: FakeDb, clock: Clock) -> None:
    job = record(db, clock)
    job.start()
    assert job.fail("boom\n  password=hunter2 at postgresql://u:p@db/x " + "x" * 600)
    ((message, job_id, _),) = db.statements(jobs.FAIL_SQL)
    assert job_id == job.job_id
    assert "hunter2" not in message
    assert "u:p@" not in message
    assert "\n" not in message
    assert len(message) <= jobs.MAX_ERROR_LENGTH


def test_fail_on_a_cancelled_job_writes_nothing(db: FakeDb, clock: Clock) -> None:
    job = record(db, clock)
    job.start()
    db.running = False
    assert not job.fail("too late")
    assert job.cancelled


def test_safe_error() -> None:
    assert safe_error("") == "The job failed."
    assert safe_error("a\n\tb") == "a b"
    assert safe_error("AWS_SECRET_ACCESS_KEY=abc def") == "AWS_SECRET_ACCESS_KEY=*** def"
    assert len(safe_error("y" * 1000, limit=50)) == 50
