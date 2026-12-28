"""How many tasks one worker runs at once (D-210), and how many of them heavy (D-239)."""

from __future__ import annotations

import os
from collections.abc import Mapping

__all__ = ["DEFAULT_SLOTS", "MAX_REASSIGNMENTS", "SLOTS_ENV", "heavy_slot_cost", "slots_from_env"]

SLOTS_ENV = "KARTA_WORKER_SLOTS"
# Hatchet's own default, written down here so that an SDK upgrade can't change it.
DEFAULT_SLOTS = 100
# How often Hatchet may give a heavy task to a worker again after the one that ran it
# died. A task survives an upgrade; a file that kills the worker doesn't go on doing so.
MAX_REASSIGNMENTS = 2


def slots_from_env(env: Mapping[str, str] | None = None) -> int:
    """``KARTA_WORKER_SLOTS``; tasks beyond it wait in Hatchet for a free slot."""
    raw = (os.environ if env is None else env).get(SLOTS_ENV, "").strip()
    if not raw:
        return DEFAULT_SLOTS
    # isascii: int() also reads digits of other scripts.
    if not (raw.isascii() and raw.isdigit()) or int(raw) < 1:
        raise ValueError(f"{SLOTS_ENV} must be a whole number from 1, got {raw!r}")
    return int(raw)


def heavy_slot_cost(env: Mapping[str, str] | None = None) -> int:
    """The slots that a build of tiles or of an image takes: never more than two at once,
    and with the default number a fifth of the slots stays free for small tasks.

    Hatchet keeps one cost for a task, so all workers need the same ``KARTA_WORKER_SLOTS``.
    """
    slots = slots_from_env(env)
    return max(slots * 2 // 5, slots // 3 + 1)
