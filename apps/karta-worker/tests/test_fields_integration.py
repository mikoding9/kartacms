"""layer_fields and layer_create against PostgreSQL (D-178, D-179).

Needs KARTA_TEST_INGEST=true, KARTA_TEST_ADMIN_DATABASE_URL (a superuser) and the
worker's own KARTA_WORKER_DATABASE_URL, as the other database tests of the worker,
and a database with every migration applied. No GDAL and no storage.

The tasks run directly, without Hatchet. Whatever a test makes is removed.
"""

from __future__ import annotations

import json
import os
import random
import threading
import time
import uuid
from collections.abc import Callable, Iterator
from typing import Any

import psycopg
import pytest
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.rows import dict_row

from karta_job_types import LayerCreateJob, LayerFieldsJob
from karta_worker.db import Database
from karta_worker.field_names import FIELD_COLUMNS, OTHER_COLUMNS
from karta_worker.fields import MAX_FIELDS, FieldError
from karta_worker.jobs import JobRecord
from karta_worker.queue import JobQueue
from karta_worker.tasks import layer_create, layer_fields
from karta_worker.tasks.layer_fields import FieldsDeps

pytestmark = pytest.mark.skipif(
    os.environ.get("KARTA_TEST_INGEST", "").lower() != "true",
    reason="set KARTA_TEST_INGEST=true to run the worker's database tests",
)

# Names people do type, and names that would break an unquoted statement.
ODD = "Größe (m²); \"drop\" table 'x' %s"
COLUMN_TYPES = {
    "text": "text",
    "integer": "bigint",
    "decimal": "double precision",
    "boolean": "boolean",
    "date": "date",
    "datetime": "timestamp with time zone",
}


