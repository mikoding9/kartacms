"""Every task that starts a job row gives it its Hatchet run id (D-155).

The tasks are found, not listed: a new module under ``karta_worker/tasks`` is
tested as soon as it registers a task. Each is called as Hatchet would call it,
and stopped at ``JobRecord.start``.
"""

from __future__ import annotations

import importlib
import pkgutil
import typing
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from enum import Enum
from types import SimpleNamespace
from typing import Any

import pytest

from karta_worker import tasks
from karta_worker.db import Database
from karta_worker.jobs import JobRecord
from karta_worker.storage import Storage

# noop never touches its job row, so it has nothing to store.
WITHOUT_JOB_ROW = {"noop"}


class FakeHatchet:
    """Collects what the modules register: name -> (function, input model)."""

    def __init__(self) -> None:
        self.tasks: dict[str, tuple[Callable[..., Any], Any]] = {}

    def task(self, *, name: str, input_validator: Any = None, **_: Any) -> Callable[..., Any]:
        def register(fn: Callable[..., Any]) -> Callable[..., Any]:
            self.tasks[name] = (fn, input_validator)
            return fn

        return register


def registered() -> dict[str, tuple[Callable[..., Any], Any]]:
    hatchet = FakeHatchet()
    for info in pkgutil.iter_modules(tasks.__path__):
        module = importlib.import_module(f"{tasks.__name__}.{info.name}")
        if hasattr(module, "register"):
            module.register(hatchet)
    return hatchet.tasks


TASKS = registered()


def payload_for(model: Any) -> Any:
    """A payload with only its required fields; their values do not matter here."""
    if model is None:
        return {}
    samples = {uuid.UUID: uuid.uuid4(), str: "x", int: 1}

    def sample(kind: Any) -> Any:
        if typing.get_origin(kind) is list:
            return []
        if isinstance(kind, type) and issubclass(kind, Enum):
            return next(iter(kind))
        return samples.get(kind)

    values = {
        name: sample(f.annotation) for name, f in model.model_fields.items() if f.is_required()
    }
    return model.model_construct(**values)


class FakeDb:
    data_schema = "karta_data"

    @contextmanager
    def connect(self) -> Iterator[FakeDb]:
        yield self

    def execute(self, *_: Any) -> None:  # the scheduled tasks insert their own row first
        return None


def test_the_tasks_are_found() -> None:
    assert {"noop", "vector_ingest", "raster_build", "cleanup", "tile_cache_sweep"} <= set(TASKS)


@pytest.mark.parametrize("name", sorted(set(TASKS) - WITHOUT_JOB_ROW))
def test_a_task_starts_its_job_with_its_run_id(name: str, monkeypatch: pytest.MonkeyPatch) -> None:
    started: list[str | None] = []

    def start(self: JobRecord, run_id: str | None = None) -> None:
        started.append(run_id)  # None: "cancelled", so the task returns at once

    monkeypatch.setattr(JobRecord, "start", start)
    monkeypatch.setattr(Database, "from_env", classmethod(lambda cls, *_: FakeDb()))
    monkeypatch.setattr(Storage, "from_env", classmethod(lambda cls, *_: object()))
    fn, model = TASKS[name]
    ctx = SimpleNamespace(workflow_run_id="run-1", is_cancelled=False, retry_count=0)
    assert fn(payload_for(model), ctx) == {"status": "skipped"}
    assert started == ["run-1"]
