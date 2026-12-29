"""recipe_run: make a layer from other layers, or make it again (D-253).

1. Read the layers of the recipe: their fields, their revisions, and whether one has a row
   rule. The revisions are read before the data, so that a change during the run counts as
   one the result doesn't have.
2. Check the recipe against them (:mod:`karta_worker.recipes`).
3. Run the steps, each into an unlogged table of its own in the data schema; the one
   before is dropped as soon as it was read. Each is made empty first and watched while it
   is filled, so that one that grows too large is stopped on the way (``_run``).
4. Write the result into a logged table, then its key, index and statistics.
5. One transaction (D-049): lock the sources ``FOR SHARE`` in the order of their ids; check
   again that each is there, has no row rule and is open to the recipe's owner; then lock
   the made layer and its recipe; register the new layer with its style, permissions,
   recipe and schedule, or swap the new data in (``TableRun.swap``); complete the job.

Whoever stores a row rule or deletes a layer must lock its row for that (``FOR UPDATE``):
then either this transaction sees the rule, or the rule's sees the made layer.

A failed or cancelled run drops its tables and changes nothing else, but for one thing: if
a source is gone, has a row rule or is closed to the owner, the recipe of a layer that
exists is ``stopped``.
Errors never name a source layer: whoever sees the made layer may not see that one.
"""

from __future__ import annotations

import json
import logging
import os
import threading
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import timedelta
from pathlib import Path
from typing import Any

import psycopg
from hatchet_sdk import Context, Hatchet
from hatchet_sdk.runnables.workflow import BaseWorkflow
from psycopg import errors, sql

from karta_job_types import RecipeRunJob
from karta_worker import grants, loads, messages, recipes, teams
from karta_worker.db import Database
from karta_worker.job_run import Stopped
from karta_worker.layer_data import (
    FAMILY_WORDS,
    RECIPE_GRACE_MINUTES,
    RETIRED_SQL,
    Misfit,
    NewData,
    TableRun,
    drop_retired,
)
from karta_worker.queue import JobQueue, RunTask, hatchet_runner
from karta_worker.recipes import Plan, Recipe, RecipeError, Source, Stage
from karta_worker.slots import MAX_REASSIGNMENTS, heavy_slot_cost
from karta_worker.storage import Storage
from karta_worker.styles import load_starting_styles
from karta_worker.tasks.vector_ingest import table_name
from karta_worker.waiting import LOAD_WAIT_LIMIT

log = logging.getLogger(__name__)

TASK_NAME = "recipe_run"
MAX_FEATURES_ENV = "KARTA_RECIPE_MAX_FEATURES"
TIMEOUT_ENV = "KARTA_RECIPE_TIMEOUT_SECONDS"
DEFAULT_MAX_FEATURES = 1_000_000
DEFAULT_TIMEOUT_SECONDS = 900
MAX_BYTES_ENV = "KARTA_RECIPE_MAX_BYTES"
DEFAULT_MAX_BYTES = 10 * 1024**3
MAX_CHAIN = 10
"""Layers made from made layers."""
TEAM_ACTIONS = ("read", "export", "manage")
"""Not ``write``: the next run would undo an edit."""
WATCH_SECONDS = 1.0

SOURCE_GONE = "The layer it uses was deleted. Choose another layer in the recipe."
ROW_RULE = (
    "The layer it uses has a row rule, which decides who sees which rows. No layer can be made "
    "from it, because the result would show every row to everyone who may open it."
)
NO_RECIPE = (
    "The layer no longer has a recipe, so its data was kept. It was changed while the job ran."
)
OWNER_GONE = "The person who asked for this layer no longer has an account here."
TOO_LARGE = (
    "The result is larger than the storage you have left. Make it smaller, for example with a "
    "filter, or delete something you no longer need."
)
TOO_MUCH = (
    "This would write more than one recipe may. Use fewer features, fields or steps, or "
    f"{messages.more_time(MAX_BYTES_ENV)}."
)
NO_ACCESS = (
    "The person whose rights this recipe uses can't use this layer any more. Someone who can "
    "has to run the recipe, or choose another layer."
)
TOO_COMPLEX = (
    "The shapes are too complex to {verb}: they cross one another too often for the database's "
    "memory. Use fewer or simpler ones, for example with a filter before this step."
)
CHANGED = "A layer that is read got new data during the run. Run the recipe again."
TOO_SLOW = (
    "Making the layer took too long and was stopped. Make the recipe smaller, for example with "
    f"a filter as its first step, or {messages.more_time(TIMEOUT_ENV)}."
)


