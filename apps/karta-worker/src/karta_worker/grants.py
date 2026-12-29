"""Grants to karta_app on the tables the worker creates (D-050, D-127).

The app may read, insert, update and delete rows in the data schema's tables,
and use their id sequences; it never gets DDL. The worker owns these tables, so
only it can grant on them, and only when the role exists.
"""

from __future__ import annotations

import logging
from typing import Any

import psycopg
from psycopg import sql

from karta_worker.db import Database

log = logging.getLogger(__name__)

APP_ROLE = "karta_app"
TABLE_PRIVILEGES = "SELECT, INSERT, UPDATE, DELETE"
FID_COLUMN = "karta_fid"


def app_role_exists(conn: psycopg.Connection[Any]) -> bool:
    row = conn.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP_ROLE,)).fetchone()
    return row is not None


def _grant_table(conn: psycopg.Connection[Any], schema: str, table: str) -> None:
    conn.execute(
        sql.SQL("GRANT " + TABLE_PRIVILEGES + " ON {} TO {}").format(
            sql.Identifier(schema, table), sql.Identifier(APP_ROLE)
        )
    )


def _grant_sequence(conn: psycopg.Connection[Any], schema: str, sequence: str) -> None:
    conn.execute(
        sql.SQL("GRANT USAGE ON SEQUENCE {} TO {}").format(
            sql.Identifier(schema, sequence), sql.Identifier(APP_ROLE)
        )
    )


def grant_table_for_editing(
    conn: psycopg.Connection[Any], schema: str, table: str, key: str = FID_COLUMN
) -> None:
    """Grant DML on a new table and USAGE on its id sequence to karta_app.

    The caller checks that the role exists (``app_role_exists``) and runs this
    in the transaction that creates or registers the table.
    """
    _grant_table(conn, schema, table)
    row = conn.execute(
        "SELECT n.nspname AS schema, s.relname AS name "
        "FROM pg_class s JOIN pg_namespace n ON n.oid = s.relnamespace "
        "WHERE s.oid = pg_get_serial_sequence(format('%%I.%%I', %s::text, %s::text), %s)::regclass",
        (schema, table, key),
    ).fetchone()
    if row is not None:
        _grant_sequence(conn, _col(row, "schema", 0), _col(row, "name", 1))


def _col(row: Any, name: str, index: int) -> str:
    return str(row[name] if isinstance(row, dict) else row[index])


def grant_owned_for_editing(conn: psycopg.Connection[Any], schema: str) -> tuple[int, int] | None:
    """Grant on every table and sequence in ``schema`` owned by the current user.

    Returns (tables, sequences) covered, or None when karta_app does not exist.
    Idempotent: granting a privilege already held does nothing.
    """
    if not app_role_exists(conn):
        return None
    tables = conn.execute(
        "SELECT tablename FROM pg_tables WHERE schemaname = %s AND tableowner = current_user "
        "ORDER BY tablename",
        (schema,),
    ).fetchall()
    sequences = conn.execute(
        "SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
        "WHERE n.nspname = %s AND c.relkind = 'S' AND pg_get_userbyid(c.relowner) = current_user "
        "ORDER BY c.relname",
        (schema,),
    ).fetchall()
    for row in tables:
        _grant_table(conn, schema, _col(row, "tablename", 0))
    for row in sequences:
        _grant_sequence(conn, schema, _col(row, "relname", 0))
    return len(tables), len(sequences)


def sweep_at_start(db: Database | None = None) -> None:
    """Once at worker start: make tables from before D-127 editable. Never raises."""
    schema = "the data schema"
    try:
        db = db or Database.from_env()
        schema = db.data_schema
        with db.transaction() as conn:
            covered = grant_owned_for_editing(conn, schema)
    except Exception as e:  # a failed sweep must not stop the worker
        log.warning("Could not grant editing on the tables in %s to %s: %s", schema, APP_ROLE, e)
        return
    if covered is None:
        log.info("Role %s does not exist; skipped granting on the tables in %s", APP_ROLE, schema)
        return
    log.info(
        "Granted editing to %s on %d tables and %d sequences in %s",
        APP_ROLE,
        covered[0],
        covered[1],
        schema,
    )
