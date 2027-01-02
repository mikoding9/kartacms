"""Building a published layer again after its data or its fields changed (D-118, D-178)."""

from __future__ import annotations

import json
import uuid
from collections.abc import Mapping
from typing import Any

import psycopg

from karta_worker.queue import add_run

__all__ = ["record_rebuild"]


def record_rebuild(
    conn: psycopg.Connection[Any], layer: Mapping[str, Any], cause_job_id: str
) -> str | None:
    """Record a published layer's rebuild at its current build's maximum zoom (D-118).

    The job and its run are added in the caller's transaction; returns the job's id.
    ``layer`` has ``id`` and ``current_build_id``. A ``vector_tile_build`` already queued
    reads the layer when it runs, so it is the rebuild, and nothing new is
    recorded. The new job is by whoever started ``cause_job_id``.
    """
    layer_id = str(layer["id"])
    queued = conn.execute(
        "SELECT id FROM karta.jobs WHERE type = 'vector_tile_build' AND status = 'queued' "
        "AND layer_id = %s ORDER BY created_at DESC LIMIT 1",
        (layer_id,),
    ).fetchone()
    if queued is not None:
        return str(queued["id"])
    build = conn.execute(
        "SELECT max_zoom FROM karta.builds WHERE id = %s", (layer["current_build_id"],)
    ).fetchone()
    if build is None:  # pragma: no cover (published implies a build)
        return None
    creator = conn.execute(
        "SELECT created_by FROM karta.jobs WHERE id = %s", (cause_job_id,)
    ).fetchone()
    person = str(creator["created_by"]) if creator and creator["created_by"] else None
    job_id = str(uuid.uuid4())
    payload = {"job_id": job_id, "layer_id": layer_id, "max_zoom": int(build["max_zoom"])}
    run_id = add_run(conn, "vector_tile_build", payload, person)
    conn.execute(
        "INSERT INTO karta.jobs (id, type, status, payload, layer_id, created_by, run_id) "
        "VALUES (%s, 'vector_tile_build', 'queued', %s::jsonb, %s, %s, %s)",
        (job_id, json.dumps(payload), layer_id, person, run_id),
    )
    return job_id
