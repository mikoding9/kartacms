"""The table behind an uploaded layer: made by one attempt, then a layer's own (D-117).

Shared by ``vector_ingest`` (from a file) and ``recipe_run`` (from other layers).
:class:`TableRun` is an attempt that makes tables in the data schema: they carry the
job's comment, so that a later attempt finds what an earlier one left, and nobody drops
one that a layer reads. Its ``swap`` puts a new table behind a layer that exists, in the
caller's transaction, after checking what depends on the old columns.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Iterable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any, ClassVar

import psycopg
from psycopg import sql

from karta_worker import attachment_imports, attachments, grants, messages
from karta_worker.db import Database
from karta_worker.field_names import rule_attributes, style_columns
from karta_worker.job_run import JobRun, Stopped
from karta_worker.plain_tables import why_not_plain
from karta_worker.queue import JobQueue
from karta_worker.rebuild import record_rebuild
from karta_worker.rules import rule_problems

log = logging.getLogger(__name__)

__all__ = [
    "EMPTY_REFUSED",
    "FAMILY_WORDS",
    "REPLACE_HINT",
    "RETIRED_SQL",
    "RETIRE_SQL",
    "ROW_RULES_KEPT",
    "Misfit",
    "NewData",
    "TableRun",
    "attachments_message",
    "check_fit",
    "column_changes",
    "drop_retired",
    "family_mismatch_message",
    "misfit_message",
    "style_warnings",
]

REPLACE_HINT = "To go ahead, replace again and allow removing what no longer fits."
# karta.style_family -> plain words (singular, plural).
FAMILY_WORDS = {
    "point": ("point", "points"),
    "line": ("line", "lines"),
    "polygon": ("polygon", "polygons"),
    "geometry": ("mixed", "mixed geometries"),
}


def family_mismatch_message(new_family: str, old_family: str) -> str:
    new_one, _ = FAMILY_WORDS.get(new_family, (new_family, new_family))
    old_one, old_many = FAMILY_WORDS.get(old_family, (old_family, old_family))
    return (
        f"The new data has {new_one} geometries; this layer draws {old_many}. Upload a file "
        f"with {old_one} geometries, or add the file as a new layer."
    )


@dataclass(slots=True)
class Misfit:
    """What on a layer no longer fits its new columns (D-117)."""

    permissions: list[dict[str, Any]] = field(default_factory=list)
    """Permissions whose row rule no longer validates: ``id``, ``team_id``, ``action``."""
    missing: list[str] = field(default_factory=list)
    """Columns the layer still uses that the new data lacks."""
    feature_id_column: str | None = None
    """The feature-id column, when it is gone."""
    time_attribute: str | None = None
    """The time attribute, when it is gone."""

    def __bool__(self) -> bool:
        return bool(self.permissions or self.feature_id_column or self.time_attribute)

    @property
    def reset(self) -> list[str]:
        out = []
        if self.feature_id_column:
            out.append("feature_id_column")
        if self.time_attribute:
            out.append("time_attribute")
        return out


def check_fit(
    layer: Mapping[str, Any],
    permissions: Iterable[Mapping[str, Any]],
    attributes: list[dict[str, Any]],
) -> Misfit:
    """Row rules (any action), the feature-id column and the time attribute against new columns."""
    names = {str(a["name"]) for a in attributes}
    misfit = Misfit()
    missing: set[str] = set()
    for permission in permissions:
        rule = permission.get("row_filter")
        if rule is None:
            continue
        if rule_problems(rule, attributes):
            misfit.permissions.append(
                {
                    "id": str(permission["id"]),
                    "team_id": str(permission["team_id"]),
                    "action": str(permission["action"]),
                }
            )
            missing |= rule_attributes(rule) - names
    fid = layer.get("feature_id_column")
    if fid and fid != "karta_fid" and fid not in names:
        misfit.feature_id_column = str(fid)
        missing.add(str(fid))
    time_attribute = layer.get("time_attribute")
    if time_attribute and time_attribute not in names:
        misfit.time_attribute = str(time_attribute)
        missing.add(str(time_attribute))
    misfit.missing = sorted(missing)
    return misfit


ROW_RULES_KEPT = (
    "The new data lacks columns that a row rule on this layer uses. "
    "Only an admin can remove a row rule, so ask an admin to replace the data."
)


EMPTY_REFUSED = "The new file has no rows, but this layer's data has some, so the data was kept."


def attachments_message(count: int) -> str:
    """A replace nobody agreed to: attachments belong to the old data's features (D-186)."""
    has = "1 photo or file" if count == 1 else f"{count} photos and files"
    return (
        f"Features of this layer have {has}, which would be removed with the data, "
        "so the data was kept. To go ahead, replace again and agree to remove them."
    )


