"""The no-op task: proves that a job can be enqueued, picked up and completed."""

from datetime import timedelta

from hatchet_sdk import Context, Hatchet
from hatchet_sdk.runnables.workflow import BaseWorkflow

from karta_job_types import NoopJob


def run(payload: NoopJob) -> dict[str, str]:
    return {"job_id": str(payload.job_id), "message": payload.message or "ok"}


def register(hatchet: Hatchet) -> list[BaseWorkflow]:
    @hatchet.task(name="noop", input_validator=NoopJob, execution_timeout=timedelta(seconds=30))
    def noop(payload: NoopJob, ctx: Context) -> dict[str, str]:
        return run(payload)

    return [noop]
