"""Layers, recipes and jobs for the tests of recipe_run, against PostgreSQL.

Source layers are made here from WKT. What the steps should give is worked out by hand or
in Python (:func:`geodesic`), never with the functions the steps use.
"""

from __future__ import annotations

import json
import math
import os
import uuid
from collections.abc import Callable, Iterable, Sequence
from typing import Any

import psycopg
import pytest
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.rows import dict_row

from karta_job_types import RecipeRunJob
from karta_worker.db import Database
from karta_worker.queue import JobQueue
from karta_worker.recipes import RecipeError
from karta_worker.styles import load_starting_styles
from karta_worker.tasks import recipe_run
from karta_worker.tasks.recipe_run import RecipeDeps

needs_database = pytest.mark.skipif(
    os.environ.get("KARTA_TEST_INGEST", "").lower() != "true",
    reason="set KARTA_TEST_INGEST=true to run the worker's database tests",
)

Row = Sequence[Any]


def geodesic(a: tuple[float, float], b: tuple[float, float]) -> float:
    """Metres between two (longitude, latitude) on WGS84, by Vincenty's inverse formula."""
    major, flat = 6378137.0, 1 / 298.257223563
    minor = major * (1 - flat)
    if a == b:
        return 0.0
    u1 = math.atan((1 - flat) * math.tan(math.radians(a[1])))
    u2 = math.atan((1 - flat) * math.tan(math.radians(b[1])))
    diff = lam = math.radians(b[0] - a[0])
    for _ in range(200):
        x = math.cos(u2) * math.sin(lam)
        y = math.cos(u1) * math.sin(u2) - math.sin(u1) * math.cos(u2) * math.cos(lam)
        sin_s = math.hypot(x, y)
        cos_s = math.sin(u1) * math.sin(u2) + math.cos(u1) * math.cos(u2) * math.cos(lam)
        s = math.atan2(sin_s, cos_s)
        sin_a = math.cos(u1) * math.cos(u2) * math.sin(lam) / sin_s
        cos2_a = 1 - sin_a**2
        cos_m = cos_s - 2 * math.sin(u1) * math.sin(u2) / cos2_a if cos2_a else 0.0
        c = flat / 16 * cos2_a * (4 + flat * (4 - 3 * cos2_a))
        before = lam
        lam = diff + (1 - c) * flat * sin_a * (
            s + c * sin_s * (cos_m + c * cos_s * (2 * cos_m**2 - 1))
        )
        if abs(lam - before) < 1e-12:
            break
    u = cos2_a * (major**2 - minor**2) / minor**2
    big_a = 1 + u / 16384 * (4096 + u * (-768 + u * (320 - 175 * u)))
    big_b = u / 1024 * (256 + u * (-128 + u * (74 - 47 * u)))
    delta = (
        big_b
        * sin_s
        * (
            cos_m
            + big_b
            / 4
            * (
                cos_s * (2 * cos_m**2 - 1)
                - big_b / 6 * cos_m * (4 * sin_s**2 - 3) * (4 * cos_m**2 - 3)
            )
        )
    )
    return minor * big_a * (s - delta)


