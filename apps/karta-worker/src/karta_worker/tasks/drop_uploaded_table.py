"""drop_uploaded_table: drop the data table of a deleted upload layer (D-048, D-049).

``karta-app`` has already deleted the layer row. The worker owns the tables in
the data schema, so it drops this one: only in the data schema, with quoted
identifiers, ``IF EXISTS``, and never while a layer still points at it.
"""

from __future__ import annotations

import logging
from datetime import timedelta
from typing import Any

from hatchet_sdk import Context, Hatchet
from hatchet_sdk.runnables.workflow import BaseWorkflow
from psycopg import sql

from karta_job_types import DropUploadedTableJob
from karta_worker import messages
from karta_worker.db import Database
from karta_worker.jobs import JobNotRunning, JobRecord
from karta_worker.waiting import WAIT_LIMIT

log = logging.getLogger(__name__)

TASK_NAME = "drop_uploaded_table"
EXECUTION_TIMEOUT = timedelta(minutes=5)


class DropError(Exception):
    """A failure with a message for people."""


def run(
    payload: DropUploadedTableJob, *, run_id: str | None = None, db: Database | None = None
) -> dict[str, Any]:
    db = db or Database.from_env()
    schema = db.data_schema
    job = JobRecord(payload.job_id, lambda: db.connect())
    if job.start(run_id) is None:
        log.info("job %s is not queued or running; nothing to do", payload.job_id)
        return {"status": "skipped"}
    table = payload.table
    try:
        with db.transaction() as conn:
            registered = conn.execute(
                "SELECT 1 FROM karta.layers WHERE source_schema = %s AND source_table = %s",
                (schema, table),
            ).fetchone()
            if registered is not None:
                raise DropError(f"{schema}.{table} still belongs to a layer; it was not dropped.")
            existed = conn.execute(
                "SELECT to_regclass(%s) IS NOT NULL AS exists",
                (sql.Identifier(schema, table).as_string(conn),),
            ).fetchone()["exists"]
            conn.execute(sql.SQL("DROP TABLE IF EXISTS {}").format(sql.Identifier(schema, table)))
            result = {"schema": schema, "table": table, "dropped": bool(existed)}
            job.complete(conn, result)
    except JobNotRunning:
        log.info("job %s was cancelled; the table was left in place", payload.job_id)
        return {"status": "cancelled"}
    except DropError as e:
        job.fail(str(e))
        raise
    except Exception as e:
        log.exception("drop_uploaded_table %s failed for %s.%s", payload.job_id, schema, table)
        job.fail(messages.internal_error("The deleted layer's data could not be removed."))
        raise DropError("internal error") from e
    log.info("job %s: dropped %s.%s (existed: %s)", payload.job_id, schema, table, existed)
    return result


def register(hatchet: Hatchet) -> list[BaseWorkflow]:
    @hatchet.task(
        name=TASK_NAME,
        input_validator=DropUploadedTableJob,
        execution_timeout=EXECUTION_TIMEOUT,
        schedule_timeout=WAIT_LIMIT,
        retries=0,  # a retry is a new run started from the API (contract)
    )
    def drop_uploaded_table(payload: DropUploadedTableJob, ctx: Context) -> dict[str, Any]:
        return run(payload, run_id=ctx.workflow_run_id)

    return [drop_uploaded_table]
