"""layer_create: a layer that starts empty (D-179).

One transaction makes the table in the data schema, in WGS84, with the same key,
geometry column, index and grants as a loaded one, registers it with
``karta.register_layer``, gives the team its permissions and completes the job.
From then on it is an uploaded layer without a file.
"""

from __future__ import annotations

import json
import logging
from datetime import timedelta
from typing import Any

import psycopg
from hatchet_sdk import Context, Hatchet
from hatchet_sdk.runnables.workflow import BaseWorkflow
from psycopg import sql

from karta_job_types import LayerCreateJob
from karta_worker import grants, teams
from karta_worker.db import Database
from karta_worker.fields import MAX_FIELDS, FieldError, check_name, column_sql, name_taken
from karta_worker.jobs import JobNotRunning, JobRecord
from karta_worker.styles import load_starting_styles
from karta_worker.tasks.vector_ingest import table_name
from karta_worker.waiting import WAIT_LIMIT

log = logging.getLogger(__name__)

TASK_NAME = "layer_create"
EXECUTION_TIMEOUT = timedelta(minutes=5)
GEOMETRY_COLUMN = "geom"
GEOMETRY_TYPES = {"point": "MultiPoint", "line": "MultiLineString", "polygon": "MultiPolygon"}


def _check_fields(payload: LayerCreateJob) -> None:
    if len(payload.fields) > MAX_FIELDS:
        raise FieldError(f"A layer can have at most {MAX_FIELDS} fields.")
    taken = [grants.FID_COLUMN, GEOMETRY_COLUMN]
    for item in payload.fields:
        check_name(item.name)
        if name_taken(item.name, taken):
            raise FieldError(f'Two fields can\'t both be named "{item.name}".')
        taken.append(item.name)


def _free_table_name(conn: psycopg.Connection[Any], schema: str, title: str, job_id: str) -> str:
    for attempt in range(100):
        name = table_name(title, job_id, 0, attempt)
        row = conn.execute(
            "SELECT to_regclass(%s) IS NULL AS free",
            (sql.Identifier(schema, name).as_string(conn),),
        ).fetchone()
        if row["free"]:
            return name
    raise FieldError("No free table name was found.")  # pragma: no cover (100 collisions)


def _create(conn: psycopg.Connection[Any], schema: str, payload: LayerCreateJob) -> str:
    """The empty table, as ``vector_ingest`` would have loaded it. Returns its name."""
    name = _free_table_name(conn, schema, payload.title, str(payload.job_id))
    table = sql.Identifier(schema, name)
    columns = [
        sql.SQL("{} bigserial PRIMARY KEY").format(sql.Identifier(grants.FID_COLUMN)),
        sql.SQL("{} geometry({}, 4326)").format(
            sql.Identifier(GEOMETRY_COLUMN), sql.SQL(GEOMETRY_TYPES[payload.geometry_type.value])
        ),
        *(column_sql(f.name, f.type.value) for f in payload.fields),
    ]
    conn.execute(sql.SQL("CREATE TABLE {} ({})").format(table, sql.SQL(", ").join(columns)))
    conn.execute(
        sql.SQL("CREATE INDEX ON {} USING gist ({})").format(table, sql.Identifier(GEOMETRY_COLUMN))
    )
    conn.execute(
        sql.SQL("COMMENT ON TABLE {} IS {}").format(
            table, sql.Literal(f"kartaCMS: made empty by job {payload.job_id}")
        )
    )
    return name


def run(
    payload: LayerCreateJob, *, run_id: str | None = None, db: Database | None = None
) -> dict[str, Any]:
    db = db or Database.from_env()
    job = JobRecord(payload.job_id, lambda: db.connect())
    if job.start(run_id) is None:
        log.info("job %s is not queued or running; nothing to do", payload.job_id)
        return {"status": "skipped"}
    try:
        _check_fields(payload)
        styles = json.dumps(load_starting_styles())
        with db.transaction() as conn:
            table = _create(conn, db.data_schema, payload)
            if grants.app_role_exists(conn):  # D-050, D-127
                grants.grant_table_for_editing(conn, db.data_schema, table)
            row = conn.execute(
                "SELECT karta.register_layer('upload', %s, %s, %s, NULL, %s, %s::jsonb, NULL) "
                "AS id",
                (db.data_schema, table, GEOMETRY_COLUMN, payload.title, styles),
            ).fetchone()
            layer_id = str(row["id"])
            result: dict[str, Any] = {"layer_ids": [layer_id], "tables": [table]}
            if payload.team_id is not None and not teams.give_new_layers(
                conn, payload.team_id, [layer_id], teams.VECTOR_ACTIONS
            ):
                result["team_gone"] = True
            job.complete(conn, result, layer_id)
    except JobNotRunning:
        log.info("job %s was cancelled; no layer was made", payload.job_id)
        return {"status": "cancelled"}
    except FieldError as e:
        job.fail(str(e))
        raise
    except Exception as e:
        log.exception("layer_create %s failed", payload.job_id)
        job.fail("The layer could not be made: an internal error; see the worker log.")
        raise FieldError("internal error") from e
    log.info("job %s: made the empty layer %s (%s)", payload.job_id, layer_id, table)
    return result


def register(hatchet: Hatchet) -> list[BaseWorkflow]:
    @hatchet.task(
        name=TASK_NAME,
        input_validator=LayerCreateJob,
        execution_timeout=EXECUTION_TIMEOUT,
        schedule_timeout=WAIT_LIMIT,
        retries=0,  # a retry is a new run started from the API (contract)
    )
    def layer_create(payload: LayerCreateJob, ctx: Context) -> dict[str, Any]:
        return run(payload, run_id=ctx.workflow_run_id)

    return [layer_create]
