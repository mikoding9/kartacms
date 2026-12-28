"""KARTA_WORKER_SLOTS (D-210)."""

from types import ModuleType
from unittest.mock import MagicMock

import pytest

from karta_worker.slots import DEFAULT_SLOTS, heavy_slot_cost, slots_from_env
from karta_worker.tasks import raster_build, vector_tile_build


def test_unset_or_empty_is_the_default() -> None:
    assert slots_from_env({}) == DEFAULT_SLOTS
    # Compose passes an unset setting as an empty one.
    assert slots_from_env({"KARTA_WORKER_SLOTS": " "}) == DEFAULT_SLOTS


def test_takes_a_number() -> None:
    assert slots_from_env({"KARTA_WORKER_SLOTS": "4"}) == 4


@pytest.mark.parametrize("bad", ["0", "-1", "2.5", "many", "\u0664"])
def test_refuses_anything_else(bad: str) -> None:
    with pytest.raises(ValueError, match="KARTA_WORKER_SLOTS"):
        slots_from_env({"KARTA_WORKER_SLOTS": bad})


@pytest.mark.parametrize("slots", [*range(1, 25), 50, 100, 1000])
def test_at_most_two_heavy_tasks_at_once_and_never_none(slots: int) -> None:
    cost = heavy_slot_cost({"KARTA_WORKER_SLOTS": str(slots)})
    # A task that costs more than a worker has would never start.
    assert 1 <= slots // cost <= 2


def test_leaves_a_fifth_of_the_usual_slots_to_small_tasks() -> None:
    assert heavy_slot_cost({}) == 40


@pytest.mark.parametrize("task", [raster_build, vector_tile_build])
def test_the_builds_are_heavy(task: ModuleType) -> None:
    hatchet = MagicMock()
    task.register(hatchet, {"KARTA_WORKER_SLOTS": "10"})
    options = hatchet.task.call_args.kwargs
    assert (options["slot_cost"], options["max_reassignments_allowed"]) == (4, 2)