class Env:
    def __init__(self) -> None:
        self.db = Database.from_env()
        self.schema = self.db.data_schema
        params = conninfo_to_dict(os.environ["KARTA_TEST_ADMIN_DATABASE_URL"])
        params["dbname"] = conninfo_to_dict(self.db.settings.url).get("dbname", "karta")
        self.dsn = make_conninfo(**params)
        self.admin = self.connect()
        self.jobs: list[str] = []
        self.layers: list[str] = []
        self.tables: set[str] = set()
        self.teams: list[str] = []
        self.maps: list[str] = []
        self.enqueued: list[tuple[str, dict[str, Any]]] = []

    def connect(self, autocommit: bool = True) -> psycopg.Connection:
        return psycopg.connect(self.dsn, autocommit=autocommit, row_factory=dict_row)

    def q(self, query: Any, *params: Any) -> list[dict[str, Any]]:
        cur = self.admin.execute(query, params or None)
        return cur.fetchall() if cur.description else []

    def one(self, query: Any, *params: Any) -> dict[str, Any]:
        rows = self.q(query, *params)
        assert len(rows) == 1
        return rows[0]

    def deps(self, **kw: Any) -> FieldsDeps:
        def run_task(task: str, payload: Any) -> str:
            self.enqueued.append((task, dict(payload)))
            return "run-1"

        kw.setdefault("sleep", lambda _: None)
        return FieldsDeps(db=self.db, queue=JobQueue(lambda: self.db.connect(), run_task), **kw)

    def job(self, job_type: str, payload: dict[str, Any], status: str = "queued") -> str:
        job_id = str(uuid.uuid4())
        self.q(
            "INSERT INTO karta.jobs (id, type, status, payload, layer_id) "
            "VALUES (%s, %s, %s::karta.job_status, %s::jsonb, %s)",
            job_id,
            job_type,
            status,
            json.dumps({"job_id": job_id, **payload}),
            payload.get("layer_id"),
        )
        self.jobs.append(job_id)
        return job_id

    def row(self, job_id: str) -> dict[str, Any]:
        return self.one("SELECT * FROM karta.jobs WHERE id = %s", job_id)

    def create(
        self,
        fields: dict[str, str] | list[tuple[str, str]],
        geometry_type: str = "polygon",
        title: str = "Trees",
        team_id: str | None = None,
    ) -> dict[str, Any]:
        items = list(fields.items()) if isinstance(fields, dict) else fields
        payload: dict[str, Any] = {
            "title": title,
            "geometry_type": geometry_type,
            "fields": [{"name": n, "type": t} for n, t in items],
        }
        if team_id:
            payload["team_id"] = team_id
        job_id = self.job("layer_create", payload)
        result = layer_create.run(
            LayerCreateJob.model_validate({"job_id": job_id, **payload}), db=self.db
        )
        self.layers += result.get("layer_ids", [])
        self.tables |= set(result.get("tables", []))
        return result

    def layer(self, layer_id: str) -> dict[str, Any]:
        return self.one("SELECT * FROM karta.layers WHERE id = %s", layer_id)

    def change(
        self, layer_id: str, action: str, name: str, *, deps: FieldsDeps | None = None, **more: Any
    ) -> dict[str, Any]:
        payload = {"layer_id": layer_id, "action": action, "name": name, **more}
        return self.start(self.job("layer_fields", payload), deps)

    def start(self, job_id: str, deps: FieldsDeps | None = None) -> dict[str, Any]:
        payload = LayerFieldsJob.model_validate(self.row(job_id)["payload"])
        return layer_fields.run(payload, deps=deps or self.deps())

    def refused(self, layer_id: str, action: str, name: str, **more: Any) -> str:
        """The error of a change that is refused, having changed nothing."""
        before = self.catalogue(layer_id), self.columns(layer_id), self.layer(layer_id)["revision"]
        with pytest.raises(FieldError):
            self.change(layer_id, action, name, **more)
        after = self.catalogue(layer_id), self.columns(layer_id), self.layer(layer_id)["revision"]
        assert after == before
        job = self.row(self.jobs[-1])
        assert job["status"] == "failed"
        return str(job["error"])

    def table(self, layer_id: str) -> sql.Identifier:
        return sql.Identifier(self.schema, self.layer(layer_id)["source_table"])

    def columns(self, layer_id: str) -> list[tuple[str, str]]:
        rows = self.q(
            "SELECT attname, format_type(atttypid, atttypmod) AS type FROM pg_attribute "
            "WHERE attrelid = to_regclass(%s) AND attnum > 0 AND NOT attisdropped ORDER BY attnum",
            self.table(layer_id).as_string(self.admin),
        )
        return [(r["attname"], r["type"]) for r in rows]

    def described(self, layer_id: str) -> list[dict[str, Any]]:
        """The fields as a fresh look at the table finds them."""
        return self.one(
            "SELECT attributes FROM karta.describe_source(%s, %s, 'geom')",
            self.schema,
            self.layer(layer_id)["source_table"],
        )["attributes"]

    def catalogue(self, layer_id: str) -> dict[str, Any]:
        """What every column of FIELD_COLUMNS holds for the layer."""
        out: dict[str, Any] = {}
        for table in sorted({t for t, _ in FIELD_COLUMNS}):
            names = sorted(c for t, c in FIELD_COLUMNS if t == table)
            where = sql.SQL("{} = %s").format(
                sql.Identifier("id" if table == "layers" else "layer_id")
            )
            if table == "maps":
                where = sql.SQL("id IN (SELECT map_id FROM karta.map_layers WHERE layer_id = %s)")
            out[table] = self.q(
                sql.SQL("SELECT {} FROM karta.{} WHERE {} ORDER BY {}").format(
                    sql.SQL(", ").join(sql.Identifier(n) for n in names),
                    sql.Identifier(table),
                    where,
                    sql.Identifier("map_id" if table == "map_layers" else "id"),
                ),
                layer_id,
            )
        return out

    def team(self) -> str:
        team_id = str(uuid.uuid4())
        self.q("INSERT INTO karta.teams (id, name) VALUES (%s, %s)", team_id, f"t-{team_id[:8]}")
        self.teams.append(team_id)
        return team_id

    def rule(self, layer_id: str, rule: Any) -> str:
        row = self.one(
            "INSERT INTO karta.permissions (team_id, layer_id, action, row_filter) "
            "VALUES (%s, %s, 'read', %s::jsonb) RETURNING id",
            self.team(),
            layer_id,
            json.dumps(rule),
        )
        return str(row["id"])

    def map(self, layer_id: str, filter_: Any = None) -> str:
        map_id = str(uuid.uuid4())
        self.q(
            "INSERT INTO karta.maps (id, slug, title) VALUES (%s, %s, 'M')", map_id, f"m-{map_id}"
        )
        self.maps.append(map_id)
        self.q(
            "INSERT INTO karta.map_layers (map_id, layer_id, position, filter) "
            "VALUES (%s, %s, 0, %s::jsonb)",
            map_id,
            layer_id,
            None if filter_ is None else json.dumps(filter_),
        )
        return map_id

    def style(self, layer_id: str, spec: Any, name: str = "Second") -> None:
        self.q(
            "INSERT INTO karta.styles (layer_id, name, spec) VALUES (%s, %s, %s::jsonb)",
            layer_id,
            name,
            json.dumps(spec),
        )

    def export(
        self, layer_id: str, rule: Any, filters: Any = None, attributes: list[str] | None = None
    ) -> str:
        export_id = str(uuid.uuid4())
        self.q(
            "INSERT INTO karta.exports (id, layer_id, format, crs, filters, access_rule, "
            "attributes, layer_revision, storage_key, filename, expires_at) VALUES (%s, %s, "
            "(enum_range(NULL::karta.export_format))[1], 'EPSG:4326', %s::jsonb, %s::jsonb, "
            "%s, 1, %s, 'x', now() + interval '1 day')",
            export_id,
            layer_id,
            None if filters is None else json.dumps(filters),
            None if rule is None else json.dumps(rule),
            attributes,
            f"exports/{export_id}/x",
        )
        return export_id

    def rested(self, layer_id: str) -> None:
        """The layer's field changes, as two minutes later: the freed names can be taken."""
        self.q(
            "UPDATE karta.jobs SET finished_at = finished_at - interval '2 minutes' "
            "WHERE layer_id = %s",
            layer_id,
        )

    def edit(self, layer_id: str, before: Any, after: Any) -> None:
        self.q(
            "INSERT INTO karta.feature_edits (layer_id, feature_id, action, before, after) "
            "VALUES (%s, '1', 'update', %s::jsonb, %s::jsonb)",
            layer_id,
            None if before is None else json.dumps(feature(before)),
            None if after is None else json.dumps(feature(after)),
        )

    def attach(self, layer_id: str, id_column: str, **columns: Any) -> str:
        """An attachment on the layer's feature 1."""
        values = {
            "id": str(uuid.uuid4()),
            "layer_id": layer_id,
            "source_table": self.layer(layer_id)["source_table"],
            "id_column": id_column,
            "feature_id": "1",
            "filename": "a.pdf",
            "content_type": "application/pdf",
            "position": 0,
            "original_key": f"attachments/{layer_id}/{uuid.uuid4()}/original",
            "size": 1,
            **columns,
        }
        self.q(
            sql.SQL("INSERT INTO karta.attachments ({}) VALUES ({})").format(
                sql.SQL(", ").join(sql.Identifier(n) for n in values),
                sql.SQL(", ").join(sql.Placeholder() * len(values)),
            ),
            *values.values(),
        )
        return str(values["id"])

    def photo_import(self, layer_id: str, id_column: str, field: str | None) -> None:
        """A finished import of photos."""
        self.q(
            "INSERT INTO karta.attachment_imports (layer_id, source_table, id_column, field, "
            "filename, status) VALUES (%s, %s, %s, %s, 'photos.zip', 'done')",
            layer_id,
            self.layer(layer_id)["source_table"],
            id_column,
            field,
        )

    def id_columns(self, layer_id: str) -> dict[str, str]:
        rows = self.q("SELECT id, id_column FROM karta.attachments WHERE layer_id = %s", layer_id)
        return {str(r["id"]): r["id_column"] for r in rows}

    def publish(self, layer_id: str) -> None:
        build_id = str(uuid.uuid4())
        self.q(
            "INSERT INTO karta.builds (id, layer_id, storage_key, size, format, min_zoom, "
            "max_zoom) VALUES (%s, %s, %s, 1, 'pmtiles', 0, 9)",
            build_id,
            layer_id,
            f"builds/{build_id}",
        )
        self.q(
            "UPDATE karta.layers SET mode = 'published', current_build_id = %s WHERE id = %s",
            build_id,
            layer_id,
        )

    def cleanup(self) -> None:
        self.q("DELETE FROM karta.maps WHERE id = ANY(%s::uuid[])", self.maps)
        self.q(
            "UPDATE karta.layers SET mode = 'live', current_build_id = NULL "
            "WHERE id = ANY(%s::uuid[])",
            self.layers,
        )
        for table in ("exports", "builds", "jobs", "attachments"):
            self.q(
                sql.SQL("DELETE FROM karta.{} WHERE layer_id = ANY(%s::uuid[])").format(
                    sql.Identifier(table)
                ),
                self.layers,
            )
        self.q("DELETE FROM karta.layers WHERE id = ANY(%s::uuid[])", self.layers)
        self.q("DELETE FROM karta.jobs WHERE id = ANY(%s::uuid[])", self.jobs)
        self.q("DELETE FROM karta.teams WHERE id = ANY(%s::uuid[])", self.teams)
        for name in self.tables:
            self.q(sql.SQL("DROP TABLE IF EXISTS {}").format(sql.Identifier(self.schema, name)))
        self.admin.close()