def _whole_number(name: str, default: int, least: int, env: Mapping[str, str] | None) -> int:
    raw = (os.environ if env is None else env).get(name, "").strip()
    if not raw:
        return default
    # isascii: int() also reads digits of other scripts.
    if not (raw.isascii() and raw.isdigit()) or int(raw) < least:
        raise ValueError(f"{name} must be a whole number from {least}, got {raw!r}")
    return int(raw)


def max_features_from_env(env: Mapping[str, str] | None = None) -> int:
    """``KARTA_RECIPE_MAX_FEATURES``: the most features a step may have or read."""
    return _whole_number(MAX_FEATURES_ENV, DEFAULT_MAX_FEATURES, 1, env)


def max_bytes_from_env(env: Mapping[str, str] | None = None) -> int:
    """``KARTA_RECIPE_MAX_BYTES``: the most that one table of a run may hold."""
    return _whole_number(MAX_BYTES_ENV, DEFAULT_MAX_BYTES, 1, env)


def timeout_from_env(env: Mapping[str, str] | None = None) -> int:
    return _whole_number(TIMEOUT_ENV, DEFAULT_TIMEOUT_SECONDS, 60, env)


@dataclass(slots=True)
class RecipeDeps:
    db: Database
    storage: Storage
    styles: dict[str, dict[str, Any]]
    max_features: int = DEFAULT_MAX_FEATURES
    timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS
    max_bytes: int = DEFAULT_MAX_BYTES
    queue: JobQueue | None = None
    """Enqueues the rebuild of a published layer (D-118)."""

    @classmethod
    def from_env(cls, run_task: RunTask | None = None) -> RecipeDeps:
        db = Database.from_env()
        return cls(
            db=db,
            storage=Storage.from_env(),
            styles=load_starting_styles(),
            max_features=max_features_from_env(),
            timeout_seconds=timeout_from_env(),
            max_bytes=max_bytes_from_env(),
            queue=JobQueue(lambda: db.connect(), run_task),
        )


_SOURCES_SQL = """
SELECT l.id::text AS id, l.title, l.kind::text AS kind, l.source_type::text AS source_type,
  l.source_schema, l.source_table, l.geometry_column, l.geometry_type, l.srid, l.primary_key,
  l.attributes, l.revision,
  EXISTS (SELECT 1 FROM karta.permissions p
          WHERE p.layer_id = l.id AND p.row_filter IS NOT NULL) AS has_rule,
  karta.recipe_may_use(%s, l.id) AS allowed
FROM karta.layers l WHERE l.id = ANY(%s::uuid[])
"""
# How long the longest chain of made layers above these is, and whether one is this layer.
_CHAIN_SQL = """
WITH RECURSIVE up (id, depth) AS (
  SELECT unnest(%(sources)s::uuid[]), 1
  UNION
  SELECT s.source_layer_id, up.depth + 1 FROM up
  JOIN karta.recipe_sources s ON s.layer_id = up.id WHERE up.depth <= %(most)s
)
SELECT max(depth) AS depth, coalesce(bool_or(id = %(own)s::uuid), false) AS cycle FROM up
"""
# The columns of a source's table as they are now, and which have a type that somebody made
# (as NOT_PLAIN in plain_tables.py has it).
_COLUMNS_SQL = """
SELECT c.relkind::text AS relkind, a.attname::text AS name,
  format_type(a.atttypid, a.atttypmod) AS type,
  t.typnamespace <> 'pg_catalog'::regnamespace AND NOT EXISTS (
    SELECT FROM pg_depend e WHERE e.classid = 'pg_type'::regclass AND e.objid = t.oid
      AND e.deptype = 'e'
  ) AS as_text
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
JOIN pg_type t ON t.oid = a.atttypid
WHERE n.nspname = %s AND c.relname = %s
"""