def box(x1: float, y1: float, x2: float, y2: float) -> str:
    return f"POLYGON(({x1} {y1},{x2} {y1},{x2} {y2},{x1} {y2},{x1} {y1}))"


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
        self.teams: list[str] = []
        self.users: list[str] = []
        self.enqueued: list[tuple[str, dict[str, Any]]] = []
        self.registered = f"recipe_test_{uuid.uuid4().hex[:8]}"
        self.q(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(self.registered)))
        self.q(
            sql.SQL("GRANT USAGE ON SCHEMA {} TO karta_worker").format(
                sql.Identifier(self.registered)
            )
        )
        self.owner = self.user()

    def connect(self) -> psycopg.Connection[dict[str, Any]]:
        return psycopg.connect(self.dsn, autocommit=True, row_factory=dict_row)

    def q(self, query: Any, *params: Any) -> list[dict[str, Any]]:
        cur = self.admin.execute(query, params or None)
        return cur.fetchall() if cur.description else []

    def one(self, query: Any, *params: Any) -> dict[str, Any]:
        (row,) = self.q(query, *params)
        return row

    # --- Things in the catalogue ---

    def user(self, role: str = "admin", status: str = "active") -> str:
        user_id = str(uuid.uuid4())
        self.q(
            "INSERT INTO karta.users (id, name, email, role, status) "
            "VALUES (%s, 'R', %s, %s::karta.user_role, %s::karta.user_status)",
            user_id,
            f"{user_id}@example.org",
            role,
            status,
        )
        self.users.append(user_id)
        return user_id

    def team(self) -> str:
        team_id = str(uuid.uuid4())
        self.q("INSERT INTO karta.teams (id, name) VALUES (%s, %s)", team_id, f"r-{team_id[:8]}")
        self.teams.append(team_id)
        return team_id

    def give(self, team_id: str, layer_id: str, *actions: str) -> None:
        for action in actions:
            self.q(
                "INSERT INTO karta.permissions (team_id, layer_id, action) "
                "VALUES (%s, %s, %s::karta.permission_action)",
                team_id,
                layer_id,
                action,
            )

    def join_team(self, team_id: str, user_id: str) -> None:
        self.q(
            "INSERT INTO karta.team_members (team_id, user_id) VALUES (%s, %s)", team_id, user_id
        )

    def rule(self, layer_id: str, rule: Any, action: str = "read") -> None:
        self.q(
            "INSERT INTO karta.permissions (team_id, layer_id, action, row_filter) "
            "VALUES (%s, %s, %s::karta.permission_action, %s::jsonb)",
            self.team(),
            layer_id,
            action,
            json.dumps(rule),
        )

    def source(
        self,
        shapes: Iterable[str | Row | None],
        geometry_type: str = "Polygon",
        fields: dict[str, str] | None = None,
        *,
        srid: int = 4326,
        key: str = "karta_fid",
        key_type: str = "bigserial",
        registered: bool = False,
        ids: Sequence[Any] | None = None,
        title: str = "Source",
    ) -> str:
        """A layer with these shapes: WKT, or (WKT, value of each field). Its id."""
        schema = self.registered if registered else self.schema
        name = f"src_{uuid.uuid4().hex[:12]}"
        table = sql.Identifier(schema, name)
        fields = fields or {}
        self.q(
            sql.SQL("CREATE TABLE {} ({} {} PRIMARY KEY, geom geometry({}, {}){})").format(
                table,
                sql.Identifier(key),
                sql.SQL(key_type),  # type: ignore[arg-type]
                sql.SQL(geometry_type),  # type: ignore[arg-type]
                sql.Literal(srid),
                sql.Composed(
                    [
                        sql.SQL(", {} {}").format(sql.Identifier(n), sql.SQL(t))  # type: ignore[arg-type]
                        for n, t in fields.items()
                    ]
                ),
            )
        )
        rows = [(s,) if s is None or isinstance(s, str) else tuple(s) for s in shapes]
        names = [n.replace("%", "%%") for n in (key, "geom", *fields)]
        with self.admin.cursor() as cur:
            cur.executemany(
                sql.SQL("INSERT INTO {} ({}) VALUES (%s, ST_GeomFromText(%s, {}){})").format(
                    table,
                    sql.SQL(", ").join(sql.Identifier(n) for n in names),
                    sql.Literal(srid),
                    sql.SQL(", %s") * len(fields),
                ),
                [(ids[i] if ids else i + 1, *row) for i, row in enumerate(rows)],
            )
        self.q(sql.SQL("GRANT SELECT ON {} TO karta_worker").format(table))
        return self.register(schema, name, title=title)

    def register(self, schema: str, name: str, key: str | None = None, title: str = "S") -> str:
        row = self.one(
            "SELECT karta.register_layer(%s::karta.layer_source_type, %s, %s, 'geom', %s, %s, "
            "%s::jsonb) AS id",
            "upload" if schema == self.schema else "postgis_table",
            schema,
            name,
            key,
            title,
            json.dumps(load_starting_styles()),
        )
        self.layers.append(str(row["id"]))
        return str(row["id"])

    def layer(self, layer_id: str) -> dict[str, Any]:
        return self.one("SELECT * FROM karta.layers WHERE id = %s", layer_id)

    def recipe(self, layer_id: str) -> dict[str, Any]:
        return self.one("SELECT * FROM karta.recipes WHERE layer_id = %s", layer_id)

    def table(self, layer_id: str) -> sql.Identifier:
        layer = self.layer(layer_id)
        return sql.Identifier(layer["source_schema"], layer["source_table"])

    # --- Runs ---

    def deps(self, **kw: Any) -> RecipeDeps:
        def run_task(task: str, payload: Any) -> str:
            self.enqueued.append((task, dict(payload)))
            return "run-1"

        return RecipeDeps(
            db=self.db,
            **{
                "storage": None,
                "styles": load_starting_styles(),
                "queue": JobQueue(lambda: self.db.connect(), run_task),
                "timeout_seconds": 600,
                **kw,
            },
        )

    def job(self, source: str, steps: list[dict[str, Any]], **more: Any) -> str:
        """A queued job; its payload is what `start` runs."""
        payload = {
            "job_id": str(uuid.uuid4()),
            "recipe": {"version": 1, "source": source, "steps": steps},
            "owner_id": self.owner,
            **({} if "layer_id" in more else {"title": "Made"}),
            **more,
        }
        self.q(
            "INSERT INTO karta.jobs (id, type, status, payload, layer_id, created_by) "
            "VALUES (%s, 'recipe_run', 'queued', %s::jsonb, %s, %s)",
            payload["job_id"],
            json.dumps(payload),
            more.get("layer_id"),
            self.owner,
        )
        self.jobs.append(payload["job_id"])
        return str(payload["job_id"])

    def row(self, job_id: str) -> dict[str, Any]:
        return self.one("SELECT * FROM karta.jobs WHERE id = %s", job_id)

    def start(
        self,
        job_id: str,
        stop: Callable[[], bool] = lambda: False,
        run_id: str | None = None,
        **deps: Any,
    ) -> dict[str, Any]:
        payload = RecipeRunJob.model_validate(self.row(job_id)["payload"])
        result = recipe_run.run(payload, stop=stop, run_id=run_id, deps=self.deps(**deps))
        self.layers += [i for i in result.get("layer_ids", []) if i not in self.layers]
        return result

    def make(self, source: str, steps: list[dict[str, Any]], **more: Any) -> dict[str, Any]:
        return self.start(self.job(source, steps, **more))

    def made(self, source: str, *steps: dict[str, Any]) -> list[dict[str, Any]]:
        """The features of a new layer: its fields, and ``wkt``."""
        return self.features(self.make(source, list(steps))["layer_ids"][0])

    def features(self, layer_id: str) -> list[dict[str, Any]]:
        rows = self.q(
            sql.SQL("SELECT *, ST_AsText(geom, 9) AS wkt FROM {} ORDER BY karta_fid").format(
                self.table(layer_id)
            )
        )
        for row in rows:
            del row["geom"]
        return rows

    def measure(self, layer_id: str, expression: str) -> list[Any]:
        """A plain measure of each feature, such as its area in square degrees."""
        query = sql.SQL("SELECT {} AS v FROM {} ORDER BY karta_fid").format(
            sql.SQL(expression),  # type: ignore[arg-type]
            self.table(layer_id),
        )
        return [r["v"] for r in self.q(query)]

    def refused(self, job_id: str, **kw: Any) -> str:
        """The error of a run that fails. It leaves nothing behind."""
        with pytest.raises(RecipeError) as failure:
            self.start(job_id, **kw)
        job = self.row(job_id)
        assert job["status"] == "failed"
        assert self.tables_of(job_id) == []
        assert str(failure.value) == job["error"]
        return str(job["error"])

    def tables_of(self, job_id: str) -> list[str]:
        """The tables with this job's comment."""
        rows = self.q(
            "SELECT relname FROM pg_class WHERE relkind = 'r' "
            "AND obj_description(oid, 'pg_class') LIKE %s ORDER BY relname",
            f"%{job_id}%",
        )
        return [r["relname"] for r in rows]

    def cleanup(self) -> None:
        tables = [
            sql.Identifier(r["source_schema"], r["source_table"])
            for r in self.q(
                "SELECT source_schema, source_table FROM karta.layers "
                "WHERE id = ANY(%s::uuid[]) AND source_schema = %s",
                self.layers,
                self.schema,
            )
        ]
        self.q(
            "UPDATE karta.layers SET mode = 'live', current_build_id = NULL "
            "WHERE id = ANY(%s::uuid[])",
            self.layers,
        )
        self.q("DELETE FROM karta.builds WHERE layer_id = ANY(%s::uuid[])", self.layers)
        self.q(
            "DELETE FROM karta.jobs WHERE id = ANY(%s::uuid[]) OR layer_id = ANY(%s::uuid[])",
            self.jobs,
            self.layers,
        )
        self.q("DELETE FROM karta.layers WHERE id = ANY(%s::uuid[])", self.layers)
        for row in self.q(
            "DELETE FROM karta.retired_tables WHERE job_id = ANY(%s::uuid[]) RETURNING table_name",
            self.jobs,
        ):
            tables.append(sql.Identifier(self.schema, row["table_name"]))
        for table in tables:
            self.q(sql.SQL("DROP TABLE IF EXISTS {}").format(table))
        self.q("DELETE FROM karta.teams WHERE id = ANY(%s::uuid[])", self.teams)
        self.q("DELETE FROM karta.users WHERE id = ANY(%s::uuid[])", self.users)
        self.q(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(self.registered)))
        self.admin.close()
