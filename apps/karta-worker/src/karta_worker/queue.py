"""The job queue: Workhorse, in our own PostgreSQL (D-279). The only module that knows it.

karta-app adds the runs, and installs the queue's schema when it migrates. How each task
runs (its queue, limits, attempts and time) is in ``packages/schemas/jobs/tasks.json``.

- Each queue has a place of its own in this worker, so that quick work never waits behind
  loads and builds.
- ``karta.jobs`` says whether a job has ended (rule 8). After a task, its row is asked: a job
  that ended is over for the queue too, whatever the task raised. One that did not is given
  to the next attempt.
- A task learns why it must stop (:class:`~karta_worker.jobs.Stop`), and knows whether it is
  the last attempt.
- PostgreSQL may be away for as long as the lease lasts; the task then ends once.
- At a planned stop the runs go back to the queue, without costing an attempt.
"""

from __future__ import annotations

import json
import logging
import os
import signal
import threading
import time
from collections.abc import Callable, Mapping
from typing import Any

import psycopg
from workhorse.client import Queue
from workhorse.compatibility import assert_schema_compatible
from workhorse.errors import ProtocolCompatibilityError, StaleLeaseError
from workhorse.types import ScheduleDefinition, ScheduledTask
from workhorse.worker import Worker

from karta_job_types.generated.tasks import QUEUES, TASKS
from karta_worker import messages
from karta_worker.db import Database
from karta_worker.jobs import Stop, safe_error
from karta_worker.queue_pool import PatientPool

__all__ = ["NOBODY", "QueueWorker", "Task", "add_run", "timeout_seconds"]

log = logging.getLogger(__name__)

Task = Callable[..., Any]
"""Called with the payload and ``run_id``, ``stop``, ``timeout`` and ``last_try``."""

WORKER_NAME = "karta-worker"
# karta-app has schedules too, and each side removes what it finds in its own.
SCHEDULES = "karta-worker"
# Whose turn a run takes that is nobody's (as in jobs/workhorse.ts).
NOBODY = "nobody"

# A run outlives ten minutes without PostgreSQL. The dead and the silent are found by the
# sweep, long before; so work may keep Python's lock for less than SILENT_SECONDS.
LEASE_MS = 600_000
HEARTBEAT_MS = 20_000
# New runs are announced (LISTEN); these only catch what was missed.
POLL_MS = 30_000
MAINTENANCE_MS = 10_000
ROUTINES_MS = 600_000
REGISTRY_MS = 60_000
SWEEP_SECONDS = 20.0
# Three heartbeats missing: the other worker's machine died, or hangs. If it only lost its
# way to PostgreSQL, both attempts work for a while, and the old one can record nothing.
SILENT_SECONDS = 60.0

# A task is told to stop this long before Workhorse would start its next attempt, and the
# run is ended for good halfway, for a task that does not listen.
END_SPARE = 10.0
# Docker gives 10 seconds: the signal is heard, a short job may still finish, then the others
# clear away.
SIGNAL_SECONDS = 0.5
FINISH_SECONDS = 1.5
CLEAR_SECONDS = 5.0
RELEASE_SECONDS = 1.5

SCHEMA_SQL = "SELECT 1 FROM pg_namespace WHERE nspname = 'workhorse'"
STATUS_SQL = "SELECT status, error FROM karta.jobs WHERE run_id = %s"
# The queue's end of a run comes after the job's own. What the job held is released by the
# task, once it notices.
OVERDUE_SQL = """
UPDATE karta.jobs SET status = 'failed', error = %s, finished_at = now()
WHERE run_id = %s AND status IN ('queued', 'running')
"""
# Less than the task's limit when a planned stop gave the run back: the time before counts.
TIME_LEFT_SQL = """
SELECT extract(epoch FROM attempt_timeout_at - clock_timestamp()) AS seconds
FROM workhorse.task_runtime WHERE task_id = %s::uuid
"""
RELEASE_SQL = "SELECT workhorse.release_owned_v1(%s::uuid, %s, %s)"
RELEASE_ALL_SQL = """
SELECT workhorse.release_owned_v1(task_id, worker_id, fence_token)
FROM workhorse.task_runtime WHERE state = 'active' AND worker_id = ANY(%s)
"""
# The delay: 0 for now, -1 for never again.
FAIL_SQL = "SELECT workhorse.fail_v2(%s::uuid, %s, %s, %s::jsonb, %s)"
LEASES_SQL = """
SELECT task_id::text AS id, worker_id, fence_token,
  acquired_at < clock_timestamp() - interval '15 seconds' AS settled,
  greatest(heartbeat_at, acquired_at, pg_postmaster_start_time())
    < clock_timestamp() - make_interval(secs => %s) AS silent
FROM workhorse.task_runtime WHERE state = 'active' AND queue_name = ANY(%s)
"""
CANCEL_SQL = """
SELECT (workhorse.cancel_v1(r.task_id)).status FROM workhorse.task_runtime r
JOIN workhorse.task t ON t.id = r.task_id WHERE t.task_type = %s
"""
ADD_SQL = """
SELECT task_id::text AS id FROM workhorse.enqueue_batch_v1(jsonb_build_array(
  %s::jsonb || jsonb_build_object('priority', karta.queue_turn(%s, %s))))
"""