def misfit_message(misfit: Misfit) -> str:
    """One message for a refused replace: what is missing and what it affects."""
    parts = []
    if misfit.missing:
        listed = ", ".join(f'"{name}"' for name in misfit.missing)
        word = "column" if len(misfit.missing) == 1 else "columns"
        parts.append(f"The new data lacks the {word} {listed}, which this layer uses.")
    count = len(misfit.permissions)
    if count:
        parts.append(
            "1 row rule no longer fits." if count == 1 else f"{count} row rules no longer fit."
        )
    if misfit.feature_id_column:
        parts.append(f'The feature-id column "{misfit.feature_id_column}" is gone.')
    if misfit.time_attribute:
        parts.append(f'The time attribute "{misfit.time_attribute}" is gone.')
    parts.append(REPLACE_HINT)
    return " ".join(parts)


def style_warnings(
    styles: Iterable[Mapping[str, Any]], attributes: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Styles that read columns the new data lacks: ``style_id``, ``style_name``, ``columns``."""
    names = {str(a["name"]) for a in attributes}
    out = []
    for style in styles:
        gone = sorted(style_columns(style.get("spec")) - names)
        if gone:
            out.append(
                {"style_id": str(style["id"]), "style_name": str(style["name"]), "columns": gone}
            )
    return out


def column_changes(
    old: Iterable[Mapping[str, Any]], new: Iterable[Mapping[str, Any]]
) -> tuple[list[str], list[str]]:
    """(added, removed) column names, each in its table's order."""
    old_names = [str(a["name"]) for a in old]
    new_names = [str(a["name"]) for a in new]
    added = [n for n in new_names if n not in set(old_names)]
    removed = [n for n in old_names if n not in set(new_names)]
    return added, removed


RETIRE_SQL = """
INSERT INTO karta.retired_tables (schema_name, table_name, layer_id, job_id)
VALUES (%s, %s, %s, %s) ON CONFLICT DO NOTHING
"""


# Past the grace period and unused. A made layer gets a new table with every run, so its old
# ones go after RECIPE_GRACE_MINUTES (D-253): no address that lasts names a table, and every
# karta-app asks for the layer again within a minute.
RECIPE_GRACE_MINUTES = 10
_TABLE_UNUSED = """
NOT EXISTS (
  SELECT 1 FROM karta.layers l
  WHERE l.source_schema = r.schema_name AND l.source_table = r.table_name
)
"""
RETIRED_SQL = f"""
SELECT r.table_name FROM karta.retired_tables r
WHERE r.schema_name = %(schema)s
  AND (r.retired_at <= now() - make_interval(secs => %(grace)s)
    OR r.retired_at <= now() - interval '{RECIPE_GRACE_MINUTES} minutes'
      AND EXISTS (SELECT 1 FROM karta.recipes c WHERE c.layer_id = r.layer_id))
  AND {_TABLE_UNUSED}
  AND (%(layers)s::uuid[] IS NULL OR r.layer_id = ANY(%(layers)s::uuid[]))
ORDER BY r.retired_at
"""  # noqa: S608 (fixed text, no input)
DELETE_RETIRED_SQL = f"""
DELETE FROM karta.retired_tables r
WHERE r.schema_name = %s AND r.table_name = %s AND {_TABLE_UNUSED}
"""  # noqa: S608 (fixed text, no input)


def drop_retired(db: Database, name: str) -> bool:
    """Drop a retired table of the data schema, unless a layer points at it again. False too
    when somebody still reads it: a later cleanup tries again."""
    schema = db.data_schema
    try:
        # The row and the table go in one transaction.
        with db.transaction() as conn:
            conn.execute("SELECT set_config('lock_timeout', '2s', true)")
            if not conn.execute(DELETE_RETIRED_SQL, (schema, name)).rowcount:
                return False
            conn.execute(sql.SQL("DROP TABLE IF EXISTS {}").format(sql.Identifier(schema, name)))
    except psycopg.errors.LockNotAvailable:
        log.info("retired table %s.%s is in use; it is dropped later", schema, name)
        return False
    log.info("dropped retired table %s.%s", schema, name)
    return True


@dataclass(slots=True)
class NewData:
    """A table to put behind a layer, and what the swap may do for it."""

    table: str
    upload_id: str | None = None
    """The upload it came from."""
    drop_attachments: bool = False
    refuse_empty: bool = False
    keep_row_rules: bool = False
    allow_dropped_columns: bool = False


class TableRun(JobRun):
    """An attempt that makes tables. The subclass sets ``schema`` and ``comment``."""

    not_plain: ClassVar[str]
    """What people read when the table is not a plain one (D-223)."""
    schema: str
    comment: str
    """On each table of the job, and on no other job's."""
    created: list[str]
    """Tables this attempt may have made and no layer has yet."""

    # --- What a refused swap says ---

    def family_message(self, new_family: str, old_family: str) -> str:
        return family_mismatch_message(new_family, old_family)

    def misfit_text(self, misfit: Misfit) -> str:
        return misfit_message(misfit)

    # --- The layer ---

    def _read_layer(
        self, conn: psycopg.Connection, layer_id: str, *, lock: bool = False
    ) -> dict[str, Any] | None:
        query = (
            "SELECT id, kind, source_type, source_schema, source_table, geometry_type, "
            "attributes, mode, current_build_id, feature_id_column, time_attribute "
            "FROM karta.layers WHERE id = %s"
        )
        return conn.execute(query + (" FOR UPDATE" if lock else ""), (layer_id,)).fetchone()

    def swap(
        self, conn: psycopg.Connection, layer: Mapping[str, Any], new_data: NewData
    ) -> tuple[dict[str, Any], dict[str, Any] | None]:
        """Put the new table behind the layer. Returns (what changed, for the job's result;
        the rebuild to enqueue after commit).

        ``layer`` is its row, locked in this transaction. The old table is retired: cleanup
        drops it. A published layer's rebuild is recorded (D-118).
        """
        layer_id, table = str(layer["id"]), new_data.table
        old_table = str(layer["source_table"])
        self._hold_table(conn, table)
        self._require_plain(conn, table)
        # Adding or restoring one takes the layer's lock too, so none is missed.
        attached = attachments.count_live(conn, layer_id)
        if attached and not new_data.drop_attachments:
            raise self.error(attachments_message(attached))
        # Before the geometries are compared: an empty file has none.
        if (
            new_data.refuse_empty
            and not self._has_rows(conn, table)
            and self._has_rows(conn, old_table)
        ):
            raise self.error(EMPTY_REFUSED)
        if grants.app_role_exists(conn):  # D-050, D-127
            grants.grant_table_for_editing(conn, self.schema, table)
        new = conn.execute(
            "SELECT geometry_type, srid, attributes, extent "
            "FROM karta.describe_source(%s, %s, 'geom')",
            (self.schema, table),
        ).fetchone()
        attributes = list(new["attributes"] or [])
        families = conn.execute(
            "SELECT karta.style_family(%s) AS old, karta.style_family(%s) AS new",
            (layer["geometry_type"], new["geometry_type"]),
        ).fetchone()
        if families["old"] != families["new"]:
            raise self.error(self.family_message(families["new"], families["old"]))

        permissions = conn.execute(
            "SELECT id, team_id, action::text AS action, row_filter FROM karta.permissions "
            "WHERE layer_id = %s AND row_filter IS NOT NULL ORDER BY created_at, id",
            (layer_id,),
        ).fetchall()
        misfit = check_fit(layer, permissions, attributes)
        if misfit.permissions and new_data.keep_row_rules:
            raise self.error(ROW_RULES_KEPT)
        if misfit and not new_data.allow_dropped_columns:
            raise self.error(self.misfit_text(misfit))
        for permission in misfit.permissions:
            # Export and write need read (D-099, D-125): they go with it (D-168).
            conn.execute(
                "DELETE FROM karta.permissions WHERE id = %s "
                "OR (%s = 'read' AND layer_id = %s AND team_id = %s)",
                (permission["id"], permission["action"], layer_id, permission["team_id"]),
            )
            self._notify(conn, "permission", permission["id"], "delete")

        styles = conn.execute(
            "SELECT id, name, spec FROM karta.styles WHERE layer_id = %s ORDER BY created_at, id",
            (layer_id,),
        ).fetchall()
        added, removed = column_changes(layer["attributes"] or [], attributes)
        changes: dict[str, Any] = {
            "layer_ids": [layer_id],
            "tables": [table],
            "replaced_table": old_table,
            "columns_added": added,
            "columns_removed": removed,
            "features_before": self._reltuples(conn, old_table),
            "features_after": self._reltuples(conn, table),
            "removed_permissions": misfit.permissions,
            "reset": misfit.reset,
            "style_warnings": style_warnings(styles, attributes),
            "attachments_removed": attached,
        }
        conn.execute(
            """
            UPDATE karta.layers SET source_table = %s, attributes = %s::jsonb,
              geometry_type = %s, srid = %s, extent = %s, upload_id = %s,
              feature_id_column = CASE WHEN %s THEN NULL ELSE feature_id_column END,
              time_attribute = CASE WHEN %s THEN NULL ELSE time_attribute END,
              revision = revision + 1, updated_at = now()
            WHERE id = %s
            """,
            (
                table,
                json.dumps(attributes),
                new["geometry_type"],
                new["srid"],
                new["extent"],
                new_data.upload_id,
                misfit.feature_id_column is not None,
                misfit.time_attribute is not None,
                layer_id,
            ),
        )
        # A made layer that was kept counted on whoever kept it; its data is another's now.
        conn.execute("DELETE FROM karta.kept_layers WHERE layer_id = %s", (layer_id,))
        attachments.delete_with_data(conn, layer_id, self.job_id)
        attachment_imports.end_by_replace(conn, layer_id)
        conn.execute(RETIRE_SQL, (self.schema, old_table, layer_id, self.job_id))
        changes["rebuild_job_id"], rebuild = None, None
        if layer["mode"] == "published":
            changes["rebuild_job_id"], rebuild = record_rebuild(conn, layer, self.job_id)
        self._notify(conn, "layer", layer_id, "update")
        return changes, rebuild

    @contextmanager
    def described(self, function: str, message: str) -> Iterator[None]:
        """A refusal by one of the catalogue's own functions, in words for people."""
        try:
            yield
        except psycopg.Error as e:
            if e.diag.sqlstate == "KA001" and e.diag.message_primary:
                log.warning("job %s: %s: %s", self.job_id, function, e.diag.message_primary)
                raise self.error(messages.internal_error(message)) from e
            raise

    def _enqueue(self, job: dict[str, Any], queue: JobQueue | None) -> None:
        """After commit (D-061, D-118); a failure is recorded on the rebuild job."""
        queue = queue or JobQueue(lambda: self.db.connect(), None)
        if queue.enqueue(job) is None:
            log.warning("job %s: rebuild %s could not be enqueued", self.job_id, job["id"])

    # --- Tables ---

    def discard(self) -> None:
        names, self.created = self.created, []
        for name in names:
            try:
                self._drop_table(name)
            except Exception:
                log.exception("job %s: could not drop table %s", self.job_id, name)

    def _reltuples(self, conn: psycopg.Connection, table: str) -> int | None:
        """The planner's row count after ANALYZE, or None when unknown."""
        row = conn.execute(
            "SELECT c.reltuples FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
            "WHERE n.nspname = %s AND c.relname = %s",
            (self.schema, table),
        ).fetchone()
        if row is None or row["reltuples"] is None or row["reltuples"] < 0:
            return None
        return int(row["reltuples"])

    def _has_rows(self, conn: psycopg.Connection, table: str) -> bool:
        query = sql.SQL("SELECT EXISTS (SELECT 1 FROM {}) AS found")
        row = conn.execute(query.format(sql.Identifier(self.schema, table))).fetchone()
        return bool(row["found"])

    def _notify(self, conn: psycopg.Connection, entity: str, entity_id: str, action: str) -> None:
        conn.execute(
            "SELECT pg_notify('karta_catalog', %s)",
            (json.dumps({"entity": entity, "id": entity_id, "action": action}),),
        )

    def drop_leftovers(self) -> None:
        """Drop the tables earlier attempts of this job left behind (found by their comment)."""
        with self.db.transaction() as conn:
            # No later attempt begins until we have the list, so none of it is a later one's.
            if not self.job.is_latest(conn):
                raise Stopped
            rows = conn.execute(
                """
                SELECT c.relname AS name
                FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = %s AND c.relkind IN ('r', 'p')
                  AND obj_description(c.oid, 'pg_class') = %s
                  AND NOT EXISTS (
                    SELECT 1 FROM karta.layers l
                    WHERE l.source_schema = n.nspname AND l.source_table = c.relname)
                """,
                (self.schema, self.comment),
            ).fetchall()
        for row in rows:
            try:
                self._drop_table(row["name"], lock_timeout="5s")
            except psycopg.errors.LockNotAvailable:
                # The attempt that made it still holds it. We load into a table of our own.
                with self.db.connect() as conn:
                    conn.execute(RETIRE_SQL, (self.schema, row["name"], None, self.job_id))
                log.warning(
                    "job %s: %s is still in use; cleanup drops it", self.job_id, row["name"]
                )

    def _drop_table(self, name: str, lock_timeout: str = "0") -> bool:
        """Drop a table of this job unless a layer points at it. True when it was dropped.

        The attempt that made a leftover may be registering this very table. It holds
        the table's lock until it commits
        (:meth:`_hold_table`): the layers are checked again once we have ours.
        """
        table = sql.Identifier(self.schema, name)

        def in_use() -> bool:
            query = "SELECT 1 FROM karta.layers WHERE source_schema = %s AND source_table = %s"
            return conn.execute(query, (self.schema, name)).fetchone() is not None

        try:
            with self.db.transaction() as conn:
                conn.execute("SELECT set_config('lock_timeout', %s, true)", (lock_timeout,))
                if not in_use():  # never lock a layer's table for nothing
                    conn.execute(sql.SQL("LOCK TABLE {} IN ACCESS EXCLUSIVE MODE").format(table))
                    if not in_use():
                        conn.execute(sql.SQL("DROP TABLE {}").format(table))
                        log.info("job %s: dropped table %s.%s", self.job_id, self.schema, name)
                        return True
        except psycopg.errors.UndefinedTable:
            return False  # never created, or already gone
        log.warning("job %s: kept %s.%s, a layer uses it", self.job_id, self.schema, name)
        return False

    def _hold_table(self, conn: psycopg.Connection, name: str) -> None:
        """Keep the table from being dropped until this transaction ends (_drop_table)."""
        table = sql.Identifier(self.schema, name)
        conn.execute(sql.SQL("LOCK TABLE {} IN ACCESS SHARE MODE").format(table))

    def _require_plain(self, conn: psycopg.Connection, name: str) -> None:
        """karta_app uses a layer's table with its own rights: only a plain one (D-223)."""
        reason = why_not_plain(conn, self.schema, name)
        if reason is not None:
            log.error("job %s: refused %s.%s: it %s", self.job_id, self.schema, name, reason)
            raise self.error(messages.internal_error(self.not_plain))
