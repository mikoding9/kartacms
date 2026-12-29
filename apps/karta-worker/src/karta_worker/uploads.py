"""The upload a job loads: taken by one attempt, and told how it ended."""

from __future__ import annotations

import logging
from typing import Any

import psycopg

from karta_worker import messages
from karta_worker.job_run import JobRun, Stopped
from karta_worker.jobs import safe_error

log = logging.getLogger(__name__)

__all__ = ["claim", "mark_failed"]

CLAIM_SQL = """
UPDATE karta.uploads SET status = 'processing', error = NULL, updated_at = now()
WHERE id = %s AND status IN ('uploaded', 'processing', 'failed')
RETURNING storage_key, filename, size
"""
FAILED_SQL = """
UPDATE karta.uploads SET status = 'failed', error = %s, updated_at = now()
WHERE id = %s AND status = 'processing'
"""


def claim(run: JobRun, upload_id: str) -> dict[str, Any]:
    """Marks the upload ``processing``; raises ``run.error`` when it can't be loaded."""
    with run.db.transaction() as conn:
        if not run.job.is_latest(conn):
            raise Stopped
        row = conn.execute(CLAIM_SQL, (upload_id,)).fetchone()
        if row is not None:
            return row
        current = conn.execute(
            "SELECT status FROM karta.uploads WHERE id = %s", (upload_id,)
        ).fetchone()
    if current is None:
        raise run.error("The upload was not found.")
    log.warning("job %s: upload %s is %s", run.job_id, upload_id, current["status"])
    raise run.error(messages.UPLOAD_NOT_WAITING)


def mark_failed(conn: psycopg.Connection[Any], upload_id: str, message: str) -> None:
    conn.execute(FAILED_SQL, (safe_error(message), upload_id))