def timeout_seconds(name: str, env: Mapping[str, str] | None = None) -> int:
    """How long one attempt of a task may take: the operator's setting, or the default."""
    task = TASKS[name]
    setting = task["timeoutSetting"]
    raw = (os.environ if env is None else env).get(setting, "").strip()
    if not raw:
        return int(task["timeoutSeconds"])
    # isascii: int() also reads digits of other scripts.
    if not (raw.isascii() and raw.isdigit()) or int(raw) < 60:
        raise ValueError(f"{setting} must be a whole number of seconds, at least 60; got {raw!r}")
    return int(raw)


def add_run(
    conn: psycopg.Connection[Any], name: str, payload: Mapping[str, Any], person: str | None
) -> str:
    """Adds the run of a job in the transaction that writes its row; returns the run's id.

    For the one task that follows from another, ``vector_tile_build``: karta-app, which adds
    all others, also sees to the budgets of those that have one.
    """
    task = TASKS[name]
    if "budget" in task:
        raise ValueError(f"{name} has a budget, which only karta-app declares")
    whose = person or NOBODY
    request = {
        "queue": task["queue"],
        "type": name,
        "payload": payload,
        "tags": [f"person:{whose}"],
        "concurrencyKey": task["key"].format(**payload),
        "maxAttempts": task["attempts"],
        "executionTimeoutMs": timeout_seconds(name) * 1000,
    }
    row = conn.execute(ADD_SQL, (json.dumps(request), task["queue"], whose)).fetchone()
    if row is None:  # pragma: no cover (it returns a row or raises)
        raise RuntimeError("the job queue returned no run")
    return str(row["id"])


def _place(worker_id: str) -> tuple[str, int]:
    """The host and process of a Workhorse worker, from ``<host>-<pid>-<uuid>``."""
    host, pid, *_ = worker_id.rsplit("-", 6)
    return host, int(pid)


def _is_alive(pid: int) -> bool:
    if pid == os.getpid():  # mine, but not one of my workers: a former life of the container
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    return True


