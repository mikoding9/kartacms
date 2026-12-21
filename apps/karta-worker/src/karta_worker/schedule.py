"""Hatchet cron schedules from the environment (D-076, D-081, D-112)."""

from __future__ import annotations

import logging
import os
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime, timedelta
from typing import Any, Protocol

__all__ = ["crons_from_env", "reconcile_schedules"]

log = logging.getLogger(__name__)

# How far back to look for runs of a schedule that is switched off. Runs older
# than this have long timed out on Hatchet's side.
_RUN_LOOKBACK = timedelta(days=7)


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


class _HatchetLike(Protocol):
    crons: Any
    workflows: Any
    runs: Any


def _rows(result: Any) -> list[Any]:
    return list(getattr(result, "rows", result) or [])


def reconcile_schedules(
    hatchet: _HatchetLike,
    schedules: Mapping[str, Sequence[str]],
    now: datetime | None = None,
) -> None:
    """Make Hatchet hold exactly the schedules the environment sets (D-112).

    Registering a workflow replaces the crons declared in code, but only from
    the next worker start, and leaves alone crons made through Hatchet's API or
    dashboard and runs a cron already queued. So, before the worker starts:

    - every cron trigger of a scheduled workflow whose expression the
      environment does not set is deleted;
    - for a schedule that is ``off``, the workflow's queued and running runs
      are cancelled.

    ``schedules`` maps a workflow name to its crons (``[]`` for off). Errors
    are logged, not raised: a worker that cannot reach Hatchet's REST API
    still serves every other job.
    """
    now = now or datetime.now(UTC)
    try:
        crons = _rows(hatchet.crons.list(limit=1000))
    except Exception:  # logged; the worker still starts
        log.exception(
            "could not list Hatchet's cron triggers; a schedule switched off may still run. "
            "Check HATCHET_CLIENT_SERVER_URL reaches Hatchet's REST API."
        )
        return

    for cron in crons:
        wanted = schedules.get(cron.workflow_name)
        if wanted is None or cron.expression in wanted:
            continue
        try:
            hatchet.crons.delete(cron.id)
            log.info(
                "deleted cron %r of %s: not set by the environment",
                cron.expression,
                cron.workflow_name,
            )
        except Exception:
            log.exception("could not delete cron %r of %s", cron.expression, cron.workflow_name)

    for name, wanted in schedules.items():
        if wanted:
            continue
        try:
            ids = [
                w.metadata.id
                for w in _rows(hatchet.workflows.list(workflow_name=name))
                if w.name == name
            ]
            if not ids:
                continue
            from hatchet_sdk.features.runs import BulkCancelReplayOptions, RunFilter

            hatchet.runs.bulk_cancel(
                BulkCancelReplayOptions(
                    filters=RunFilter(
                        since=now - _RUN_LOOKBACK,
                        statuses=["QUEUED", "RUNNING"],
                        workflow_ids=ids,
                    )
                )
            )
            log.info("schedule of %s is off: cancelled its queued and running runs", name)
        except Exception:
            log.exception("could not cancel the runs of %s, whose schedule is off", name)
