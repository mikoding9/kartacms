"""layer_fields: add, rename or remove a field of an uploaded layer (D-178).

One transaction changes the column and everything in the catalogue that names
it (:mod:`karta_worker.field_names` lists those places), and completes the job.
So a job that fails, is cancelled or dies midway changes nothing.

Order, inside the transaction:

1. Lock the layer row, as feature edits, a replace and every settings change do.
2. Check the layer, its table, the names, and what else is open on the layer.
3. Rewrite the catalogue.
4. ``ALTER TABLE``, last: it needs the table's exclusive lock, and live tiles
   wait behind it from the moment it asks.
5. Complete the job, send the NOTIFYs, and for a published layer record its rebuild.

A build that is going on is waited for in the same way: saving a feature of a
published layer starts one, also after this job was recorded.

The locks are asked for with a short ``lock_timeout``. When a long read holds
the table, the transaction is rolled back, which lets the waiting tiles go on,
and tried again after a pause.

Only a table in the data schema that an uploaded layer owns is ever altered
(rule 1). An added column is nullable and has no default, so PostgreSQL only
changes its catalog, whatever the number of rows.
"""

from __future__ import annotations

import json
import logging
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import timedelta
from typing import Any

import psycopg
from hatchet_sdk import Context, Hatchet
from hatchet_sdk.runnables.workflow import BaseWorkflow
from psycopg import sql

from karta_job_types import LayerFieldsJob
from karta_worker import messages
from karta_worker.db import Database
from karta_worker.field_names import (
    rename_in_design,
    rename_in_interaction,
    rename_in_rule,
    rename_in_style,
    rule_attributes,
    style_columns,
)
from karta_worker.fields import (
    COLUMN_TYPES,
    MAX_FIELDS,
    FieldError,
    check_name,
    column_sql,
    name_taken,
)
from karta_worker.jobs import JobNotRunning, JobRecord
from karta_worker.queue import JobQueue, RunTask, hatchet_runner
from karta_worker.rebuild import record_rebuild
from karta_worker.rules import rule_problems
from karta_worker.waiting import WAIT_LIMIT

log = logging.getLogger(__name__)

TASK_NAME = "layer_fields"
EXECUTION_TIMEOUT = timedelta(hours=1)

# How long live tiles may have to wait behind this job, each time it tries.
LOCK_TIMEOUT = "1s"
FIRST_PAUSE_SECONDS = 2.0
LONGEST_PAUSE_SECONDS = 30.0
GIVE_UP_AFTER_SECONDS = 600.0

# A row rule reaches the tile path through each replica's catalog cache, which
# may be this old when a NOTIFY was lost (D-044: a TTL of about 60 s). So a freed
# name rests on every layer: the rule in a cache may be one that is gone by now.
NAME_REST_SECONDS = 90

_BUSY_TABLE = "The layer is in constant use, so its table could not be changed. Try again later."
_BUILDING = "The layer is being built. Try again when that is finished."
_OPEN_JOBS = {
    "vector_ingest": "The layer's data is being replaced. Try again when that is finished.",
    "export": "The layer is being exported. Try again when that is finished.",
}


class _Building(Exception):
    """A build of the layer is queued or running: wait for it."""


class _Stopped(Exception):
    """The job was cancelled, or the task runner stopped the task."""


@dataclass(slots=True)
class FieldsDeps:
    db: Database
    queue: JobQueue
    sleep: Callable[[float], None] = time.sleep
    clock: Callable[[], float] = time.monotonic
    give_up_after: float = GIVE_UP_AFTER_SECONDS

    @classmethod
    def from_env(cls, run_task: RunTask | None = None) -> FieldsDeps:
        db = Database.from_env()
        return cls(db=db, queue=JobQueue(lambda: db.connect(), run_task))


@dataclass(slots=True)
class _Change:
    """The catalogue after the change, as far as the layer row goes."""

    attributes: list[dict[str, Any]]
    fields: list[dict[str, Any]]
    popup_title: str | None
    search_attributes: list[str]
    time_attribute: str | None
    feature_id_column: str | None
    ddl: sql.Composed
    result: dict[str, Any] = field(default_factory=dict)


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False)