class _RecipeRun(TableRun):
    name = TASK_NAME
    error = RecipeError
    fault = messages.internal_error("The layer could not be made.")
    too_slow = TOO_SLOW
    was_cancelled = "Making the layer was cancelled."
    not_plain = "The layer could not be made safely."

    def __init__(
        self,
        payload: RecipeRunJob,
        deps: RecipeDeps,
        stop: Callable[[], bool],
        run_id: str | None = None,
    ) -> None:
        super().__init__(
            payload.job_id,
            db=deps.db,
            storage=deps.storage,
            run_id=run_id,
            stop=stop,
            timeout=deps.timeout_seconds,
        )
        self.payload = payload
        self.deps = deps
        self.schema = deps.db.data_schema
        self.comment = f"kartaCMS: made from other layers by job {self.job_id}"
        self.created = []
        self.layer_id = str(payload.layer_id) if payload.layer_id is not None else None
        self.stopped: str | None = None
        """Why no later run can do better, for ``karta.recipes``."""

    def release(self, conn: psycopg.Connection, message: str) -> None:
        if self.layer_id is not None and self.stopped is not None:
            conn.execute(
                "UPDATE karta.recipes SET stopped = %s, updated_at = now() "
                "WHERE layer_id = %s AND stopped IS NULL",
                (self.stopped, self.layer_id),
            )

    def family_message(self, new_family: str, old_family: str) -> str:
        new, old = FAMILY_WORDS[new_family][1], FAMILY_WORDS[old_family][1]
        return (
            f"The recipe makes {new} now, and this layer draws {old}. Change the recipe back, or "
            "make a new layer with it."
        )

    def misfit_text(self, misfit: Misfit) -> str:
        listed = ", ".join(f'"{name}"' for name in misfit.missing)
        what = (
            f"no longer makes {listed}, which" if misfit.missing else "makes other fields now, and"
        )
        return (
            f"The recipe {what} this layer still uses in a row rule, as its feature id or for "
            "its times. Change that on the layer first, or keep the fields in the recipe."
        )

    # --- The run ---

    def work(self, tmp: Path) -> dict[str, Any]:
        try:
            return self._work()
        except RecipeError as e:
            self.stopped = e.stopped
            raise

    def _work(self) -> dict[str, Any]:
        recipe = recipes.read_recipe(self.payload.recipe)
        if self.layer_id is None and not self.payload.title:
            raise RecipeError("A new layer needs a title.")
        with self.db.connect() as conn:
            stored = self._stored_recipe(conn) if self.layer_id is not None else None
            rows = self._check_sources(conn, recipe)
            sources = {i: _source(conn, recipe, row) for i, row in rows.items()}
        plan = recipes.plan(recipe, sources)
        state = {layer_id: int(row["revision"]) for layer_id, row in rows.items()}
        self.drop_leftovers()
        self._drop_old_tables()
        self.check_stop()

        with self.db.connect(load=True) as conn:
            self._session(conn)
            table, counts, repaired = self._steps(conn, plan)
            result_table, size = self._result(conn, plan, table)
        self.check_stop()

        made = _Made(result_table, state, counts, size)
        facts = {"step_counts": counts, "repaired": repaired, "bytes": size}
        with (
            self.described("register_layer", "The layer could not be made."),
            self.db.transaction() as conn,
        ):
            self._share_sources(conn, recipe)
            titles = {i: str(r["title"]) for i, r in self._check_sources(conn, recipe).items()}
            layer = self._lock_made(conn)
            if layer is None:
                result = self._new_layer(conn, made, titles)
                rebuild = None
            else:
                result, rebuild = self._again(conn, layer, made, titles, stored)
            result.update(facts)
            layer_id = result["layer_ids"][0]
            self.job.complete(conn, result, layer_id)
        self.created.clear()  # it is the layer's now
        log.info("job %s: made layer %s (%s)", self.job_id, layer_id, result_table)
        if rebuild is not None:
            self._enqueue(rebuild, self.deps.queue)
        return result

    def _drop_old_tables(self) -> None:
        """What earlier runs of this recipe left behind: pressing Run often fills no disk."""
        if self.layer_id is None:
            return
        grace = RECIPE_GRACE_MINUTES * 60
        with self.db.connect() as conn:
            rows = conn.execute(
                RETIRED_SQL, {"schema": self.schema, "grace": grace, "layers": [self.layer_id]}
            ).fetchall()
        for row in rows:
            drop_retired(self.db, str(row["table_name"]))

    # --- The layers it reads ---

    def _check_sources(self, conn: psycopg.Connection, recipe: Recipe) -> dict[str, dict[str, Any]]:
        """The sources' rows by id. Asked twice: before the run, and under their locks."""
        wanted = recipe.layers()
        rows = {
            r["id"]: r
            for r in conn.execute(_SOURCES_SQL, (self.payload.owner_id, wanted)).fetchall()
        }
        for layer_id in wanted:
            row = rows.get(layer_id)
            if row is None:
                raise _of_layer(recipe, layer_id, SOURCE_GONE, stopped="source_gone")
            if row["has_rule"]:
                raise _of_layer(recipe, layer_id, ROW_RULE, stopped="row_rule")
            if not row["allowed"]:
                raise _of_layer(recipe, layer_id, NO_ACCESS, stopped="no_access")
            if (
                row["kind"] != "vector"
                or row["source_type"] not in ("upload", "postgis_table")
                or not (row["source_table"] and row["geometry_column"] and row["primary_key"])
            ):
                raise _of_layer(
                    recipe,
                    layer_id,
                    "Only a layer from a file or a database table can be used, not an image or a "
                    "layer from another server.",
                )
        chain = conn.execute(
            _CHAIN_SQL, {"sources": wanted, "own": self.layer_id, "most": MAX_CHAIN}
        ).fetchone()
        if chain["cycle"]:
            raise RecipeError("The recipe uses the layer that it makes, or one made from it.")
        if chain["depth"] > MAX_CHAIN:
            raise RecipeError(
                f"Too many layers are made from one another here: at most {MAX_CHAIN} in a row."
            )
        return rows

    def _share_sources(self, conn: psycopg.Connection, recipe: Recipe) -> None:
        """Before any lock on the made layer or its recipe. A row rule or a deletion holds the
        source's row, then takes the recipes made from it: the other way round, each would
        wait for the other."""
        for layer_id in sorted(recipe.layers()):
            conn.execute("SELECT 1 FROM karta.layers WHERE id = %s FOR SHARE", (layer_id,))

    def _lock_made(self, conn: psycopg.Connection) -> dict[str, Any] | None:
        if self.layer_id is None:
            return None
        own = self._read_layer(conn, self.layer_id, lock=True)
        if own is None:
            raise RecipeError("The layer no longer exists.")
        if own["source_type"] != "upload" or own["source_schema"] != self.schema:
            raise RecipeError(NO_RECIPE)
        return own

    def _stored_recipe(self, conn: psycopg.Connection, *, lock: bool = False) -> dict[str, Any]:
        query = "SELECT recipe FROM karta.recipes WHERE layer_id = %s"
        row = conn.execute(query + (" FOR UPDATE" if lock else ""), (self.layer_id,)).fetchone()
        if row is None:
            raise RecipeError(NO_RECIPE)
        return row["recipe"]

    # --- The steps ---

    def _session(self, conn: psycopg.Connection) -> None:
        # The run's own time limit counts, not the one for a statement; JIT costs more than
        # it saves where the time goes into PostGIS; and people need no notice per shape.
        left = max(1, int(self.remaining()))
        for name, value in (
            ("statement_timeout", f"{left}s"),
            ("jit", "off"),
            ("client_min_messages", "error"),
        ):
            conn.execute("SELECT set_config(%s, %s, false)", (name, value))
        try:
            # The statement of a worker that died stops too.
            conn.execute("SELECT set_config('client_connection_check_interval', '10s', false)")
        except psycopg.Error:  # pragma: no cover (not on every system)
            log.info("job %s: PostgreSQL can't watch this connection", self.job_id)

    def _run(
        self,
        conn: psycopg.Connection,
        statement: sql.Composable,
        *,
        fills: sql.Identifier | None = None,
        most: int = 0,
    ) -> int:
        """Run a long statement; a cancel or the end of the time stops it, and so does the
        table it ``fills`` when that holds more than ``most`` bytes. Its row count."""
        ended = threading.Event()
        why: list[str] = []

        def watch() -> None:
            looking: psycopg.Connection | None = None
            try:
                while not ended.wait(WATCH_SECONDS):
                    try:
                        if self.should_stop():
                            why.append("stop")
                        elif self.deadline_passed():
                            why.append("time")
                        elif fills is not None:
                            if looking is None:
                                looking = self.db.connect()
                            if _size(looking, fills) > most:
                                why.append("size")
                        if why:
                            conn.cancel_safe(timeout=10)
                            return
                    except Exception:
                        why.clear()
                        if looking is not None:
                            looking.close()
                            looking = None
                        log.exception("job %s: could not look after its statement", self.job_id)
            finally:
                if looking is not None:
                    looking.close()

        watcher = threading.Thread(target=watch, name=f"recipe-{self.job_id}", daemon=True)
        watcher.start()
        failure: errors.QueryCanceled | None = None
        rows = 0
        try:
            rows = conn.execute(statement).rowcount
        except errors.QueryCanceled as e:
            failure = e
        finally:
            ended.set()
            watcher.join()
        if why == ["stop"]:
            raise Stopped
        if why == ["size"]:
            raise RecipeError(self._too_large(most))
        if why or failure is not None:
            raise RecipeError(TOO_SLOW) from failure
        return rows

    def deadline_passed(self) -> bool:
        try:
            self.remaining()
        except RecipeError:
            return True
        return False

    def _most_bytes(self, *, own: bool) -> int:
        """What a table may hold. What is only read doesn't count against the person's
        storage: a filter or a merge may make a small layer from a large one."""
        limits = [self.deps.max_bytes]
        if own and self.payload.max_bytes is not None:
            limits.append(self.payload.max_bytes)
        return min(limits)

    def _too_large(self, most: int) -> str:
        return TOO_MUCH if most == self.deps.max_bytes else TOO_LARGE

    def _table(
        self,
        conn: psycopg.Connection,
        statement: sql.Composable,
        *,
        kept: bool = False,
        own: bool = False,
    ) -> _Table:
        """A new table from a query, with the job's comment, so that a later attempt finds it.

        It is made empty first, so that its size can be seen while it is filled. ``own``: it
        is a result, which counts against the person's storage."""
        base = self.payload.title if kept and self.payload.title else "made layer"
        index = len(self.created)
        for n in range(100):
            # An earlier attempt may still be writing to its own table (D-246).
            name = table_name(base, f"{self.job_id}#{self.job.attempt}", index, n)
            table = sql.Identifier(self.schema, name)
            taken = conn.execute(
                "SELECT to_regclass(%s) IS NOT NULL AS taken", (table.as_string(conn),)
            ).fetchone()["taken"]
            if not taken:
                break
        else:  # pragma: no cover (100 collisions)
            raise RecipeError("No free table name was found.")
        self.created.append(name)  # before the statement, so a failure drops it too
        with conn.transaction():
            conn.execute(
                sql.SQL("CREATE {}TABLE {} AS {} WITH NO DATA").format(
                    sql.SQL("" if kept else "UNLOGGED "), table, statement
                )
            )
            conn.execute(
                sql.SQL("COMMENT ON TABLE {} IS {}").format(table, sql.Literal(self.comment))
            )
        rows = self._run(
            conn,
            sql.SQL("INSERT INTO {} {}").format(table, statement),
            fills=table,
            most=self._most_bytes(own=own),
        )
        return _Table(name, table, rows)

    def _drop(self, table: _Table) -> None:
        self._drop_table(table.name)
        # `created` keeps the place: a table's number comes from it. Dropping twice is harmless.

    def _steps(self, conn: psycopg.Connection, plan: Plan) -> tuple[_Table, list[int], int]:
        """The table after the last step, the count after each, and how many were repaired."""
        most = self.deps.max_features
        total = len(plan.stages) + 1
        with _step(0, plan.stages[0]):
            table = self._table(conn, recipes.read_sql(plan.stages[0], most + 1))
            self._check_size(conn, table, own=len(plan.stages) == 1)
            repaired = self._repaired(conn, table)
        counts = [table.rows]
        self.job.progress(1 / total, force=True)
        for number, stage in enumerate(plan.stages[1:], 1):
            before = plan.stages[number - 1]
            with _step(number, stage):
                self.check_stop()
                other = parts = None
                if stage.source is not None:
                    other, parts, mended = self._other(conn, stage)
                    repaired += mended
                    self._run(conn, sql.SQL("ANALYZE {}").format(table.sql))
                statement = recipes.step_sql(
                    before,
                    stage,
                    table.sql,
                    None if other is None else other.sql,
                    None if parts is None else parts.sql,
                )
                # No step makes more features than it gets, but the limit is every step's.
                limited = sql.SQL("{} LIMIT {}").format(statement, sql.Literal(most + 1))
                after = self._table(conn, limited, own=True)
                for used in (table, other, parts):
                    if used is not None:
                        self._drop(used)
                table = after
                self._check_size(conn, table, own=True)
            counts.append(table.rows)
            self.job.progress((number + 1) / total, force=True)
        return table, counts, repaired

    def _other(self, conn: psycopg.Connection, stage: Stage) -> tuple[_Table, _Table | None, int]:
        """The other layer of a step, ready to be joined: repaired, indexed, analysed. With
        its shapes in parts, for near with a large one, and how many were repaired."""
        other = self._table(conn, recipes.read_sql(stage, self.deps.max_features + 1))
        if other.rows > self.deps.max_features:
            raise RecipeError(
                f"The layer it uses has more than {self.deps.max_features:,} features. Use fewer "
                "of them with a condition."
            )
        repaired = self._repaired(conn, other)
        if stage.tool in ("clip", "erase"):
            pieces = self._table(conn, recipes.mask_sql(other.sql))
            self._drop(other)
            other = pieces
        near, parts = recipes.is_near(stage), None
        if near and conn.execute(recipes.large_sql(other.sql)).fetchone()["large"]:
            parts = self._table(conn, recipes.near_sql(other.sql, stage.step.distance))
            indexes = [
                (parts, "gist ((geom::geography)) WHERE NOT inside"),
                (parts, "gist (geom) WHERE inside"),
                (other, "btree (fid)"),
            ]
        else:
            indexes = [(other, "gist ((geom::geography))" if near else "gist (geom)")]
        for table, index in indexes:
            self._run(
                conn,
                sql.SQL("CREATE INDEX ON {} USING {}").format(
                    table.sql,
                    sql.SQL(index),  # type: ignore[arg-type]
                ),
            )
        for used in (other, parts):
            if used is not None:
                self._run(conn, sql.SQL("ANALYZE {}").format(used.sql))
        return other, parts, repaired

    def _repaired(self, conn: psycopg.Connection, table: _Table) -> int:
        row = conn.execute(
            sql.SQL("SELECT count(*) AS n FROM {} WHERE repaired").format(table.sql)
        ).fetchone()
        return int(row["n"])

    def _check_size(self, conn: psycopg.Connection, table: _Table, *, own: bool) -> int:
        """The limits, after a step."""
        if table.rows > self.deps.max_features:
            raise RecipeError(
                f"There are more than {self.deps.max_features:,} features here. Use a smaller "
                f"layer, or {messages.more_time(MAX_FEATURES_ENV)}."
            )
        size, most = _size(conn, table.sql), self._most_bytes(own=own)
        if size > most:
            raise RecipeError(self._too_large(most))
        return size

    def _result(self, conn: psycopg.Connection, plan: Plan, last: _Table) -> tuple[str, int]:
        """The layer's own table: logged, its key and index made after the rows."""
        with _step(len(plan.stages) - 1, plan.stages[-1]):
            self.check_stop()
            geometry_type = {"line": "MultiLineString", "polygon": "MultiPolygon"}.get(
                plan.family, "Geometry"
            )
            if plan.family == "point":
                row = conn.execute(
                    sql.SQL(
                        "SELECT EXISTS (SELECT 1 FROM {} WHERE GeometryType(geom) <> 'POINT') AS m"
                    ).format(last.sql)
                ).fetchone()
                geometry_type = "MultiPoint" if row["m"] else "Point"
            table = self._table(
                conn,
                recipes.result_sql(plan.stages[-1], last.sql, geometry_type),
                kept=True,
                own=True,
            )
            self._drop(last)
            key = sql.Identifier(grants.FID_COLUMN)
            sequence = sql.Identifier(self.schema, f"made_layer_fid_{table.name[-12:]}_seq")
            for statement in (
                sql.SQL("ALTER TABLE {} ADD PRIMARY KEY ({})").format(table.sql, key),
                # As the bigserial of a loaded table: a kept layer can get new features.
                sql.SQL("CREATE SEQUENCE {} OWNED BY {}").format(
                    sequence, sql.Identifier(self.schema, table.name, grants.FID_COLUMN)
                ),
                sql.SQL("ALTER TABLE {} ALTER COLUMN {} SET DEFAULT nextval({}::regclass)").format(
                    table.sql, key, sql.Literal(sequence.as_string(conn))
                ),
                sql.SQL(
                    "SELECT setval({}::regclass, greatest(1, max({})), max({}) > 0) FROM {} "
                    "HAVING max({}) > 0"
                ).format(sql.Literal(sequence.as_string(conn)), key, key, table.sql, key),
                sql.SQL("CREATE INDEX ON {} USING gist ({})").format(
                    table.sql, sql.Identifier(recipes.GEOMETRY_COLUMN)
                ),
                sql.SQL("ANALYZE {}").format(table.sql),
            ):
                self._run(conn, statement)
            size = self._check_size(conn, table, own=True)
        return table.name, size

    # --- The catalogue ---

    def _new_layer(
        self, conn: psycopg.Connection, made: _Made, titles: Mapping[str, str]
    ) -> dict[str, Any]:
        self._hold_table(conn, made.table)
        self._require_plain(conn, made.table)
        if grants.app_role_exists(conn):  # D-050, D-127
            grants.grant_table_for_editing(conn, self.schema, made.table)
        row = conn.execute(
            "SELECT karta.register_layer('upload', %s, %s, %s, NULL, %s, %s::jsonb, NULL) AS id",
            (
                self.schema,
                made.table,
                recipes.GEOMETRY_COLUMN,
                self.payload.title,
                json.dumps(self.deps.styles),
            ),
        ).fetchone()
        layer_id = str(row["id"])
        result: dict[str, Any] = {
            "layer_ids": [layer_id],
            "tables": [made.table],
            "style_warnings": [],
            "rebuild_job_id": None,
        }
        team_id = self.payload.team_id
        if team_id is not None and not teams.give_new_layers(
            conn, team_id, [layer_id], TEAM_ACTIONS
        ):
            result["team_gone"] = True
        try:
            conn.execute(
                "INSERT INTO karta.recipes (layer_id, recipe, follow, owner_id, source_state, "
                "step_counts, bytes, made_at) "
                "VALUES (%s, %s::jsonb, %s, %s, %s::jsonb, %s::jsonb, %s, now())",
                (
                    layer_id,
                    json.dumps(self.payload.recipe),
                    self.payload.follow is not False,
                    str(self.payload.owner_id),
                    json.dumps(made.source_state),
                    json.dumps(made.counts),
                    made.bytes,
                ),
            )
        except errors.ForeignKeyViolation as e:
            raise RecipeError(OWNER_GONE) from e
        self._store_sources(conn, layer_id, titles)
        # Without an address: runs by hand and by follow go through it, and a person can give
        # it times (D-176).
        conn.execute(
            "INSERT INTO karta.layer_schedules (layer_id, set_by) VALUES (%s, %s)",
            (layer_id, str(self.payload.owner_id)),
        )
        return result

    def _again(
        self,
        conn: psycopg.Connection,
        layer: Mapping[str, Any],
        made: _Made,
        titles: Mapping[str, str],
        stored: Any,
    ) -> tuple[dict[str, Any], dict[str, Any] | None]:
        layer_id = str(layer["id"])
        # Somebody who saved another recipe meanwhile has a run of their own coming.
        unchanged = self._stored_recipe(conn, lock=True) == stored
        changes, rebuild = self.swap(conn, layer, NewData(made.table))
        conn.execute(
            "UPDATE karta.recipes SET source_state = %s::jsonb, step_counts = %s::jsonb, "
            "bytes = %s, made_at = now(), updated_at = now() WHERE layer_id = %s",
            (json.dumps(made.source_state), json.dumps(made.counts), made.bytes, layer_id),
        )
        if unchanged:
            if stored != self.payload.recipe:
                conn.execute(
                    "UPDATE karta.recipes SET recipe = %s::jsonb WHERE layer_id = %s",
                    (json.dumps(self.payload.recipe), layer_id),
                )
            conn.execute("DELETE FROM karta.recipe_sources WHERE layer_id = %s", (layer_id,))
            self._store_sources(conn, layer_id, titles)
        return changes, rebuild

    def _store_sources(
        self, conn: psycopg.Connection, layer_id: str, titles: Mapping[str, str]
    ) -> None:
        conn.execute(
            "INSERT INTO karta.recipe_sources (layer_id, source_layer_id, title) "
            "SELECT %s, s.id, s.title FROM unnest(%s::uuid[], %s::text[]) AS s(id, title)",
            (layer_id, list(titles), list(titles.values())),
        )


