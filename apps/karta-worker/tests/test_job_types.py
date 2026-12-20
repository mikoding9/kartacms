import uuid

from karta_job_types import NoopJob


def test_worker_sees_generated_job_types() -> None:
    payload = NoopJob(job_id=uuid.uuid4(), message="hello")
    assert payload.message == "hello"
