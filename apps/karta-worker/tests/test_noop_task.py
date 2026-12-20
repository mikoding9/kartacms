import uuid

from karta_job_types import NoopJob
from karta_worker.tasks import noop


def test_noop_echoes_its_message() -> None:
    job_id = uuid.uuid4()
    result = noop.run(NoopJob(job_id=job_id, message="hi"))
    assert result == {"job_id": str(job_id), "message": "hi"}


def test_noop_defaults_its_message() -> None:
    assert noop.run(NoopJob(job_id=uuid.uuid4()))["message"] == "ok"