@dataclass(frozen=True, slots=True)
class _Table:
    name: str
    sql: sql.Identifier
    rows: int


@dataclass(frozen=True, slots=True)
class _Made:
    table: str
    source_state: dict[str, int]
    counts: list[int]
    bytes: int


def _size(conn: psycopg.Connection, table: sql.Identifier) -> int:
    query = "SELECT pg_total_relation_size(%s::regclass) AS n"
    return int(conn.execute(query, (table.as_string(conn),)).fetchone()["n"])


def _of_layer(
    recipe: Recipe, layer_id: str, message: str, *, stopped: str | None = None
) -> RecipeError:
    """An error about a layer the recipe reads, by the step that reads it first."""
    if str(recipe.source) == layer_id:
        return RecipeError(f"The source layer: {message}", stopped=stopped)
    for number, step in enumerate(recipe.steps, 1):
        if str(getattr(step, "layer", None)) == layer_id:
            return RecipeError(message, step=number, tool=step.tool, stopped=stopped)
    raise AssertionError(layer_id)  # pragma: no cover


def _source(conn: psycopg.Connection, recipe: Recipe, row: Mapping[str, Any]) -> Source:
    """The layer with its columns as the table has them now."""
    found = conn.execute(_COLUMNS_SQL, (row["source_schema"], row["source_table"])).fetchall()
    if not found:
        raise _of_layer(recipe, row["id"], messages.TABLE_GONE)
    columns = {str(c["name"]): c for c in found}
    names = [str(a["name"]) for a in row["attributes"] or []]
    if any(n not in columns for n in (*names, row["geometry_column"], row["primary_key"])):
        raise _of_layer(recipe, row["id"], messages.COLUMN_GONE)
    key = columns[row["primary_key"]]
    return Source(
        id=str(row["id"]),
        schema=str(row["source_schema"]),
        table=str(row["source_table"]),
        geometry_column=str(row["geometry_column"]),
        geometry_type=str(row["geometry_type"]),
        srid=int(row["srid"]),
        key=str(row["primary_key"]),
        attributes=[{"name": n, "type": str(columns[n]["type"])} for n in names],
        # A view's key is only what an admin said it is.
        numbered=key["relkind"] in ("r", "p") and key["type"] in ("smallint", "integer", "bigint"),
        as_text=frozenset(n for n in names if columns[n]["as_text"]),
    )


