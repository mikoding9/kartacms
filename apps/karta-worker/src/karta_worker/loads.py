"""A fair share of the worker for everyone who loads files (D-223)."""

from __future__ import annotations

import os
from collections.abc import Mapping

from hatchet_sdk import ConcurrencyStrategy

__all__ = ["DEFAULT_AT_ONCE", "ENV", "at_once_from_env", "per_person"]

ENV = "KARTA_USER_LOAD_CONCURRENCY"
DEFAULT_AT_ONCE = 4

# karta-app names whose load it is beside the input (jobs/loads.ts). A run without a
# name, as from an older karta-app, shares one place with the others like it.
_PERSON = "has(additional_metadata.person) ? string(additional_metadata.person) : 'nobody'"


def at_once_from_env(env: Mapping[str, str] | None = None) -> int:
    """``KARTA_USER_LOAD_CONCURRENCY``: how many loads of one person run at once."""
    raw = (os.environ if env is None else env).get(ENV, "").strip()
    if not raw:
        return DEFAULT_AT_ONCE
    # isascii: int() also reads digits of other scripts.
    if not (raw.isascii() and raw.isdigit()) or int(raw) < 1:
        raise ValueError(f"{ENV} must be a whole number from 1, got {raw!r}")
    return int(raw)


def per_person() -> ConcurrencyStrategy:
    """A person's other loads of this type wait in Hatchet, and those of others go first."""
    return ConcurrencyStrategy(
        expression=_PERSON, max_runs=at_once_from_env(), strategy="GROUP_ROUND_ROBIN"
    )
