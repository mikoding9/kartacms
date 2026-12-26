"""A job may wait far longer than Hatchet's own five minutes (D-215).

As in test_task_run_ids, the tasks are found, not listed: a new one that keeps
Hatchet's limit fails here.
"""

from __future__ import annotations

import importlib
import pkgutil
from collections.abc import Callable
from typing import Any

import pytest

from karta_worker import tasks
from karta_worker.waiting import LOAD_WAIT_LIMIT, WAIT_LIMIT


class FakeHatchet:
    def __init__(self) -> None:
        self.options: dict[str, dict[str, Any]] = {}

    def task(self, *, name: str, **options: Any) -> Callable[..., Any]:
        self.options[name] = options
        return lambda fn: fn


def registered() -> dict[str, dict[str, Any]]:
    hatchet = FakeHatchet()
    for info in pkgutil.iter_modules(tasks.__path__):
        module = importlib.import_module(f"{tasks.__name__}.{info.name}")
        if hasattr(module, "register"):
            module.register(hatchet)
    return hatchet.options


OPTIONS = registered()
# Without on_crons, the API or another job starts it, and somebody waits for it.
JOBS = sorted(name for name, options in OPTIONS.items() if "on_crons" not in options)


def test_the_jobs_are_found() -> None:
    assert {"vector_ingest", "raster_build", "vector_tile_build", "export"} <= set(JOBS)
    assert {"cleanup", "tile_cache_sweep"}.isdisjoint(JOBS)


@pytest.mark.parametrize("name", JOBS)
def test_a_job_may_wait_for_its_turn(name: str) -> None:
    load = name in ("vector_ingest", "raster_build")
    assert OPTIONS[name].get("schedule_timeout") == (LOAD_WAIT_LIMIT if load else WAIT_LIMIT)
    assert LOAD_WAIT_LIMIT > WAIT_LIMIT
