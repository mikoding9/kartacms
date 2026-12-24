"""Building a published layer again after its data or its fields changed (D-118, D-178)."""

from __future__ import annotations

import json
import uuid
from collections.abc import Mapping
from typing import Any

import psycopg

__all__ = ["record_rebuild"]


def record_rebuild(
    conn: psycopg.Connection[Any], layer: Mapping[str, Any], cause_job_id: str
) -> tuple[str | None, dict[str, Any] | None]:
    """Record a published layer's rebuild at its current build's maximum zoom (D-118).

    ``layer`` has ``id`` and ``current_build_id``. Returns (the rebuild job's id,
    the row to enqueue after commit). A ``vector_tile_build`` already queued
    reads the layer when it runs, so it is the rebuild, and nothing new is
    recorded or enqueued. The new job is by whoever started ``cause_job_id``.
    """
    layer_id = str(layer["id"])
    queued = conn.execute(
        "SELECT id FROM karta.jobs WHERE type = 'vector_tile_build' AND status = 'queued' "
        "AND layer_id = %s ORDER BY created_at DESC LIMIT 1",
        (layer_id,),
    ).fetchone()
    if queued is not None:
        return str(queued["id"]), None
    build = conn.execute(
        "SELECT max_zoom FROM karta.builds WHERE id = %s", (layer["current_build_id"],)
    ).fetchone()
    if build is None:  # pragma: no cover (published implies a build)
        return None, None
    creator = conn.execute(
        "SELECT created_by FROM karta.jobs WHERE id = %s", (cause_job_id,)
    ).fetchone()
    job_id = str(uuid.uuid4())
    payload = {"job_id": job_id, "layer_id": layer_id, "max_zoom": int(build["max_zoom"])}
    conn.execute(
        "INSERT INTO karta.jobs (id, type, status, payload, layer_id, created_by) "
        "VALUES (%s, 'vector_tile_build', 'queued', %s::jsonb, %s, %s)",
        (job_id, json.dumps(payload), layer_id, creator["created_by"] if creator else None),
    )
    return job_id, {"id": job_id, "type": "vector_tile_build", "payload": payload}