# What PostgreSQL says about the data or the server, in words for people.
_REASONS: tuple[tuple[type[psycopg.Error], str], ...] = (
    (
        errors.InsufficientPrivilege,
        "Karta may no longer read the layer's table. Ask whoever runs the database to allow it "
        "again.",
    ),
    # It was there when the run began.
    (errors.UndefinedTable, CHANGED),
    (errors.UndefinedColumn, messages.COLUMN_GONE),
    (errors.NumericValueOutOfRange, "A number is too large to be added up."),
    (
        errors.DiskFull,
        "The database's disk is full. Ask whoever runs this server to make room.",
    ),
    # PostGIS and its libraries raise these for a shape they can't work with.
    (
        errors.InternalError_,
        "A shape could not be worked with. It may lie outside its coordinate system, or be "
        "damaged. Check the layer's shapes.",
    ),
)


@contextmanager
def _step(number: int, stage: Stage) -> Iterator[None]:
    """Names the step in whatever goes wrong in it."""

    def named(message: str) -> RecipeError:
        if number == 0:
            return RecipeError(f"The source layer: {message}")
        return RecipeError(message, step=number, tool=stage.tool)

    try:
        yield
    except RecipeError as e:
        raise named(str(e)) from e
    except psycopg.Error as e:
        if isinstance(e, errors.OutOfMemory) or "bad_alloc" in str(e):
            # GEOS computes in memory of its own; the bundled PostgreSQL limits it.
            log.warning("recipe step %d (%s): %s", number, stage.tool, e)
            verb = {"dissolve": "merge", "clip": "cut", "erase": "cut", "buffer": "surround"}
            raise named(TOO_COMPLEX.format(verb=verb.get(stage.tool, "work with"))) from e
        for kind, message in _REASONS:
            if isinstance(e, kind):
                log.warning("recipe step %d (%s): %s", number, stage.tool, e)
                raise named(message) from e
        raise


def run(
    payload: RecipeRunJob,
    *,
    run_id: str | None = None,
    stop: Callable[[], bool] = lambda: False,
    deps: RecipeDeps | None = None,
) -> dict[str, Any]:
    """Run one recipe. Raises :class:`RecipeError` after recording a failure."""
    return _RecipeRun(payload, deps or RecipeDeps.from_env(), stop, run_id).run()


def register(hatchet: Hatchet) -> list[BaseWorkflow]:
    runner = hatchet_runner(hatchet)

    @hatchet.task(
        name=TASK_NAME,
        input_validator=RecipeRunJob,
        execution_timeout=timedelta(seconds=timeout_from_env()),
        schedule_timeout=LOAD_WAIT_LIMIT,
        retries=0,  # a retry is a new run started from the API (contract)
        slot_cost=heavy_slot_cost(),
        max_reassignments_allowed=MAX_REASSIGNMENTS,
        concurrency=loads.per_person(),
    )
    def recipe_run(payload: RecipeRunJob, ctx: Context) -> dict[str, Any]:
        deps = RecipeDeps.from_env(run_task=runner)
        return run(payload, run_id=ctx.workflow_run_id, stop=lambda: ctx.is_cancelled, deps=deps)

    return [recipe_run]
