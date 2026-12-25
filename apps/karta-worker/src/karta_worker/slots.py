"""How many tasks one worker runs at once (D-210)."""

from __future__ import annotations

import os
from collections.abc import Mapping

__all__ = ["DEFAULT_SLOTS", "SLOTS_ENV", "slots_from_env"]

SLOTS_ENV = "KARTA_WORKER_SLOTS"
# Hatchet's own default, written down here so that an SDK upgrade can't change it.
DEFAULT_SLOTS = 100


def slots_from_env(env: Mapping[str, str] | None = None) -> int:
    """``KARTA_WORKER_SLOTS``; tasks beyond it wait in Hatchet for a free slot."""
    raw = (os.environ if env is None else env).get(SLOTS_ENV, "").strip()
    if not raw:
        return DEFAULT_SLOTS
    # isascii: int() also reads digits of other scripts.
    if not (raw.isascii() and raw.isdigit()) or int(raw) < 1:
        raise ValueError(f"{SLOTS_ENV} must be a whole number from 1, got {raw!r}")
    return int(raw)
