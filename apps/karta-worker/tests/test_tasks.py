"""The tasks as the queue runs them (D-155, D-279): every one of tasks.json has a function
here, limits for its attempts and its waiting, and starts its job with its own run.
"""

from __future__ import annotations

import json
import tomllib
import typing
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from enum import Enum
from importlib.metadata import version
from pathlib import Path
from typing import Any

import pytest

from karta_job_types.generated.tasks import QUEUES, TASKS
from karta_worker import app
from karta_worker.db import Database
from karta_worker.jobs import JobRecord
from karta_worker.queue import timeout_seconds
from karta_worker.storage import Storage

# karta-app's own, in its background role.
OF_KARTA_APP = {"downloads"}


def payload_for(model: Any) -> Any:
    """A payload with only its required fields; their values do not matter here."""
    samples = {uuid.UUID: uuid.uuid4(), str: "x", int: 1}

    def sample(kind: Any) -> Any:
        if typing.get_origin(kind) is list:
            return []
        if isinstance(kind, type) and issubclass(kind, Enum):
            return next(iter(kind))
        return samples.get(kind, {})

    values = {
        name: sample(f.annotation) for name, f in model.model_fields.items() if f.is_required()
    }
    return json.loads(model.model_construct(**values).model_dump_json())


class FakeDb:
    data_schema = "karta_data"

    @contextmanager
    def connect(self) -> Iterator[FakeDb]:
        yield self

    def execute(self, *_: Any) -> None:  # the scheduled tasks insert their own row first
        return None


def test_every_task_of_this_side_is_here() -> None:
    ours = {name for name, task in TASKS.items() if task["queue"] not in OF_KARTA_APP}
    assert set(app.TASKS) == ours


@pytest.mark.parametrize("name", sorted(TASKS))
def test_every_task_has_limits(name: str) -> None:
    task = TASKS[name]
    assert task["attempts"] >= 1
    assert task["waitSeconds"] > 0
    assert task["timeoutSeconds"] > 0
    assert QUEUES[task["queue"]]["perWorker"] >= 1


@pytest.mark.parametrize("name", sorted(app.TASKS))
def test_a_task_starts_its_job_with_its_run_id(name: str, monkeypatch: pytest.MonkeyPatch) -> None:
    started: list[str | None] = []

    def start(self: JobRecord, run_id: str | None = None) -> None:
        started.append(run_id)  # None: "cancelled", so the task returns at once

    monkeypatch.setattr(JobRecord, "start", start)
    monkeypatch.setattr(Database, "from_env", classmethod(lambda cls, *_: FakeDb()))
    monkeypatch.setattr(Storage, "from_env", classmethod(lambda cls, *_: object()))
    model = getattr(app.types, "".join(w.capitalize() for w in name.split("_")) + "Job", None)
    result = app.TASKS[name](
        payload_for(model) if model else {},
        run_id="run-1",
        stop=lambda: None,
        timeout=60.0,
        last_try=False,
    )
    assert result["status"] == "skipped"
    assert started == ["run-1"]


def test_the_time_for_a_build() -> None:
    name, setting = "vector_tile_build", "KARTA_BUILD_TIMEOUT_SECONDS"
    assert timeout_seconds(name, {}) == timeout_seconds(name, {setting: " "}) == 7200
    assert timeout_seconds(name, {setting: "600"}) == 600
    for bad in ("10", "2h", "-60", "\u0663\u0660\u0660"):
        with pytest.raises(ValueError, match=setting):
            timeout_seconds(name, {setting: bad})


def test_both_languages_have_the_same_workhorse() -> None:
    """karta-app installs the schema that this worker speaks to."""
    repository = Path(__file__).parents[3]
    package = repository / "apps/karta-app/server/package.json"
    if not package.exists():
        pytest.skip("karta-app's source is not in this image")
    theirs = json.loads(package.read_text())["dependencies"]["@stablemates/workhorse"]
    pyproject = tomllib.loads((repository / "apps/karta-worker/pyproject.toml").read_text())
    assert f"stablemates-workhorse=={theirs}" in pyproject["project"]["dependencies"]
    assert version("stablemates-workhorse") == theirs