@pytest.fixture(scope="module")
def env() -> Iterator[Env]:
    e = Env()
    try:
        yield e
    finally:
        e.cleanup()


def new_layer(env: Env, fields: dict[str, str] | None = None, **kw: Any) -> str:
    return str(env.create(fields or {"kind": "text", "size": "decimal"}, **kw)["layer_ids"][0])


def feature(properties: dict[str, Any]) -> dict[str, Any]:
    return {"type": "Feature", "id": 1, "properties": properties, "geometry": None}


# --- The list of places ----------------------------------------------------------------------


def test_every_column_that_could_name_a_field_is_listed(env: Env) -> None:
    """A new json, array or text column goes into one of the two lists of field_names.py."""
    rows = env.q(
        """
        SELECT c.table_name AS t, c.column_name AS c FROM information_schema.columns c
        JOIN information_schema.tables t USING (table_schema, table_name)
        WHERE c.table_schema = 'karta' AND t.table_type = 'BASE TABLE' AND (
          c.data_type IN ('json', 'jsonb', 'ARRAY')
          OR (c.data_type IN ('text', 'character varying') AND (
            c.table_name = 'layers' OR EXISTS (
              SELECT 1 FROM information_schema.columns l WHERE l.table_schema = 'karta'
                AND l.table_name = c.table_name AND l.column_name = 'layer_id'))))
        """
    )
    found = {(r["t"], r["c"]) for r in rows}
    listed = FIELD_COLUMNS.keys() | OTHER_COLUMNS.keys()
    assert found - listed == set(), "say in karta_worker/field_names.py whether these name a field"
    assert listed - found == set(), "these are gone"


# --- Empty layers ------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("kind", "column"),
    [("point", "MultiPoint"), ("line", "MultiLineString"), ("polygon", "MultiPolygon")],
)
def test_create(env: Env, kind: str, column: str) -> None:
    team = env.team()
    fields = {**{f"f_{t}": t for t in COLUMN_TYPES}, ODD: "text"}
    result = env.create(fields, kind, title="Bäume & Co", team_id=team)
    (layer_id,) = result["layer_ids"]
    layer = env.layer(layer_id)
    assert result == {"layer_ids": [layer_id], "tables": [layer["source_table"]]}
    assert layer["source_table"].startswith("baume_co_")
    assert (layer["title"], layer["source_type"], layer["source_schema"]) == (
        "Bäume & Co",
        "upload",
        env.schema,
    )
    assert (layer["mode"], layer["visibility"]) == ("live", "private")
    assert (layer["geometry_type"], layer["srid"], layer["primary_key"]) == (
        column,
        4326,
        "karta_fid",
    )
    assert layer["upload_id"] is None
    assert layer["extent"] is None
    assert layer["attributes"] == [
        {"name": "karta_fid", "type": "bigint"},
        *({"name": f"f_{t}", "type": pg} for t, pg in COLUMN_TYPES.items()),
        {"name": ODD, "type": "text"},
    ]
    assert env.columns(layer_id)[1] == ("geom", f"geometry({column},4326)")
    style = env.one("SELECT spec FROM karta.styles WHERE id = %s", layer["default_style_id"])
    assert style["spec"]["layers"]
    permissions = env.q(
        "SELECT action::text AS a, row_filter FROM karta.permissions "
        "WHERE layer_id = %s AND team_id = %s",
        layer_id,
        team,
    )
    assert {p["a"] for p in permissions} == {"read", "export", "write", "manage"}
    assert {p["row_filter"] for p in permissions} == {None}
    job = env.row(env.jobs[-1])
    assert (job["status"], str(job["layer_id"]), job["result"]) == ("succeeded", layer_id, result)
    gist = env.one(
        "SELECT count(*) AS n FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid "
        "JOIN pg_am am ON am.oid = c.relam "
        "WHERE i.indrelid = to_regclass(%s) AND am.amname = 'gist'",
        env.table(layer_id).as_string(env.admin),
    )
    assert gist["n"] == 1
    # The app may draw features in it.
    if env.q("SELECT 1 FROM pg_roles WHERE rolname = 'karta_app'"):
        with env.connect(autocommit=False) as conn:
            conn.execute("SET ROLE karta_app")
            row = conn.execute(
                sql.SQL("INSERT INTO {} ({}) VALUES ('x') RETURNING karta_fid").format(
                    env.table(layer_id), sql.Identifier(ODD)
                )
            ).fetchone()
            assert row == {"karta_fid": 1}


def test_create_without_fields_and_team(env: Env) -> None:
    layer_id = new_layer(env, title="???")  # a title no table name can be made from
    assert env.layer(layer_id)["title"] == "???"
    assert env.q("SELECT 1 FROM karta.permissions WHERE layer_id = %s", layer_id) == []
    assert env.create([], "point")["layer_ids"]


def test_create_for_a_team_that_is_gone(env: Env) -> None:
    result = env.create({}, team_id=str(uuid.uuid4()))
    assert result["team_gone"] is True


@pytest.mark.parametrize(
    ("fields", "says"),
    [
        ([("a", "text"), ("A", "date")], "both be named"),
        ([("GEOM", "text")], "both be named"),
        ([("Karta_FID", "text")], "both be named"),
        ([("ctid", "text")], "reserved"),
        ([("é" * 32, "text")], "at most 63 bytes"),
        ([("a{b}", "text")], "character"),
        ([("a\nb", "text")], "character"),
        ([("  ", "text")], "needs a name"),
    ],
)
def test_create_refuses_names(env: Env, fields: list[tuple[str, str]], says: str) -> None:
    before = env.one("SELECT count(*) AS n FROM karta.layers")
    with pytest.raises(FieldError):
        env.create(fields)
    job = env.row(env.jobs[-1])
    assert job["status"] == "failed"
    assert says in job["error"]
    assert env.one("SELECT count(*) AS n FROM karta.layers") == before


