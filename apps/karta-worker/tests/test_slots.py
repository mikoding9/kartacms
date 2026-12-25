"""KARTA_WORKER_SLOTS (D-210)."""

import pytest

from karta_worker.slots import DEFAULT_SLOTS, slots_from_env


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
