"""drop_uploaded_table: drop the data table of a deleted upload layer (D-048, D-049).

``karta-app`` has already deleted the layer row. The worker owns the tables in
the data schema, so it drops this one: only in the data schema, with quoted
identifiers, ``IF EXISTS``, and never while a layer still points at it.
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

from psycopg import sql

from karta_job_types import DropUploadedTableJob
from karta_worker import messages
from karta_worker.db import Database
from karta_worker.job_run import JobRun

log = logging.getLogger(__name__)

TASK_NAME = "drop_uploaded_table"


class DropError(Exception):
    """A failure with a message for people."""


class _Drop(JobRun):
    name = TASK_NAME
    error = DropError
    fault = messages.internal_error("The deleted layer's data could not be removed.")

    def __init__(self, payload: DropUploadedTableJob, **run: Any) -> None:
        super().__init__(payload.job_id, **run)
        self.table = payload.table

    def work(self, tmp: Path) -> dict[str, Any]:
        schema, table = self.db.data_schema, self.table
        with self.db.transaction() as conn:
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
            self.job.complete(conn, result)
        log.info("job %s: dropped %s.%s (existed: %s)", self.job_id, schema, table, existed)
        return result


def run(payload: DropUploadedTableJob, *, db: Database | None = None, **run: Any) -> dict[str, Any]:
    return _Drop(payload, db=db or Database.from_env(), **run).run()
