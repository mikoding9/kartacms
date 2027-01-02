"""The job-record helper against a fake connection: SQL, guards and throttling."""

import json
import logging
import uuid
from contextlib import contextmanager
from typing import Any

import psycopg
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
        self.error: Exception | None = None

    def execute(self, query: str, params: Any = None) -> FakeCursor:
        self.calls.append((query, params))
        if self.error is not None:
            raise self.error
        if query is jobs.START_SQL:
            row = {"id": params["job_id"], "attempts": 1} if self.running else None
            return FakeCursor(1 if row else 0, row)
        if query is jobs.CHECK_SQL:
            return FakeCursor(int(self.running), {"?": 1} if self.running else None)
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


def test_start_offers_its_run_id(db: FakeDb, clock: Clock) -> None:
    # What PostgreSQL makes of it is tested in test_jobs_integration.py.
    record(db, clock).start("run-1")
    record(db, clock).start()
    job_id = str(uuid.UUID(int=1))
    assert db.statements(jobs.START_SQL) == [
        {"run_id": "run-1", "job_id": job_id},
        {"run_id": None, "job_id": job_id},
    ]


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


AWAY = [
    psycopg.errors.QueryCanceled("canceling statement due to statement timeout"),
    psycopg.errors.TooManyConnections("too many clients"),
    psycopg.errors.ConnectionTimeout("timeout expired"),
    psycopg.OperationalError("server closed the connection unexpectedly"),
    psycopg.InterfaceError("the connection is closed"),
]


@pytest.mark.parametrize("error", AWAY, ids=lambda e: type(e).__name__)
def test_a_check_without_an_answer_lets_the_work_go_on(
    db: FakeDb, clock: Clock, caplog: pytest.LogCaptureFixture, error: Exception
) -> None:
    caplog.set_level(logging.INFO, logger=jobs.__name__)
    job = record(db, clock)
    job.start()
    db.error = error
    for _ in range(3):
        clock.now += jobs.CANCEL_CHECK_INTERVAL + 0.1
        assert job.heartbeat()
        assert job.heartbeat()  # not asked again before the interval is over
    assert len(db.statements(jobs.CHECK_SQL)) == 3
    db.error = None
    clock.now += jobs.CANCEL_CHECK_INTERVAL + 0.1
    assert job.heartbeat()
    assert [r.levelname for r in caplog.records] == ["WARNING", "INFO"]  # once each
    assert caplog.records[0].exc_info is None


def test_a_cancel_is_noticed_once_the_database_answers(db: FakeDb, clock: Clock) -> None:
    job = record(db, clock)
    job.start()
    db.error, db.running = AWAY[0], False  # cancelled, or taken over by a later attempt
    clock.now += jobs.CANCEL_CHECK_INTERVAL + 0.1
    assert job.heartbeat()
    db.error = None
    clock.now += jobs.CANCEL_CHECK_INTERVAL + 0.1
    assert not job.heartbeat()
    assert job.cancelled


def test_a_failed_progress_write_is_written_later(db: FakeDb, clock: Clock) -> None:
    job = record(db, clock)
    job.start()
    db.error = AWAY[0]
    assert job.progress(0.5)
    assert job.progress(0.6, force=True)  # too soon to ask again, and not lost
    assert len(db.statements(jobs.PROGRESS_SQL)) == 1
    db.error = None
    clock.now += jobs.CANCEL_CHECK_INTERVAL + 0.1
    assert job.heartbeat()  # no new progress since
    assert db.statements(jobs.PROGRESS_SQL)[-1] == (0.6, job.job_id, 1)
    assert job.heartbeat()
    assert len(db.statements(jobs.PROGRESS_SQL)) == 2


def test_the_next_try_counts_from_the_end_of_a_slow_one(clock: Clock) -> None:
    class SlowDb(FakeDb):
        def execute(self, query: str, params: Any = None) -> FakeCursor:
            if self.error is not None:
                clock.now += 10
            return super().execute(query, params)

    db = SlowDb()
    job = record(db, clock)
    job.start()
    db.error = AWAY[0]
    assert job.progress(0.5)
    clock.now += jobs.CANCEL_CHECK_INTERVAL - 0.1
    assert job.progress(0.6)
    assert len(db.statements(jobs.PROGRESS_SQL)) == 1


def test_a_database_that_stays_away_ends_the_work(db: FakeDb, clock: Clock) -> None:
    job = record(db, clock)
    job.start()
    db.error = AWAY[3]
    clock.now += jobs.CANCEL_CHECK_INTERVAL
    began = clock.now
    with pytest.raises(psycopg.OperationalError):
        while clock.now < began + 2 * jobs.AWAY_LIMIT:
            assert job.heartbeat()
            clock.now += 1
    assert jobs.AWAY_LIMIT <= clock.now - began <= jobs.AWAY_LIMIT + jobs.CANCEL_CHECK_INTERVAL
    assert not job.cancelled  # so that the failure is recorded, if it can be


def test_an_answer_starts_the_limit_anew(db: FakeDb, clock: Clock) -> None:
    job = record(db, clock)
    job.start()
    for _ in range(3):
        db.error = AWAY[0]
        clock.now += jobs.AWAY_LIMIT * 0.9
        assert job.heartbeat()
        db.error = None
        clock.now += jobs.CANCEL_CHECK_INTERVAL + 0.1
        assert job.heartbeat()


@pytest.mark.parametrize(
    "error",
    [
        psycopg.errors.InsufficientPrivilege("permission denied for table jobs"),
        psycopg.errors.UndefinedTable("relation does not exist"),
    ],
    ids=lambda e: type(e).__name__,
)
def test_a_permanent_error_fails_at_once(db: FakeDb, clock: Clock, error: Exception) -> None:
    job = record(db, clock)
    job.start()
    db.error = error
    with pytest.raises(type(error)):
        job.progress(0.5)
    with pytest.raises(type(error)):
        job.still_running()


def test_the_ends_of_a_job_still_raise(db: FakeDb, clock: Clock) -> None:
    job = record(db, clock)
    job.start()
    db.error = AWAY[0]
    assert job.still_running()
    for end in (job.is_running, lambda: job.complete(db, {}), lambda: job.fail("x"), job.start):
        with pytest.raises(psycopg.errors.QueryCanceled):
            end()


def test_only_looks_in_between_use_the_quick_connection(db: FakeDb, clock: Clock) -> None:
    quick = FakeDb()
    job = JobRecord(uuid.UUID(int=1), db.connect, quick=quick.connect, clock=clock)
    job.start()
    job.progress(0.5)
    job.still_running()
    job.is_running()
    job.fail("x")
    assert [q for q, _ in quick.calls] == [jobs.PROGRESS_SQL, jobs.CHECK_SQL]
    assert [q for q, _ in db.calls] == [jobs.START_SQL, jobs.CHECK_SQL, jobs.FAIL_SQL]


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
    ((message, result, job_id, _),) = db.statements(jobs.FAIL_SQL)
    assert result is None
    assert job_id == job.job_id
    assert "hunter2" not in message
    assert "u:p@" not in message
    assert "\n" not in message
    assert len(message) <= jobs.MAX_ERROR_LENGTH


def test_fail_stores_what_a_person_can_do(db: FakeDb, clock: Clock) -> None:
    job = record(db, clock)
    job.start()
    assert job.fail("boom", result={"problem": "coordinate_system"})
    ((_, result, _, _),) = db.statements(jobs.FAIL_SQL)
    assert json.loads(result) == {"problem": "coordinate_system"}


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