class _LayerFields:
    def __init__(
        self,
        payload: LayerFieldsJob,
        deps: FieldsDeps,
        stop: Callable[[], bool],
        run_id: str | None,
    ) -> None:
        self.payload = payload
        self.deps = deps
        self.schema = deps.db.data_schema
        self.job_id = str(payload.job_id)
        self.layer_id = str(payload.layer_id)
        self.action = payload.action.value
        self.name = payload.name
        self.new_name = payload.new_name or ""
        self.field_type = payload.type.value if payload.type is not None else ""
        self.job = JobRecord(
            payload.job_id, lambda: deps.db.connect(), quick=lambda: deps.db.connect(quick=True)
        )
        self.stop = stop
        self.run_id = run_id

    def run(self) -> dict[str, Any]:
        if self.job.start(self.run_id) is None:
            log.info("job %s is not queued or running; nothing to do", self.job_id)
            return {"status": "skipped"}
        try:
            self._check_payload()
            result, rebuild = self._until_free()
        except _Stopped, JobNotRunning:
            return self._stopped()
        except FieldError as e:
            self.job.fail(str(e))
            raise
        except Exception as e:
            log.exception("layer_fields %s failed", self.job_id)
            self.job.fail(messages.internal_error("The field could not be changed."))
            raise FieldError("internal error") from e
        if rebuild is not None:  # after commit (D-061); a failure is recorded on the rebuild
            self.deps.queue.enqueue(rebuild)
        log.info("job %s: %s a field of layer %s", self.job_id, self.action, self.layer_id)
        return result

    def _stopped(self) -> dict[str, Any]:
        if self.job.cancelled or not self.job.is_running():
            log.info("job %s was cancelled; nothing changed", self.job_id)
            return {"status": "cancelled"}
        self.job.fail(messages.stopped())
        return {"status": "stopped"}

    def _check_payload(self) -> None:
        if self.action == "add":
            if not self.field_type:
                raise FieldError("A new field needs a type.")
            check_name(self.name)
        elif self.action == "rename":
            if not self.new_name:
                raise FieldError("A field needs a name.")
            check_name(self.new_name)

    def _until_free(self) -> tuple[dict[str, Any], dict[str, Any] | None]:
        """The transaction, again while someone else holds a lock it needs."""
        until = self.deps.clock() + self.deps.give_up_after
        pause = FIRST_PAUSE_SECONDS
        while True:
            try:
                # The edit history of a layer can be long, so its rewrite gets the load limit.
                with (
                    self.deps.db.connect(autocommit=False, load=True) as conn,
                    conn.transaction(),
                ):
                    return self._change(conn)
            except (
                _Building,
                psycopg.errors.LockNotAvailable,
                psycopg.errors.DeadlockDetected,
            ) as e:
                if self.deps.clock() + pause > until:
                    raise FieldError(_BUILDING if isinstance(e, _Building) else _BUSY_TABLE) from e
                log.info("job %s: the layer is in use; trying again in %g s", self.job_id, pause)
            except psycopg.errors.TooManyColumns as e:
                # Removed columns count until the table is written anew.
                raise FieldError(
                    "The layer's table can't take more columns. Replace the layer's data to go on."
                ) from e
            except psycopg.errors.DependentObjectsStillExist as e:
                raise FieldError(
                    "Something else in the database depends on this field, such as a view."
                ) from e
            self._pause(pause)
            pause = min(pause * 2, LONGEST_PAUSE_SECONDS)

    def _pause(self, seconds: float) -> None:
        left = seconds
        while left > 0:
            if self.stop() or not self.job.still_running():
                raise _Stopped
            step = min(left, 2.0)
            self.deps.sleep(step)
            left -= step
        if self.stop() or not self.job.still_running():
            raise _Stopped

    # --- The transaction ---

    def _change(
        self, conn: psycopg.Connection[Any]
    ) -> tuple[dict[str, Any], dict[str, Any] | None]:
        conn.execute(sql.SQL("SET LOCAL lock_timeout = {}").format(sql.Literal(LOCK_TIMEOUT)))
        layer = self._locked_layer(conn)
        table = sql.Identifier(self.schema, str(layer["source_table"]))
        columns = self._columns(conn, table)
        self._check_open_jobs(conn, layer)
        rules = conn.execute(
            "SELECT id, row_filter FROM karta.permissions "
            "WHERE layer_id = %s AND row_filter IS NOT NULL ORDER BY id",
            (self.layer_id,),
        ).fetchall()

        if self.action == "add":
            change = self._add(conn, layer, table, columns, rules)
        elif self.action == "rename":
            change = self._rename(conn, layer, table, columns, rules)
        else:
            change = self._remove(conn, layer, table, columns, rules)

        conn.execute(
            """
            UPDATE karta.layers SET attributes = %s::jsonb, fields = %s::jsonb, popup_title = %s,
              search_attributes = %s::text[], time_attribute = %s, feature_id_column = %s,
              revision = revision + 1, updated_at = now()
            WHERE id = %s
            """,
            (
                _json(change.attributes),
                _json(change.fields),
                change.popup_title,
                change.search_attributes,
                change.time_attribute,
                change.feature_id_column,
                self.layer_id,
            ),
        )
        rebuild_id, rebuild = None, None
        if layer["mode"] == "published":
            rebuild_id, rebuild = record_rebuild(conn, layer, self.job_id)
        self._notify(conn, "layer", self.layer_id)
        # Last: from here on nobody else reads or writes the table until the commit.
        conn.execute(change.ddl)
        result = {
            "action": self.action,
            "name": self.name,
            **change.result,
            "build_job_id": rebuild_id,
        }
        self.job.complete(conn, result, self.layer_id)
        return result, rebuild

    def _locked_layer(self, conn: psycopg.Connection[Any]) -> dict[str, Any]:
        layer = conn.execute(
            "SELECT id, kind, source_type, source_schema, source_table, geometry_column, "
            "primary_key, attributes, fields, popup_title, search_attributes, time_attribute, "
            "feature_id_column, mode, current_build_id FROM karta.layers WHERE id = %s FOR UPDATE",
            (self.layer_id,),
        ).fetchone()
        if layer is None:
            raise FieldError("The layer no longer exists.")
        if (
            layer["kind"] != "vector"
            or layer["source_type"] != "upload"
            or layer["source_schema"] != self.schema
            or not layer["source_table"]
        ):
            raise FieldError("Only an uploaded vector layer can have its fields changed.")
        return layer

    def _columns(self, conn: psycopg.Connection[Any], table: sql.Identifier) -> set[str]:
        """Every column of the table, also those that are not fields (geometry, binary)."""
        rows = conn.execute(
            "SELECT a.attname FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid "
            "WHERE c.oid = to_regclass(%s) AND c.relkind = 'r' "
            "AND a.attnum > 0 AND NOT a.attisdropped",
            (table.as_string(conn),),
        ).fetchall()
        if not rows:
            raise FieldError("The layer's table was not found.")
        return {str(r["attname"]) for r in rows}

    def _check_open_jobs(self, conn: psycopg.Connection[Any], layer: Mapping[str, Any]) -> None:
        """What karta-app refused already, looked at again under the lock."""
        types = ["vector_ingest", "vector_tile_build"]
        if self.action != "add":
            types.append("export")  # it reads the fields by name when it runs
        if self.action == "rename" and layer["mode"] == "published":
            raise FieldError(
                "A published layer's field can't be renamed. Switch the layer to live or cached "
                "first."
            )
        row = conn.execute(
            "SELECT type FROM karta.jobs WHERE layer_id = %s AND status IN ('queued', 'running') "
            "AND type = ANY(%s) AND id <> %s ORDER BY type = 'vector_tile_build' LIMIT 1",
            (self.layer_id, types, self.job_id),
        ).fetchone()
        if row is not None and row["type"] == "vector_tile_build":
            raise _Building
        if row is not None:
            raise FieldError(_OPEN_JOBS[str(row["type"])])

    def _existing(self, layer: Mapping[str, Any], columns: set[str]) -> None:
        names = {str(a["name"]) for a in layer["attributes"] or []}
        if (
            self.name not in names
            or self.name not in columns
            or self.name in (layer["primary_key"], layer["geometry_column"])
        ):
            raise FieldError(f'The layer has no field "{self.name}".')

    def _check_free(
        self,
        conn: psycopg.Connection[Any],
        name: str,
        others: set[str],
        rules: list[dict[str, Any]],
    ) -> None:
        """A name another column has, or that a row rule could take for another column."""
        if name_taken(name, others):
            raise FieldError(f'The layer already has a field "{name}".')
        if any(name in rule_attributes(rule["row_filter"]) for rule in rules):
            raise FieldError(f'A row rule on this layer still uses "{name}". Choose another name.')
        # A rule in some replica's cache may still say the old name, also one that the
        # database no longer has. Were another column to take that name now, the rule
        # would test the wrong values.
        freed = conn.execute(
            """
            SELECT 1 FROM karta.jobs
            WHERE layer_id = %(layer)s AND type = 'layer_fields' AND status = 'succeeded'
              AND finished_at > now() - make_interval(secs => %(rest)s)
              AND payload->>'action' IN ('rename', 'remove') AND payload->>'name' = %(name)s
              AND NOT coalesce(payload->>'new_name' = %(same)s::text, false)
            LIMIT 1
            """,
            {
                "layer": self.layer_id,
                "rest": NAME_REST_SECONDS,
                "name": name,
                # Renamed back: it is the same column.
                "same": self.name if self.action == "rename" else None,
            },
        ).fetchone()
        if freed is not None:
            raise FieldError(
                f'"{name}" was another field\'s name until a moment ago. Try again in two minutes.'
            )

    def _add(
        self,
        conn: psycopg.Connection[Any],
        layer: Mapping[str, Any],
        table: sql.Identifier,
        columns: set[str],
        rules: list[dict[str, Any]],
    ) -> _Change:
        self._check_free(conn, self.name, columns, rules)
        attributes = list(layer["attributes"] or [])
        if sum(a["name"] != layer["primary_key"] for a in attributes) >= MAX_FIELDS:
            raise FieldError(f"A layer can have at most {MAX_FIELDS} fields.")
        self._forget(conn, self.name)
        attributes.append({"name": self.name, "type": COLUMN_TYPES[self.field_type][1]})
        return _Change(
            attributes=attributes,
            # A replace can drop a column and leave its settings; they are not the new field's.
            fields=[f for f in layer["fields"] or [] if f["name"] != self.name],
            popup_title=layer["popup_title"],
            search_attributes=list(layer["search_attributes"] or []),
            time_attribute=layer["time_attribute"],
            feature_id_column=layer["feature_id_column"],
            ddl=sql.SQL("ALTER TABLE {} ADD COLUMN {}").format(
                table, column_sql(self.name, self.field_type)
            ),
        )

    def _rename(
        self,
        conn: psycopg.Connection[Any],
        layer: Mapping[str, Any],
        table: sql.Identifier,
        columns: set[str],
        rules: list[dict[str, Any]],
    ) -> _Change:
        old, new = self.name, self.new_name
        self._existing(layer, columns)
        if new == old:
            raise FieldError("The field already has this name.")
        self._check_free(conn, new, columns - {old}, rules)
        self._forget(conn, new)

        def renamed(name: str | None) -> str | None:
            return new if name == old else name

        attributes = [{**a, "name": renamed(a["name"])} for a in layer["attributes"]]
        self._rename_in_rules(conn, rules, layer["attributes"], attributes)
        self._rename_in_styles(conn)
        self._rename_in_maps(conn)
        self._rename_in_exports(conn)
        self._rename_in_history(conn)
        self._move_attachments(conn, old, new)
        conn.execute(
            "UPDATE karta.attachment_imports SET field = %s WHERE layer_id = %s AND field = %s",
            (new, self.layer_id, old),
        )
        return _Change(
            attributes=attributes,
            # As in _add: what a dropped column left under the new name goes.
            fields=[
                {**f, "name": renamed(f["name"])} for f in layer["fields"] or [] if f["name"] != new
            ],
            popup_title=renamed(layer["popup_title"]),
            search_attributes=[str(renamed(n)) for n in layer["search_attributes"] or []],
            time_attribute=renamed(layer["time_attribute"]),
            feature_id_column=renamed(layer["feature_id_column"]),
            ddl=sql.SQL("ALTER TABLE {} RENAME COLUMN {} TO {}").format(
                table, sql.Identifier(old), sql.Identifier(new)
            ),
            result={"new_name": new},
        )

    def _remove(
        self,
        conn: psycopg.Connection[Any],
        layer: Mapping[str, Any],
        table: sql.Identifier,
        columns: set[str],
        rules: list[dict[str, Any]],
    ) -> _Change:
        name = self.name
        self._existing(layer, columns)
        self._expire_exports(conn, name)
        # No map or team is named here: whoever reads the job may not know of them.
        if layer["feature_id_column"] == name:
            raise FieldError(f"\"{name}\" is the layer's feature id, so it can't be removed.")
        if any(name in rule_attributes(rule["row_filter"]) for rule in rules):
            raise FieldError(f'A row rule uses "{name}", so it can\'t be removed.')
        filters = self._map_filters(conn)
        if any(name in rule_attributes(row["filter"]) for row in filters):
            raise FieldError(f"A map's filter uses \"{name}\", so it can't be removed.")
        styles = conn.execute(
            "SELECT id, name, spec FROM karta.styles WHERE layer_id = %s ORDER BY created_at, id",
            (self.layer_id,),
        ).fetchall()
        return _Change(
            attributes=[a for a in layer["attributes"] if a["name"] != name],
            fields=[f for f in layer["fields"] or [] if f["name"] != name],
            popup_title=None if layer["popup_title"] == name else layer["popup_title"],
            search_attributes=[n for n in layer["search_attributes"] or [] if n != name],
            time_attribute=None if layer["time_attribute"] == name else layer["time_attribute"],
            feature_id_column=layer["feature_id_column"],
            ddl=sql.SQL("ALTER TABLE {} DROP COLUMN {}").format(table, sql.Identifier(name)),
            # Styles are left as they are, as after a replace (D-117).
            result={
                "style_warnings": [
                    {"style_id": str(s["id"]), "style_name": str(s["name"]), "columns": [name]}
                    for s in styles
                    if name in style_columns(s["spec"])
                ]
            },
        )

    # --- A name that goes from one field to another ---

    def _expire_exports(self, conn: psycopg.Connection[Any], name: str) -> None:
        """End the layer's exports made under a row rule that names this field.

        A download compares that rule with the present one as text (D-113). When the
        name goes to another field, a rule on that one would read the same and open
        rows its owner may no longer see.
        """
        rows = conn.execute(
            "SELECT id, access_rule FROM karta.exports WHERE layer_id = %s "
            "AND access_rule IS NOT NULL AND expires_at > now() ORDER BY id",
            (self.layer_id,),
        ).fetchall()
        ended = [row["id"] for row in rows if name in rule_attributes(row["access_rule"])]
        if ended:
            conn.execute("UPDATE karta.exports SET expires_at = now() WHERE id = ANY(%s)", (ended,))

    def _forget(self, conn: psycopg.Connection[Any], name: str) -> None:
        """Clear what an earlier field of this name left behind, before another takes it."""
        self._expire_exports(conn, name)
        conn.execute(
            """
            UPDATE karta.feature_edits SET
              before = before #- ARRAY['properties', %(name)s::text],
              after = after #- ARRAY['properties', %(name)s::text]
            WHERE layer_id = %(layer)s
              AND (before->'properties' ? %(name)s OR after->'properties' ? %(name)s)
            """,
            {"name": name, "layer": self.layer_id},
        )
        # Deleted attachments may still name an earlier feature id column. None has the
        # name "", so they can't come back on features that a new column numbers.
        self._move_attachments(conn, name, "")

    # --- Renaming in the catalogue (field_names.FIELD_COLUMNS) ---

    def _rename_in_rules(
        self,
        conn: psycopg.Connection[Any],
        rules: list[dict[str, Any]],
        before: list[dict[str, Any]],
        after: list[dict[str, Any]],
    ) -> None:
        for rule in rules:
            renamed = rename_in_rule(rule["row_filter"], self.name, self.new_name)
            if renamed == rule["row_filter"]:
                continue
            # A rule that stops being valid would shut the team out; it can't happen by a rename.
            if rule_problems(renamed, after) and not rule_problems(rule["row_filter"], before):
                raise RuntimeError(f"row rule {rule['id']} does not survive the rename")
            conn.execute(
                "UPDATE karta.permissions SET row_filter = %s::jsonb WHERE id = %s",
                (_json(renamed), rule["id"]),
            )
            self._notify(conn, "permission", str(rule["id"]))

    def _rename_in_styles(self, conn: psycopg.Connection[Any]) -> None:
        styles = conn.execute(
            "SELECT id, spec FROM karta.styles WHERE layer_id = %s ORDER BY id FOR UPDATE",
            (self.layer_id,),
        ).fetchall()
        for style in styles:
            renamed = rename_in_style(style["spec"], self.name, self.new_name)
            if renamed != style["spec"]:
                conn.execute(
                    "UPDATE karta.styles SET spec = %s::jsonb, updated_at = now() WHERE id = %s",
                    (_json(renamed), style["id"]),
                )
                self._notify(conn, "style", str(style["id"]))

    def _map_filters(self, conn: psycopg.Connection[Any]) -> list[dict[str, Any]]:
        """The layer's filters on maps. Saving one takes a lock on the layer, so none is missed."""
        return conn.execute(
            "SELECT map_id, filter FROM karta.map_layers "
            "WHERE layer_id = %s AND filter IS NOT NULL ORDER BY map_id",
            (self.layer_id,),
        ).fetchall()

    def _rename_in_maps(self, conn: psycopg.Connection[Any]) -> None:
        # Saving a map takes a lock on the layer, so none is missed.
        rows = conn.execute(
            "SELECT ml.map_id, ml.filter, ml.interaction, ml.style, m.design "
            "FROM karta.map_layers ml JOIN karta.maps m ON m.id = ml.map_id "
            "WHERE ml.layer_id = %s "
            "AND coalesce(ml.filter, ml.interaction, ml.style, m.design) IS NOT NULL "
            "ORDER BY ml.map_id",
            (self.layer_id,),
        ).fetchall()
        for row in rows:
            renamed = rename_in_rule(row["filter"], self.name, self.new_name)
            texts = rename_in_interaction(row["interaction"], self.name, self.new_name)
            style = row["style"] and rename_in_style(row["style"], self.name, self.new_name)
            design = rename_in_design(row["design"], str(self.layer_id), self.name, self.new_name)
            if (renamed, texts, style, design) == (
                row["filter"],
                row["interaction"],
                row["style"],
                row["design"],
            ):
                continue
            # The map first, as saving a map does. Its new revision tells an open editor
            # that what it holds is no longer the map's.
            conn.execute(
                "UPDATE karta.maps SET revision = revision + 1, design = %s::jsonb WHERE id = %s",
                (None if design is None else _json(design), row["map_id"]),
            )
            conn.execute(
                "UPDATE karta.map_layers SET filter = %s::jsonb, interaction = %s::jsonb, "
                "style = %s::jsonb WHERE map_id = %s AND layer_id = %s",
                (
                    None if renamed is None else _json(renamed),
                    None if texts is None else _json(texts),
                    None if style is None else _json(style),
                    row["map_id"],
                    self.layer_id,
                ),
            )
            self._notify(conn, "map", str(row["map_id"]))

    def _rename_in_exports(self, conn: psycopg.Connection[Any]) -> None:
        """An export stays its owner's to download, and a failed one can be tried again."""
        rows = conn.execute(
            "SELECT id, access_rule, filters, attributes FROM karta.exports "
            "WHERE layer_id = %s ORDER BY id",
            (self.layer_id,),
        ).fetchall()
        for row in rows:
            old, new = self.name, self.new_name
            rule = rename_in_rule(row["access_rule"], old, new)
            filters = rename_in_rule(row["filters"], old, new)
            attributes = row["attributes"]
            if attributes is not None:
                attributes = [new if a == old else a for a in attributes]
            if (rule, filters, attributes) == (
                row["access_rule"],
                row["filters"],
                row["attributes"],
            ):
                continue
            conn.execute(
                "UPDATE karta.exports SET access_rule = %s::jsonb, filters = %s::jsonb, "
                "attributes = %s::text[] WHERE id = %s",
                (
                    None if rule is None else _json(rule),
                    None if filters is None else _json(filters),
                    attributes,
                    row["id"],
                ),
            )

    def _rename_in_history(self, conn: psycopg.Connection[Any]) -> None:
        """The features kept by the edit log (D-128): the values stay with the field."""
        conn.execute(
            """
            UPDATE karta.feature_edits SET
              before = CASE WHEN before->'properties' ? %(old)s THEN
                jsonb_set(before, '{properties}', (before->'properties') - %(old)s::text
                  || jsonb_build_object(%(new)s::text, before->'properties'->%(old)s))
                ELSE before END,
              after = CASE WHEN after->'properties' ? %(old)s THEN
                jsonb_set(after, '{properties}', (after->'properties') - %(old)s::text
                  || jsonb_build_object(%(new)s::text, after->'properties'->%(old)s))
                ELSE after END
            WHERE layer_id = %(layer)s
              AND (before->'properties' ? %(old)s OR after->'properties' ? %(old)s)
            """,
            {"old": self.name, "new": self.new_name, "layer": self.layer_id},
        )

    def _move_attachments(self, conn: psycopg.Connection[Any], old: str, new: str) -> None:
        """Attachments belong to a feature by the id column's name too (D-186)."""
        conn.execute(
            "UPDATE karta.attachments SET id_column = %s WHERE layer_id = %s AND id_column = %s",
            (new, self.layer_id, old),
        )
        # An import of photos goes on under the new name: the features are the same.
        conn.execute(
            "UPDATE karta.attachment_imports SET id_column = %s "
            "WHERE layer_id = %s AND id_column = %s",
            (new, self.layer_id, old),
        )

    def _notify(self, conn: psycopg.Connection[Any], entity: str, entity_id: str) -> None:
        conn.execute(
            "SELECT pg_notify('karta_catalog', %s)",
            (json.dumps({"entity": entity, "id": entity_id, "action": "update"}),),
        )


def run(
    payload: LayerFieldsJob,
    *,
    run_id: str | None = None,
    stop: Callable[[], bool] = lambda: False,
    deps: FieldsDeps | None = None,
) -> dict[str, Any]:
    """Change one field. Raises :class:`FieldError` after recording a failure."""
    return _LayerFields(payload, deps or FieldsDeps.from_env(), stop, run_id).run()


def register(hatchet: Hatchet) -> list[BaseWorkflow]:
    runner = hatchet_runner(hatchet)

    @hatchet.task(
        name=TASK_NAME,
        input_validator=LayerFieldsJob,
        execution_timeout=EXECUTION_TIMEOUT,
        schedule_timeout=WAIT_LIMIT,
        retries=0,  # a retry is a new run started from the API (contract)
    )
    def layer_fields(payload: LayerFieldsJob, ctx: Context) -> dict[str, Any]:
        deps = FieldsDeps.from_env(run_task=runner)
        return run(payload, run_id=ctx.workflow_run_id, stop=lambda: ctx.is_cancelled, deps=deps)

    return [layer_fields]
