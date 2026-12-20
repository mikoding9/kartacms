import uuid

import pytest
from pydantic import ValidationError

from karta_job_types import NoopJob


def test_valid_payload_parses() -> None:
    job_id = uuid.uuid4()
    assert NoopJob.model_validate({"job_id": str(job_id)}).job_id == job_id


def test_unknown_field_is_rejected() -> None:
    with pytest.raises(ValidationError):
        NoopJob.model_validate({"job_id": str(uuid.uuid4()), "extra": 1})