class QueueWorker:
    """Takes runs from the queue and gives them to their tasks, until the process is stopped."""

    def __init__(
        self, db: Database, tasks: Mapping[str, Task], schedules: Mapping[str, str | None]
    ) -> None:
        """``schedules``: the cron expression of each task that runs by itself, None for off."""
        # Its own lines at every run are for whoever looks for a fault in it.
        os.environ.setdefault("WORKHORSE_LOG_LEVEL", "warn")
        self._pool = PatientPool(db)
        self._tasks = tasks
        self._schedules = schedules
        self._ending = threading.Event()
        self._later = threading.Event()
        self._failure: Exception | None = None
        self._at_work: set[str] = set()
        self._changed = threading.Condition()
        self._queues = sorted({TASKS[name]["queue"] for name in tasks})
        self._workers = [self._worker(queue) for queue in self._queues]
        self._lanes: list[threading.Thread] = []
        # Since when PostgreSQL has answered each time, and this process was never frozen.
        self._answered = self._steady_since = time.monotonic()

    def _worker(self, queue: str) -> Worker:
        worker = Worker(
            self._pool,
            queues=[queue],
            concurrency=QUEUES[queue]["perWorker"],
            worker_name=WORKER_NAME,
            lease_ms=LEASE_MS,
            heartbeat_ms=HEARTBEAT_MS,
            poll_ms=POLL_MS,
            maintenance_interval_ms=MAINTENANCE_MS,
            maintenance_routine_poll_ms=ROUTINES_MS,
            registry_interval_ms=REGISTRY_MS,
            # One of them is enough. After a while away, a missed hour is not made up for.
            schedule_namespaces=[SCHEDULES] if queue == self._queues[0] else [],
            schedule_catchup_limit=1,
        )
        for name in self._tasks:
            if TASKS[name]["queue"] == queue:
                worker.handle(name, self._handler(worker, name))
        return worker

    # --- One run ---

    def _handler(self, worker: Worker, name: str) -> Callable[[Any, Any], None]:
        def handle(payload: Any, context: Any) -> None:
            # A worker that lost a run gets it again while the old attempt is still at work,
            # which Workhorse does not tell. So that one ends first, and most often the job.
            run_id = str(context.task.id)
            with self._changed:
                self._changed.wait_for(lambda: run_id not in self._at_work)
                self._at_work.add(run_id)
            try:
                self._run(worker, name, payload, context)
            finally:
                with self._changed:
                    self._at_work.discard(run_id)
                    self._changed.notify_all()

        return handle

    def _run(self, worker: Worker, name: str, payload: Any, context: Any) -> None:
        task, token = context.task, context.cancellation
        claim = (task.id, worker.worker_id, task.fence_token)
        # A schedule of Workhorse's gives no time limit.
        left = next(iter(self._pool.rows(TIME_LEFT_SQL, (str(task.id),))), {"seconds": None})
        timeout = float(left["seconds"] or TASKS[name]["timeoutSeconds"])
        end = time.monotonic() + timeout - END_SPARE

        def stop() -> Stop | None:
            if self._later.is_set():
                return Stop.LATER
            if time.monotonic() > end:
                return Stop.END
            if token.cancelled:
                return Stop.LATER if isinstance(token.reason, StaleLeaseError) else Stop.END
            return None

        def never_again(error: BaseException) -> None:
            what = {"name": type(error).__name__, "message": safe_error(str(error))}
            self._pool.rows(FAIL_SQL, (*claim, json.dumps(what), -1))

        def overdue() -> None:
            self._pool.rows(OVERDUE_SQL, (messages.stopped(), str(task.id)))
            never_again(TimeoutError("It took too long."))

        timer = threading.Timer(timeout - END_SPARE / 2, overdue)
        timer.daemon = True
        timer.start()
        error: Exception | None = None
        try:
            last_try = task.attempt >= task.max_attempts
            self._tasks[name](
                payload, run_id=str(task.id), stop=stop, timeout=timeout, last_try=last_try
            )
        except Exception as e:
            error = e
        finally:
            timer.cancel()
        job = next(iter(self._pool.rows(STATUS_SQL, (str(task.id),))), None)
        if job is not None and job["status"] == "failed":  # so the queue shows it as failed too
            never_again(error or RuntimeError(job["error"]))
            return
        if job is not None and job["status"] in ("succeeded", "cancelled"):
            return
        if job is None and error is None:  # it was retried meanwhile: another run is its own
            return
        if self._later.is_set():
            self._pool.rows(RELEASE_SQL, claim)
            return
        log.warning("run %s of %s: the job has not ended (%s)", task.id, name, error)
        raise error or RuntimeError("the job has not ended")

    # --- The process ---

    def run(self) -> None:
        """Serves until SIGTERM or SIGINT, then ends the process."""

        def end(*_: object) -> None:
            self._ending.set()

        signal.signal(signal.SIGTERM, end)
        signal.signal(signal.SIGINT, end)
        # Not in this thread, which has to hear a signal also while PostgreSQL is away.
        threading.Thread(target=self._serve, name="karta-queue", daemon=True).start()
        # With pauses: the system may give the signal to another thread, which does not wake
        # this one, and only this one runs the handler.
        while not self._ending.wait(SIGNAL_SECONDS):
            pass
        self._end()
        logging.shutdown()
        os._exit(0 if self._failure is None else 1)  # also when a task does not listen

    def _serve(self) -> None:
        try:
            self._wait_for_schema()
            self._set_schedules()
        except Exception as e:
            log.exception("karta-worker cannot use the job queue")
            self._failure = e
            self._ending.set()
            return
        self._lanes = [
            threading.Thread(target=self._lane, args=(w,), daemon=True) for w in self._workers
        ]
        for lane in self._lanes:
            lane.start()
        log.info("karta-worker takes jobs from: %s", ", ".join(self._queues))
        while not self._ending.is_set():
            try:
                self.sweep()
            except Exception:
                log.exception("could not look for runs that nobody works on")
            self._ending.wait(SWEEP_SECONDS)

    def _wait_for_schema(self) -> None:
        """karta-app installs and upgrades it, and may start after us (D-144)."""
        said = False
        while not self._ending.is_set():
            try:
                # First: PostgreSQL logs an error for each question to a missing table.
                if self._pool.rows(SCHEMA_SQL):
                    with self._pool.connection() as conn:
                        assert_schema_compatible(conn)
                    return
                if not said:
                    log.info("waiting for karta-app to set up the job queue")
                    said = True
            except (ProtocolCompatibilityError, psycopg.errors.InsufficientPrivilege) as e:
                if not said:
                    log.warning("waiting for karta-app to set up the job queue: %s", e)
                    said = True
            self._ending.wait(3)

    def _set_schedules(self) -> None:
        definitions = [
            ScheduleDefinition(
                name=name,
                schedule=cron,
                task=ScheduledTask(
                    type=name,
                    payload={},
                    queue=TASKS[name]["queue"],
                    concurrency_key=TASKS[name]["key"],
                    max_attempts=TASKS[name]["attempts"],
                ),
            )
            for name, cron in self._schedules.items()
            if cron is not None
        ]
        with self._pool.connection() as conn:
            Queue(conn).sync_schedules(SCHEDULES, definitions)
        for name, cron in self._schedules.items():
            if cron is None:  # off stops what waits or runs as well (D-112)
                self._pool.rows(CANCEL_SQL, (name,))

    def _lane(self, worker: Worker) -> None:
        while not self._ending.is_set():
            try:
                worker.run()
            except Exception:
                log.exception("the job queue stopped; starting it again")
                self._ending.wait(5)

    def sweep(self) -> None:
        """Gives back the runs that nobody works on, before their lease ends: claims of ours
        whose answer got lost, and those of a worker that died or fell silent. The latter
        costs an attempt: it may have died of that very job."""
        # By itself: when PostgreSQL hangs, this is answered as it wakes, and all seem silent.
        self._pool.rows("SELECT 1")
        now = time.monotonic()
        if now - self._answered > SWEEP_SECONDS + 5:
            self._steady_since = now  # nobody could send a heartbeat: they get time for it
        self._answered = now
        may_judge = now - self._steady_since > SILENT_SECONDS
        mine = {w.worker_id for w in self._workers}
        here = _place(self._workers[0].worker_id)[0]
        for lease in self._pool.rows(LEASES_SQL, (SILENT_SECONDS, self._queues)):
            claim = (lease["id"], lease["worker_id"], lease["fence_token"])
            if lease["worker_id"] in mine:
                with self._changed:
                    known = lease["id"] in self._at_work
                if known or not lease["settled"]:  # a new one may still be on its way here
                    continue
                self._pool.rows(RELEASE_SQL, claim)
                log.warning("gave back run %s, whose claim was not answered", lease["id"])
                continue
            host, pid = _place(lease["worker_id"])
            died = host == here and not _is_alive(pid)
            if died or (may_judge and lease["silent"]):
                what = {"name": "WorkerDied", "message": "The worker died, or fell silent."}
                self._pool.rows(FAIL_SQL, (*claim, json.dumps(what), 0))
                log.warning("took run %s from a worker that died or fell silent", lease["id"])

    def _end(self) -> None:
        for worker in self._workers:
            worker.stop()
        self._join(FINISH_SECONDS)
        self._later.set()
        self._join(CLEAR_SECONDS)
        # What is left: tasks that did not listen, and claims on their way.
        mine = [w.worker_id for w in self._workers]
        release = threading.Thread(
            target=self._pool.rows, args=(RELEASE_ALL_SQL, (mine,)), daemon=True
        )
        release.start()
        release.join(RELEASE_SECONDS)
        log.info("karta-worker ended")

    def _join(self, seconds: float) -> None:
        until = time.monotonic() + seconds
        for lane in self._lanes:
            lane.join(max(0.0, until - time.monotonic()))
