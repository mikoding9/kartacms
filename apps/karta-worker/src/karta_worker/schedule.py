"""Hatchet cron schedules from the environment (D-076, D-081)."""

from __future__ import annotations

import os
from collections.abc import Mapping

__all__ = ["crons_from_env"]


def crons_from_env(name: str, default: str, env: Mapping[str, str] | None = None) -> list[str]:
    """The cron in ``env[name]`` (``default`` when unset or empty) as Hatchet's ``on_crons``.

    ``off`` (any case) gives ``[]``: no schedule. Anything else must be a
    five-field cron expression; extra spaces are ignored.
    """
    env = os.environ if env is None else env
    value = " ".join(env.get(name, "").split()) or default
    if value.lower() == "off":
        return []
    if len(value.split(" ")) != 5:
        raise ValueError(
            f'{name} must be a five-field cron expression such as "{default}"'
            f', or "off"; got {value!r}'
        )
    return [value]
