"""tile_cache_purge: reclaim space in ``karta.tile_cache`` (D-075, D-076).

Purging only reclaims space (rule 4): a tile of an old revision or past its
layer's maximum age is never served, so a purge may lag without harm.

``scope: "stale"`` deletes a tile when any of these holds:

- its layer row no longer exists (the table has no foreign key, D-075);
- the layer's mode is not ``cached``;
- its revision is not the layer's revision;
- it is at least the layer's maximum age old.

``scope: "all"`` deletes every tile of one layer (emptying its cache).

Deletes run in batches of 5,000 rows, each its own short statement and
transaction, so no long locks are held; the job row is checked between
batches, so a cancel stops the run.

``karta-app`` enqueues it for one layer, with a job row it recorded; Hatchet runs one
per layer at a time. What no purge was enqueued for, such as tiles that expired and
those of deleted layers, goes with the hourly ``cleanup``, which calls :func:`purge`
for all layers (D-247).
"""

from __future__ import annotations

import logging
import uuid
from collections.abc import Callable, Sequence
from datetime import timedelta
from typing import Any

from hatchet_sdk import ConcurrencyStrategy, Context, Hatchet
from hatchet_sdk.runnables.workflow import BaseWorkflow

from karta_job_types import TileCachePurgeJob
from karta_worker import messages
from karta_worker.db import Database
from karta_worker.jobs import JobNotRunning, JobRecord
from karta_worker.waiting import WAIT_LIMIT

log = logging.getLogger(__name__)

TASK_NAME = "tile_cache_purge"
EXECUTION_TIMEOUT = timedelta(minutes=30)
BATCH_SIZE = 5000

# One statement per batch: pick at most %(batch)s matching rows by ctid, delete
# them, and count what went per layer. A row updated meanwhile (a tile stored
# again) gets a new ctid, so the delete skips it.
_STALE_MATCH = """
    SELECT c.ctid FROM karta.tile_cache c
    LEFT JOIN karta.layers l ON l.id = c.layer_id
    WHERE (%(layers)s::uuid[] IS NULL OR c.layer_id = ANY(%(layers)s::uuid[]))
      AND (l.id IS NULL
           OR l.mode <> 'cached'
           OR c.revision <> l.revision
           OR l.cache_max_age_seconds IS NULL
           OR c.created_at <= now() - make_interval(secs => l.cache_max_age_seconds))
    LIMIT %(batch)s
"""
_ALL_MATCH = """
    SELECT c.ctid FROM karta.tile_cache c
    WHERE c.layer_id = ANY(%(layers)s::uuid[])
    LIMIT %(batch)s
"""
_DELETE = """
WITH deleted AS (
    DELETE FROM karta.tile_cache
    WHERE ctid = ANY(ARRAY({match}))
    RETURNING layer_id
)
SELECT layer_id, count(*)::int AS n FROM deleted GROUP BY layer_id
"""
STALE_BATCH_SQL = _DELETE.format(match=_STALE_MATCH)
ALL_BATCH_SQL = _DELETE.format(match=_ALL_MATCH)


class PurgeError(Exception):
    """A failure with a message for people."""


def purge(
    connect: Callable[[], Any],
    *,
    layer_ids: Sequence[uuid.UUID | str] | None,
    scope: str = "stale",
    batch_size: int = BATCH_SIZE,
    keep_going: Callable[[], bool] = lambda: True,
) -> dict[str, Any]:
    """Delete tiles in batches; returns ``{"deleted", "layers", "complete"}``.

    ``layer_ids=None`` covers every layer (the cleanup); scope ``all`` needs layer
    ids. ``connect`` gives an autocommit connection, so each batch is its own
    transaction. ``keep_going`` is asked between batches; when it says no, the
    run stops with ``complete: False``.
    """
    if scope not in ("stale", "all"):
        raise PurgeError(f'Unknown purge scope "{scope}".')
    if scope == "all" and not layer_ids:
        raise PurgeError('A purge with scope "all" needs a layer.')
    query = ALL_BATCH_SQL if scope == "all" else STALE_BATCH_SQL
    params = {
        "layers": [str(i) for i in layer_ids] if layer_ids is not None else None,
        "batch": batch_size,
    }
    deleted = 0
    layers: set[str] = set()
    with connect() as conn:
        while True:
            rows = conn.execute(query, params).fetchall()
            n = sum(row["n"] for row in rows)
            deleted += n
            layers.update(str(row["layer_id"]) for row in rows)
            if n < batch_size:
                return {"deleted": deleted, "layers": len(layers), "complete": True}
            if not keep_going():
                return {"deleted": deleted, "layers": len(layers), "complete": False}


def run(
    payload: TileCachePurgeJob,
    *,
    run_id: str | None = None,
    db: Database | None = None,
    batch_size: int = BATCH_SIZE,
    stop: Callable[[], bool] = lambda: False,
) -> dict[str, Any]:
    """The ``tile_cache_purge`` task: one layer, with the job row ``karta-app`` recorded."""
    db = db or Database.from_env()
    job = JobRecord(payload.job_id, lambda: db.connect(), quick=lambda: db.connect(quick=True))
    if job.start(run_id) is None:
        log.info("job %s is not queued or running; nothing to do", payload.job_id)
        return {"status": "skipped"}
    try:
        outcome = purge(
            lambda: db.connect(),
            layer_ids=[payload.layer_id],
            scope=str(payload.scope or "stale"),
            batch_size=batch_size,
            keep_going=lambda: not stop() and job.heartbeat(),
        )
        if not outcome["complete"]:
            log.info("job %s was cancelled after %d tiles", job.job_id, outcome["deleted"])
            if not job.cancelled:  # Hatchet stopped the run; the row still says running
                job.fail(messages.stopped())
            return {"status": "cancelled", "deleted": outcome["deleted"]}
        result = {"deleted": outcome["deleted"], "layers": outcome["layers"]}
        with db.transaction() as conn:
            # Keep the job's layer while the layer exists; a deleted layer's job
            # already lost it (ON DELETE SET NULL), and naming it would break the key.
            row = conn.execute(
                "SELECT id FROM karta.layers WHERE id = %s FOR KEY SHARE", (str(payload.layer_id),)
            ).fetchone()
            job.complete(conn, result, row["id"] if row else None)
    except JobNotRunning:
        log.info("job %s was cancelled; tiles deleted so far stay deleted", job.job_id)
        return {"status": "cancelled"}
    except Exception as e:
        log.exception("tile_cache_purge %s failed", job.job_id)
        job.fail(messages.internal_error("The stored tiles could not be cleared."))
        raise PurgeError("internal error") from e
    log.info("job %s: deleted %d cached tiles", job.job_id, result["deleted"])
    return result


def register(hatchet: Hatchet) -> list[BaseWorkflow]:
    @hatchet.task(
        name=TASK_NAME,
        input_validator=TileCachePurgeJob,
        execution_timeout=EXECUTION_TIMEOUT,
        schedule_timeout=WAIT_LIMIT,
        retries=0,  # a retry is a new run started from the API (contract)
        # One purge per layer at a time (D-076).
        concurrency=ConcurrencyStrategy(
            expression="input.layer_id", max_runs=1, strategy="GROUP_ROUND_ROBIN"
        ),
    )
    def tile_cache_purge(payload: TileCachePurgeJob, ctx: Context) -> dict[str, Any]:
        return run(payload, run_id=ctx.workflow_run_id, stop=lambda: ctx.is_cancelled)

    return [tile_cache_purge]


__all__ = [
    "BATCH_SIZE",
    "TASK_NAME",
    "PurgeError",
    "purge",
    "register",
    "run",
]
