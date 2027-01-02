"""The no-op task: proves that a job can be enqueued, picked up and completed."""

from pathlib import Path
from typing import Any

from karta_job_types import NoopJob
from karta_worker import messages
from karta_worker.db import Database
from karta_worker.job_run import JobRun

TASK_NAME = "noop"


class NoopError(Exception):
    """A failure with a message for people."""


class _Noop(JobRun):
    name = TASK_NAME
    error = NoopError
    fault = messages.internal_error("The test job could not be completed.")
    margin_seconds = 0

    def work(self, tmp: Path) -> dict[str, Any]:
        with self.db.transaction() as conn:
            self.job.complete(conn, self.result)
        return self.result


def run(payload: NoopJob, *, db: Database | None = None, **run: Any) -> dict[str, Any]:
    noop = _Noop(payload.job_id, db=db or Database.from_env(), **run)
    noop.result = {"message": payload.message or "ok"}
    return noop.run()
