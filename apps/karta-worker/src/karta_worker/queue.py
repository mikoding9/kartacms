"""Enqueueing a recorded job on Hatchet (D-061, D-118).

The only worker module that starts a run on Hatchet, like the server's
``jobs/hatchet.ts``. The worker records a follow-up job in the transaction
that completes the job before it (rule 8), and enqueues it here after that
transaction commits:

- the task is the job type, and its input is the payload exactly as stored;
- the run id is stored in ``jobs.hatchet_run_id``, unless a run already did;
- if enqueueing fails, the job is marked ``failed`` with
  ``NOT_STARTED`` (only while still ``queued``), so it can be retried from
  the admin panel. The reason goes to the log.

The run is started through Hatchet's REST API (``runs.create``), which is
the Python SDK's equivalent of the TypeScript ``runNoWait`` that returns a
run id. Unlike triggering a run from inside a task through gRPC, it does not
make the new run a child of the running task, so the follow-up job lives on
its own, as one karta-app enqueues would.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Mapping
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeout
from typing import Any

from hatchet_sdk import Hatchet

from karta_worker.jobs import ConnectionFactory

log = logging.getLogger(__name__)

__all__ = ["ENQUEUE_TIMEOUT_SECONDS", "JobQueue", "RunTask", "hatchet_runner", "short_reason"]

# How long enqueueing may take before the job is marked failed (as karta-app).
ENQUEUE_TIMEOUT_SECONDS = 15.0

# As ``notStartedMessage`` in jobs/service.ts; the worker enqueues only what can be retried.
NOT_STARTED = (
    "The job could not start, because the job service did not take it. Retry the job in a few "
    "minutes. If it goes on, ask whoever runs this server to look up this job in the worker's log."
)

RunTask = Callable[[str, Mapping[str, Any]], str]
"""Starts a run of a task by name with an input; returns the run id."""

# A run that already started has stored its own id, and keeps the job (jobs.START_SQL).
STORE_RUN_SQL = """
UPDATE karta.jobs SET hatchet_run_id = coalesce(hatchet_run_id, %s::text), updated_at = now()
WHERE id = %s
"""
FAIL_SQL = """
UPDATE karta.jobs SET status = 'failed', error = %s, finished_at = now(), updated_at = now()
WHERE id = %s AND status = 'queued'
"""


def short_reason(error: BaseException | str, limit: int = 300) -> str:
    """One line, at most ``limit`` characters (as ``shortReason`` in jobs/service.ts)."""
    text = " ".join(str(error).split()) or "unknown error"
    return text if len(text) <= limit else text[: limit - 1] + "…"


def hatchet_runner(hatchet: Hatchet, timeout: float = ENQUEUE_TIMEOUT_SECONDS) -> RunTask:
    """A :data:`RunTask` on Hatchet: ``runs.create`` with a timeout."""

    def run(task: str, payload: Mapping[str, Any]) -> str:
        pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="karta-enqueue")
        try:
            future = pool.submit(hatchet.runs.create, task, dict(payload))
            try:
                details = future.result(timeout=timeout)
            except FutureTimeout as e:
                raise TimeoutError(f"enqueueing on Hatchet timed out after {timeout:g} s") from e
        finally:
            pool.shutdown(wait=False)
        return str(details.run.metadata.id)

    return run


class JobQueue:
    """Enqueues committed job rows; ``run_task`` is Hatchet's, or a fake in tests."""

    def __init__(self, connect: ConnectionFactory, run_task: RunTask | None) -> None:
        self._connect = connect
        self._run_task = run_task

    def enqueue(self, job: Mapping[str, Any]) -> str | None:
        """Start the job's run and store its id. Returns the run id, or None on failure.

        ``job`` is the committed row: ``id``, ``type`` and ``payload``. Never raises
        for a failure to enqueue: that is recorded on the job instead.
        """
        job_id, task = str(job["id"]), str(job["type"])
        try:
            if self._run_task is None:
                raise RuntimeError("no task runner is set up in this worker")
            run_id = self._run_task(task, job["payload"])
        except Exception as e:
            log.warning("could not enqueue job %s (%s): %s", job_id, task, short_reason(e, 1000))
            try:
                with self._connect() as conn:
                    conn.execute(FAIL_SQL, (NOT_STARTED, job_id))
            except Exception:
                log.exception("could not mark job %s failed", job_id)
            return None
        # The job may already have moved on; the run id is stored if there is none.
        try:
            with self._connect() as conn:
                conn.execute(STORE_RUN_SQL, (run_id, job_id))
        except Exception:
            log.exception("job %s: could not store its run id %s", job_id, run_id)
        return run_id