def test_create_cancelled_makes_nothing(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    make = layer_create._create
    made: list[str] = []

    def create_then_cancel(conn: Any, schema: str, payload: Any) -> str:
        made.append(make(conn, schema, payload))
        env.q("UPDATE karta.jobs SET status = 'cancelled' WHERE id = %s", payload.job_id)
        return made[-1]

    monkeypatch.setattr(layer_create, "_create", create_then_cancel)
    assert env.create({"a": "text"}) == {"status": "cancelled"}
    assert env.q("SELECT 1 FROM karta.layers WHERE source_table = %s", made[0]) == []
    gone = env.one(
        "SELECT to_regclass(%s) IS NULL AS gone",
        sql.Identifier(env.schema, made[0]).as_string(env.admin),
    )
    assert gone["gone"]


# --- Adding ------------------------------------------------------------------------------------


def test_add_each_type(env: Env) -> None:
    layer_id = new_layer(env)
    revision = env.layer(layer_id)["revision"]
    for i, field_type in enumerate(COLUMN_TYPES):
        result = env.change(layer_id, "add", f"New {field_type}", type=field_type)
        assert result == {"action": "add", "name": f"New {field_type}", "build_job_id": None}
        assert env.layer(layer_id)["revision"] == revision + i + 1
    env.change(layer_id, "add", ODD, type="text")
    attributes = env.layer(layer_id)["attributes"]
    assert attributes == env.described(layer_id)
    assert [a["type"] for a in attributes][3:9] == list(COLUMN_TYPES.values())


def test_a_million_rows_are_not_rewritten(env: Env) -> None:
    layer_id = new_layer(env)
    table = env.table(layer_id)
    env.q(
        sql.SQL("INSERT INTO {} (kind) SELECT 'k' || g FROM generate_series(1, 1000000) g").format(
            table
        )
    )

    def files() -> dict[str, Any]:
        name = table.as_string(env.admin)
        return env.one(
            "SELECT pg_relation_filenode(to_regclass(%s)) AS node, "
            "pg_relation_size(to_regclass(%s)) AS size",
            name,
            name,
        )

    before = files()
    started = time.monotonic()
    env.change(layer_id, "add", "note", type="text")
    env.change(layer_id, "rename", "note", new_name="remark")
    env.change(layer_id, "remove", "remark")
    assert files() == before
    assert time.monotonic() - started < 5


@pytest.mark.parametrize("name", ["KIND", "kind", "geom", "Karta_fid"])
def test_add_refuses_a_name_that_is_taken(env: Env, name: str) -> None:
    assert "already has a field" in env.refused(new_layer(env), "add", name, type="text")


def test_a_column_that_is_not_a_field_takes_its_name_too(env: Env) -> None:
    layer_id = new_layer(env)
    env.q(sql.SQL("ALTER TABLE {} ADD COLUMN blob bytea").format(env.table(layer_id)))
    assert "already has a field" in env.refused(layer_id, "add", "BLOB", type="text")
    assert "already has a field" in env.refused(layer_id, "rename", "kind", new_name="blob")
    assert "no field" in env.refused(layer_id, "remove", "blob")


def test_at_most_200_fields(env: Env) -> None:
    layer_id = new_layer(env, {f"f{i}": "boolean" for i in range(MAX_FIELDS - 1)})
    env.change(layer_id, "add", "last", type="text")
    assert "at most 200 fields" in env.refused(layer_id, "add", "one more", type="text")


# --- Renaming ----------------------------------------------------------------------------------


def named(name: str) -> dict[str, Any]:
    """Everything a layer's catalogue can say about a field."""
    return {
        "rule": {
            "all": [
                {"attr": name, "op": "in", "values": ["kind", "b"]},
                {"any": [{"not": {"attr": "size", "op": "gt", "value": 3}}]},
            ]
        },
        "filter": {"any": [{"attr": name, "op": "contains", "value": "kind"}]},
        "style": {
            "layers": [
                {
                    "id": "kind",
                    "type": "symbol",
                    "filter": ["all", ["==", name, "kind"], ["!has", "size"]],
                    "layout": {"text-field": "{size} {" + name + "}"},
                    "paint": {"text-color": ["match", ["get", name], "kind", "#111", "#222"]},
                }
            ],
            "metadata": {"karta:editor": {"categorized": {"attribute": name}, "scale": 1.0}},
        },
        "interaction": {
            "click": "side",
            "text": "kind: **{" + name + "}**, {size}",
            "hover": "label",
            "label": "{" + name + "}",
        },
        "fields": [
            {
                "name": name,
                "label": "kind",
                "rules": {"choices": [{"value": "kind", "label": "kind"}], "default": "kind"},
            },
            {"name": "size", "popup": False},
        ],
        "history": {name: "kind", "size": 2.5, "gone": None},
    }


def design(name: str, layer_id: str) -> dict[str, Any]:
    """A map's page that names a layer's field wherever it can, and another layer's as well."""
    other = "00000000-0000-4000-8000-000000000000"
    blocks: list[dict[str, Any]] = [
        {"id": "a", "type": "title", "text": "kind"},
        {
            "id": "b",
            "type": "chart",
            "form": "bars",
            "layer": layer_id,
            "field": name,
            # A value that reads like the field's name stays (D-233).
            "color": "#112233",
            "colors": [{"value": "kind", "color": "#445566"}, {"value": None, "color": "#778899"}],
        },
        {
            "id": "c",
            "type": "chart",
            "form": "line",
            "layer": layer_id,
            "field": "size",
            "by": name,
            "measure": {"of": "max", "field": name},
        },
        {"id": "d", "type": "number", "layer": layer_id, "measure": {"of": "sum", "field": name}},
        {"id": "e", "type": "chart", "form": "bars", "layer": other, "field": "kind"},
        {
            "id": "f",
            "type": "filter",
            "form": "values",
            "layer": other,
            "field": "kind",
            "also": [{"layer": layer_id, "field": name}, {"layer": other, "field": "kind"}],
        },
    ]
    return {"version": 1, "panels": [{"id": "p", "place": "left", "blocks": blocks}]}


def full_layer(env: Env, name: str = "kind") -> tuple[str, str]:
    """A layer whose every setting names its field. Returns (layer, map)."""
    layer_id = new_layer(env, {name: "text", "size": "decimal"})
    says = named(name)
    env.q(
        "UPDATE karta.layers SET fields = %s::jsonb, popup_title = %s, search_attributes = %s, "
        "time_attribute = %s, feature_id_column = %s WHERE id = %s",
        json.dumps(says["fields"]),
        name,
        ["size", name],
        name,
        name,
        layer_id,
    )
    env.rule(layer_id, says["rule"])
    env.rule(layer_id, {"attr": "size", "op": "not_null"})
    env.style(layer_id, says["style"])
    env.style(layer_id, {"layers": []}, "Third")
    map_id = env.map(layer_id, says["filter"])
    env.q(
        "UPDATE karta.map_layers SET interaction = %s::jsonb, style = %s::jsonb WHERE map_id = %s",
        json.dumps(says["interaction"]),
        json.dumps(says["style"]),
        map_id,
    )
    env.q(
        "UPDATE karta.maps SET design = %s::jsonb WHERE id = %s",
        json.dumps(design(name, layer_id)),
        map_id,
    )
    env.map(layer_id)
    env.edit(layer_id, says["history"], {**says["history"], "size": 3})
    env.edit(layer_id, None, {"size": 1})
    env.export(layer_id, says["rule"], says["filter"], ["size", name])
    env.export(layer_id, None, None, None)
    env.attach(layer_id, name)
    env.attach(layer_id, "karta_fid")
    env.photo_import(layer_id, name, "size")
    env.photo_import(layer_id, "karta_fid", name)
    return layer_id, map_id


def test_rename_reaches_every_place(env: Env) -> None:
    layer_id, map_id = full_layer(env)
    other_id, _ = full_layer(env)  # the same names on another layer
    other = env.catalogue(other_id)
    env.q(sql.SQL("INSERT INTO {} (kind, size) VALUES ('oak', 2)").format(env.table(layer_id)))
    before = env.catalogue(layer_id)
    revision = env.layer(layer_id)["revision"]
    saved = env.one(
        "SELECT updated_at FROM karta.styles WHERE layer_id = %s AND name = 'Second'", layer_id
    )
    maps = {r["id"]: r["revision"] for r in env.q("SELECT id, revision FROM karta.maps")}
    with env.connect() as listener:
        listener.execute("LISTEN karta_catalog")
        result = env.change(layer_id, "rename", "kind", new_name=ODD)
        told = [json.loads(n.payload) for n in listener.notifies(timeout=1.0)]
    assert result == {"action": "rename", "name": "kind", "new_name": ODD, "build_job_id": None}

    says = named(ODD)
    layer = env.layer(layer_id)
    assert layer["attributes"] == env.described(layer_id)
    assert layer["fields"] == says["fields"]
    assert {layer["popup_title"], layer["time_attribute"], layer["feature_id_column"]} == {ODD}
    assert layer["search_attributes"] == ["size", ODD]
    assert layer["revision"] == revision + 1
    after = env.catalogue(layer_id)
    assert says["rule"] in [p["row_filter"] for p in after["permissions"]]
    assert {"attr": "size", "op": "not_null"} in [p["row_filter"] for p in after["permissions"]]
    assert says["style"] in [s["spec"] for s in after["styles"]]
    assert says["filter"] in [m["filter"] for m in after["map_layers"]]
    assert says["interaction"] in [m["interaction"] for m in after["map_layers"]]
    assert says["style"] in [m["style"] for m in after["map_layers"]]
    page = env.one("SELECT design FROM karta.maps WHERE id = %s", map_id)["design"]
    assert page == design(ODD, layer_id)
    assert {
        "before": feature(says["history"]),
        "after": feature({**says["history"], "size": 3}),
    } in after["feature_edits"]
    assert {
        "access_rule": says["rule"],
        "attributes": ["size", ODD],
        "filters": says["filter"],
    } in after["exports"]
    assert {a["id_column"] for a in after["attachments"]} == {ODD, "karta_fid"}
    imports = {(i["id_column"], i["field"]) for i in after["attachment_imports"]}
    assert imports == {(ODD, "size"), ("karta_fid", ODD)}
    assert {t: len(rows) for t, rows in after.items()} == {t: len(r) for t, r in before.items()}
    # An editor that holds the style or the map from before is told by these.
    now = {r["id"]: r["revision"] for r in env.q("SELECT id, revision FROM karta.maps")}
    assert {str(i) for i in now if now[i] != maps[i]} == {map_id}
    style = env.one(
        "SELECT updated_at FROM karta.styles WHERE layer_id = %s AND name = 'Second'", layer_id
    )
    assert style["updated_at"] > saved["updated_at"]
    assert {t["entity"] for t in told} == {"layer", "permission", "style", "map"}
    assert [t for t in told if t["entity"] == "map"] == [
        {"entity": "map", "id": map_id, "action": "update"}
    ]
    # The values stayed, and the other layer.
    row = env.one(sql.SQL("SELECT * FROM {}").format(env.table(layer_id)))
    assert (row[ODD], row["size"]) == ("oak", 2)
    assert env.catalogue(other_id) == other


def test_rename_there_and_back_is_the_same_catalogue(env: Env) -> None:
    rnd = random.Random(178)  # noqa: S311
    letters = "aAzß é漢'\"\\;%$-_.,()[]:/?&<>1🌳"

    def name() -> str:
        while True:
            text = "".join(rnd.choice(letters) for _ in range(rnd.randint(1, 15))).strip()
            if text and len(text.encode()) <= 63:
                return text

    for _ in range(25):
        first, second = name(), name()
        if first == second:
            continue
        layer_id, _ = full_layer(env, first)
        before = env.catalogue(layer_id), env.columns(layer_id)
        env.change(layer_id, "rename", first, new_name=second)
        assert env.catalogue(layer_id) != before[0]
        assert env.layer(layer_id)["attributes"] == env.described(layer_id)
        env.change(layer_id, "rename", second, new_name=first)
        assert (env.catalogue(layer_id), env.columns(layer_id)) == before


def test_rename_only_the_case(env: Env) -> None:
    layer_id = new_layer(env)
    env.change(layer_id, "rename", "kind", new_name="Kind")
    assert [c for c, _ in env.columns(layer_id)] == ["karta_fid", "geom", "Kind", "size"]


@pytest.mark.parametrize("take", ["add", "rename"])
def test_a_removed_fields_values_never_become_anothers(env: Env, take: str) -> None:
    layer_id = new_layer(env, {"kind": "text", "old": "text", "size": "decimal"})
    env.edit(layer_id, {"size": 1, "old": "b"}, {"kind": "c", "old": "d"})
    env.edit(layer_id, None, {"old": "e", "size": 2})
    env.change(layer_id, "remove", "old")
    # Until then they stay with the edits, as values of a field that has gone (D-181).
    edits = env.catalogue(layer_id)["feature_edits"]
    assert sorted(e["after"]["properties"]["old"] for e in edits) == ["d", "e"]
    env.rested(layer_id)
    if take == "add":
        env.change(layer_id, "add", "old", type="integer")
        name = "kind"
    else:
        env.change(layer_id, "rename", "kind", new_name="old")
        name = "old"
    edits = env.catalogue(layer_id)["feature_edits"]
    got = [(e["before"], e["after"]) for e in edits]
    assert len(got) == 2
    assert (feature({"size": 1}), feature({name: "c"})) in got
    assert (None, feature({"size": 2})) in got


@pytest.mark.parametrize("take", ["add", "rename"])
def test_attachments_never_come_back_on_another_column(env: Env, take: str) -> None:
    """Deleted ones, from when "kind" was the feature id: it is another column now (D-186)."""
    layer_id = new_layer(env)
    old = env.attach(layer_id, "kind", deleted_at="2026-01-01T00:00:00Z")
    env.change(layer_id, "remove", "kind")
    env.rested(layer_id)
    if take == "add":
        env.change(layer_id, "add", "kind", type="text")
    else:
        env.change(layer_id, "rename", "size", new_name="kind")
    assert env.id_columns(layer_id) == {old: ""}
    # Nor when that one gets a new name.
    env.rested(layer_id)
    env.change(layer_id, "rename", "kind", new_name="sort")
    assert env.id_columns(layer_id) == {old: ""}


@pytest.mark.parametrize("take", ["add", "rename"])
def test_a_dropped_columns_settings_never_become_anothers(env: Env, take: str) -> None:
    layer_id = new_layer(env)
    kind = {"name": "kind", "label": "Kind", "rules": {"required": True}}
    # As a replace leaves it: the column has gone, its settings have not.
    left = {"name": "gone", "label": "Old", "rules": {"maxLength": 3}}
    env.q(
        "UPDATE karta.layers SET fields = %s::jsonb WHERE id = %s",
        json.dumps([left, kind]),
        layer_id,
    )
    if take == "add":
        env.change(layer_id, "add", "gone", type="text")
        assert env.layer(layer_id)["fields"] == [kind]
    else:
        env.change(layer_id, "rename", "kind", new_name="gone")
        assert env.layer(layer_id)["fields"] == [{**kind, "name": "gone"}]


@pytest.mark.parametrize(
    ("name", "new_name", "says"),
    [
        ("kind", "SIZE", "already has a field"),
        ("kind", "geom", "already has a field"),
        ("kind", "karta_FID", "already has a field"),
        ("kind", "kind", "already has this name"),
        ("kind", "xmin", "reserved"),
        ("kind", "__karta_fid", "reserved"),
        ("Kind", "other", "no field"),
        ("karta_fid", "other", "no field"),
        ("geom", "other", "no field"),
        ("nothing", "other", "no field"),
    ],
)
def test_rename_refused(env: Env, name: str, new_name: str, says: str) -> None:
    assert says in env.refused(new_layer(env), "rename", name, new_name=new_name)


# --- Row rules --------------------------------------------------------------------------------


def test_a_new_name_never_fits_an_old_rule(env: Env) -> None:
    layer_id = new_layer(env)
    env.rule(layer_id, {"attr": "region", "op": "eq", "value": "west"})  # names no field
    assert "row rule" in env.refused(layer_id, "add", "region", type="text")
    assert "row rule" in env.refused(layer_id, "rename", "kind", new_name="region")


@pytest.mark.parametrize("take", ["add", "rename"])
def test_an_old_export_never_fits_a_rule_on_another_field(env: Env, take: str) -> None:
    """A download compares the export's rule with today's as text (D-113)."""
    layer_id = new_layer(env, {"region": "text", "zone": "text"})
    west = {"attr": "region", "op": "eq", "value": "West"}
    zone = {**west, "attr": "zone"}

    def open_exports() -> set[str]:
        rows = env.q(
            "SELECT id FROM karta.exports WHERE layer_id = %s AND expires_at > now()", layer_id
        )
        return {str(r["id"]) for r in rows}

    old = env.export(layer_id, {"any": [zone, {"not": west}]})
    kept = {env.export(layer_id, zone), env.export(layer_id, None, west)}
    assert open_exports() == kept | {old}
    env.change(layer_id, "remove", "region")
    assert open_exports() == kept

    # One that outlived its field in another way, such as a replace.
    env.export(layer_id, west)
    env.rested(layer_id)
    if take == "add":
        env.change(layer_id, "add", "region", type="text")
    else:
        env.change(layer_id, "rename", "zone", new_name="region")
    assert open_exports() == kept


def test_a_name_rests_after_a_rename_when_the_layer_has_rules(env: Env) -> None:
    """A cached rule that still says "kind" must not find another column of that name."""
    layer_id = new_layer(env, {"kind": "text", "other": "text"})
    env.rule(layer_id, {"attr": "kind", "op": "eq", "value": "a"})
    env.change(layer_id, "rename", "kind", new_name="sort")
    assert "until a moment ago" in env.refused(layer_id, "add", "kind", type="text")
    assert "until a moment ago" in env.refused(layer_id, "rename", "other", new_name="kind")
    env.change(layer_id, "rename", "sort", new_name="kind")  # the same column again
    env.change(layer_id, "rename", "kind", new_name="sort")
    env.rested(layer_id)
    env.change(layer_id, "add", "kind", type="text")
    (rule,) = env.catalogue(layer_id)["permissions"]
    assert rule["row_filter"]["attr"] == "sort"


def test_a_name_rests_without_rules_too(env: Env) -> None:
    """The rule may have gone moments ago, and still be in some replica's cache."""
    layer_id = new_layer(env)
    env.change(layer_id, "remove", "kind")
    assert "until a moment ago" in env.refused(layer_id, "add", "kind", type="integer")
    env.rested(layer_id)
    env.change(layer_id, "add", "kind", type="integer")
    assert env.layer(layer_id)["attributes"][-1] == {"name": "kind", "type": "bigint"}


def test_the_rest_counts_from_the_end_of_the_change(
    env: Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A long history makes a long transaction, whose now() is its start."""
    layer_id = new_layer(env)
    history = layer_fields._LayerFields._rename_in_history

    def slow(self: Any, conn: psycopg.Connection) -> None:
        history(self, conn)
        conn.execute("SELECT pg_sleep(1.5)")

    monkeypatch.setattr(layer_fields._LayerFields, "_rename_in_history", slow)
    env.change(layer_id, "rename", "kind", new_name="sort")
    ago = env.one(
        "SELECT extract(epoch FROM clock_timestamp() - finished_at)::float8 AS s "
        "FROM karta.jobs WHERE id = %s",
        env.jobs[-1],
    )["s"]
    assert ago < 1


# --- Removing ----------------------------------------------------------------------------------


def test_remove(env: Env) -> None:
    layer_id, _ = full_layer(env)
    env.q("DELETE FROM karta.permissions WHERE layer_id = %s", layer_id)
    env.q("UPDATE karta.map_layers SET filter = NULL WHERE layer_id = %s", layer_id)
    env.q("UPDATE karta.layers SET feature_id_column = NULL WHERE id = %s", layer_id)
    before = env.catalogue(layer_id)
    result = env.change(layer_id, "remove", "kind")
    style = env.one("SELECT id FROM karta.styles WHERE layer_id = %s AND name = 'Second'", layer_id)
    assert result == {
        "action": "remove",
        "name": "kind",
        "style_warnings": [
            {"style_id": str(style["id"]), "style_name": "Second", "columns": ["kind"]}
        ],
        "build_job_id": None,
    }
    layer = env.layer(layer_id)
    assert layer["attributes"] == env.described(layer_id)
    assert [a["name"] for a in layer["attributes"]] == ["karta_fid", "size"]
    assert layer["fields"] == [{"name": "size", "popup": False}]
    assert (layer["popup_title"], layer["time_attribute"]) == (None, None)
    assert layer["search_attributes"] == ["size"]
    after = env.catalogue(layer_id)
    # Styles fall back when they're drawn; removed values stay in the history.
    for table in ("styles", "feature_edits", "exports"):
        assert after[table] == before[table]


def test_remove_refused_while_in_use(env: Env) -> None:
    layer_id = new_layer(env)
    permission = env.rule(layer_id, {"not": {"attr": "kind", "op": "eq", "value": "a"}})
    assert "row rule" in env.refused(layer_id, "remove", "kind")
    env.q("DELETE FROM karta.permissions WHERE id = %s", permission)
    map_id = env.map(layer_id, {"attr": "kind", "op": "eq", "value": "a"})
    message = env.refused(layer_id, "remove", "kind")
    assert "map" in message
    assert map_id not in message
    env.q("UPDATE karta.map_layers SET filter = NULL WHERE map_id = %s", map_id)
    env.q("UPDATE karta.layers SET feature_id_column = 'kind' WHERE id = %s", layer_id)
    assert "feature id" in env.refused(layer_id, "remove", "kind")
    env.q("UPDATE karta.layers SET feature_id_column = NULL WHERE id = %s", layer_id)
    env.change(layer_id, "remove", "kind")


@pytest.mark.parametrize("name", ["karta_fid", "geom", "KIND", "nothing"])
def test_remove_what_is_not_a_field(env: Env, name: str) -> None:
    assert "no field" in env.refused(new_layer(env), "remove", name)


def test_remove_with_a_view_on_the_column(env: Env) -> None:
    layer_id = new_layer(env)
    view = sql.Identifier(env.schema, f"v_{uuid.uuid4().hex[:8]}")
    env.q(sql.SQL("CREATE VIEW {} AS SELECT kind FROM {}").format(view, env.table(layer_id)))
    try:
        assert "depends on this field" in env.refused(layer_id, "remove", "kind")
    finally:
        env.q(sql.SQL("DROP VIEW {}").format(view))


# --- Published layers and other jobs ---------------------------------------------------------


def test_a_published_layer_is_built_again(env: Env) -> None:
    layer_id = new_layer(env)
    env.publish(layer_id)
    env.enqueued.clear()
    result = env.change(layer_id, "add", "note", type="text")
    build = env.row(result["build_job_id"])
    assert (build["type"], build["status"]) == ("vector_tile_build", "queued")
    assert build["payload"]["max_zoom"] == 9
    assert env.enqueued == [("vector_tile_build", build["payload"])]
    # The build is open now; it reads the fields when it runs. A change waits for it.
    message = env.refused(layer_id, "remove", "note", deps=env.deps(give_up_after=0.5))
    assert "being built" in message
    env.q("UPDATE karta.jobs SET status = 'succeeded' WHERE id = %s", build["id"])
    assert "published" in env.refused(layer_id, "rename", "note", new_name="remark")
    assert env.change(layer_id, "remove", "note")["build_job_id"]


def test_waits_for_a_build(env: Env) -> None:
    """Saving a feature of a published layer starts one, also after the job was recorded."""
    layer_id = new_layer(env)
    env.publish(layer_id)
    build = env.job("vector_tile_build", {"layer_id": layer_id}, "running")
    pauses: list[float] = []

    def sleep(seconds: float) -> None:
        pauses.append(seconds)
        assert env.row(env.jobs[-1])["status"] == "running"
        if len(pauses) == 3:
            env.q("UPDATE karta.jobs SET status = 'succeeded' WHERE id = %s", build)

    env.change(layer_id, "add", "note", type="text", deps=env.deps(sleep=sleep))
    assert len(pauses) == 3
    assert ("note", "text") in env.columns(layer_id)


@pytest.mark.parametrize(("job_type", "add"), [("vector_ingest", False), ("export", True)])
@pytest.mark.parametrize("status", ["queued", "running"])
def test_other_jobs_first(env: Env, job_type: str, add: bool, status: str) -> None:
    layer_id = new_layer(env)
    env.job(job_type, {"layer_id": layer_id}, status)
    assert "Try again" in env.refused(layer_id, "rename", "kind", new_name="sort")
    assert "Try again" in env.refused(layer_id, "remove", "kind")
    if add:
        env.change(layer_id, "add", "note", type="text")
    else:
        assert "Try again" in env.refused(layer_id, "add", "note", type="text")


@pytest.mark.parametrize(
    "change",
    [
        "source_type = 'postgis_table'",
        "source_schema = 'public'",
        "kind = 'raster'",
        "source_table = 'not_there'",
    ],
)
def test_only_the_table_of_an_uploaded_layer(env: Env, change: str) -> None:
    layer_id = new_layer(env)
    table = env.layer(layer_id)["source_table"]
    env.q(sql.SQL("UPDATE karta.layers SET {} WHERE id = %s").format(sql.SQL(change)), layer_id)
    with pytest.raises(FieldError):
        env.change(layer_id, "add", "note", type="text")
    with pytest.raises(FieldError):
        env.change(layer_id, "rename", "kind", new_name="sort")
    with pytest.raises(FieldError):
        env.change(layer_id, "remove", "kind")
    columns = env.q(
        "SELECT attname FROM pg_attribute WHERE attrelid = to_regclass(%s) AND attnum > 0 "
        "ORDER BY attnum",
        sql.Identifier(env.schema, table).as_string(env.admin),
    )
    assert [c["attname"] for c in columns] == ["karta_fid", "geom", "kind", "size"]


def test_a_layer_that_is_gone(env: Env) -> None:
    job_id = env.job("layer_fields", {"action": "remove", "name": "kind"})
    payload = LayerFieldsJob.model_validate(
        {"job_id": job_id, "layer_id": str(uuid.uuid4()), "action": "remove", "name": "kind"}
    )
    with pytest.raises(FieldError):
        layer_fields.run(payload, deps=env.deps())
    assert "no longer exists" in env.row(job_id)["error"]


# --- Locks, cancelling, dying ------------------------------------------------------------------


def reading(env: Env, layer_id: str) -> psycopg.Connection:
    """A long read of the layer's table, as a build or an export does one."""
    conn = env.connect(autocommit=False)
    conn.execute(sql.SQL("SELECT count(*) FROM {}").format(env.table(layer_id)))
    return conn


def test_waits_for_a_long_read_without_holding_up_the_others(env: Env) -> None:
    layer_id = new_layer(env)
    reader = reading(env, layer_id)
    tile = sql.SQL("SELECT count(kind) FROM {}").format(env.table(layer_id))
    tries: list[float] = []

    def sleep(seconds: float) -> None:
        # Between two tries nothing waits, and the layer can be edited.
        with env.connect() as other:
            other.execute("SET lock_timeout = '100ms'")
            other.execute(tile)
            other.execute("SELECT 1 FROM karta.layers WHERE id = %s FOR UPDATE", (layer_id,))
        tries.append(seconds)
        if len(tries) == 3:
            reader.rollback()

    waits: list[float] = []
    done = threading.Event()

    def tiles() -> None:
        with env.connect() as other:
            while not done.is_set():
                started = time.monotonic()
                try:
                    other.execute(tile)
                except psycopg.errors.UndefinedColumn:
                    return  # renamed
                waits.append(time.monotonic() - started)
                time.sleep(0.02)

    thread = threading.Thread(target=tiles)
    thread.start()
    try:
        env.change(layer_id, "rename", "kind", new_name="sort", deps=env.deps(sleep=sleep))
    finally:
        done.set()
        thread.join()
        reader.close()
    assert len(tries) == 3
    assert max(waits) < 2
    assert env.layer(layer_id)["attributes"][1]["name"] == "sort"


def test_gives_up_in_plain_words(env: Env) -> None:
    layer_id = new_layer(env)
    reader = reading(env, layer_id)
    try:
        message = env.refused(
            layer_id, "add", "note", type="text", deps=env.deps(give_up_after=0.5)
        )
    finally:
        reader.close()
    assert "constant use" in message


def test_cancelled_while_it_waits(env: Env) -> None:
    layer_id = new_layer(env)
    reader = reading(env, layer_id)
    before = env.catalogue(layer_id)

    def cancel(_: float) -> None:
        env.q("UPDATE karta.jobs SET status = 'cancelled' WHERE id = %s", env.jobs[-1])

    try:
        result = env.change(layer_id, "remove", "kind", deps=env.deps(sleep=cancel))
    finally:
        reader.close()
    assert result == {"status": "cancelled"}
    assert env.catalogue(layer_id) == before
    assert env.row(env.jobs[-1])["status"] == "cancelled"


def interrupted(env: Env, monkeypatch: pytest.MonkeyPatch, then: Callable[[str], None]) -> None:
    """A rename interrupted once everything is written but the job."""
    layer_id, _ = full_layer(env)
    before = env.catalogue(layer_id), env.columns(layer_id), env.layer(layer_id)["revision"]
    complete = JobRecord.complete

    def late(self: JobRecord, *args: Any, **kw: Any) -> None:
        then(self.job_id)
        complete(self, *args, **kw)

    with monkeypatch.context() as m:
        m.setattr(JobRecord, "complete", late)
        try:
            result = env.change(layer_id, "rename", "kind", new_name="sort")
            assert result == {"status": "cancelled"}
        except KeyboardInterrupt:
            pass
    after = env.catalogue(layer_id), env.columns(layer_id), env.layer(layer_id)["revision"]
    assert after == before
    # And it can be tried again.
    env.q("UPDATE karta.jobs SET status = 'queued' WHERE id = %s", env.jobs[-1])
    env.start(env.jobs[-1])
    assert env.layer(layer_id)["attributes"] == env.described(layer_id)
    assert "sort" in [c for c, _ in env.columns(layer_id)]


def test_cancelled_at_the_last_moment(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    def cancel(job_id: str) -> None:
        env.q("UPDATE karta.jobs SET status = 'cancelled' WHERE id = %s", job_id)

    interrupted(env, monkeypatch, cancel)


def test_a_worker_that_dies_midway(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    def die(_: str) -> None:
        raise KeyboardInterrupt

    interrupted(env, monkeypatch, die)


def test_a_map_filter_saved_at_the_same_time(env: Env) -> None:
    """Saving a map's filter locks the layer first, so the rename sees it."""
    layer_id = new_layer(env)
    map_id = env.map(layer_id)
    saving = env.connect(autocommit=False)
    saving.execute("SELECT 1 FROM karta.layers WHERE id = %s FOR SHARE", (layer_id,))

    def save(_: float) -> None:
        if not saving.closed:
            saving.execute(
                "UPDATE karta.map_layers SET filter = %s::jsonb WHERE map_id = %s",
                (json.dumps({"attr": "kind", "op": "is_null"}), map_id),
            )
            saving.commit()
            saving.close()

    env.change(layer_id, "rename", "kind", new_name="sort", deps=env.deps(sleep=save))
    row = env.one("SELECT filter FROM karta.map_layers WHERE map_id = %s", map_id)
    assert row["filter"] == {"attr": "sort", "op": "is_null"}
