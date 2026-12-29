"""The life of a recipe_run job and what it writes in the catalogue (D-253).

As test_recipe_steps_integration.py: PostgreSQL only.
"""

from __future__ import annotations

import json
import re
import threading
import time
import uuid
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import pytest
from attempts import overtaken
from psycopg import sql
from psycopg.conninfo import make_conninfo
from recipe_env import Env, box, needs_database

from karta_job_types import RecipeRunJob
from karta_worker import recipes
from karta_worker.layer_data import RETIRED_SQL, drop_retired
from karta_worker.tasks import recipe_run

pytestmark = needs_database

BUFFER = {"tool": "buffer", "distance": 100}
POINTS = [("POINT(0 0)", 1), ("POINT(1 0)", 2), ("POINT(2 0)", 3)]
WAITS_FOR_SOURCE = (
    "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' "
    "AND query LIKE '%layers%FOR SHARE'"
)
RULE = {"attr": "n", "op": "gt", "value": 1}


@pytest.fixture(scope="module")
def env() -> Iterator[Env]:
    e = Env()
    try:
        yield e
    finally:
        e.cleanup()


def points(env: Env, **kw: Any) -> str:
    return env.source(POINTS, "Point", {"n": "integer"}, **kw)


def during(monkeypatch: pytest.MonkeyPatch, happens: Callable[[], Any]) -> None:
    """Something happens once the result is there, before it is written to the catalogue."""
    result = recipe_run._RecipeRun._result

    def then(self: Any, *args: Any) -> Any:
        made = result(self, *args)
        happens()
        return made

    monkeypatch.setattr(recipe_run._RecipeRun, "_result", then)


def slow_steps(monkeypatch: pytest.MonkeyPatch, seconds: int = 60) -> None:
    """Steps that take a minute in the database."""
    step = recipes.step_sql

    def slow(*args: Any) -> sql.Composable:
        return sql.SQL("SELECT s.* FROM ({}) s, pg_sleep({})").format(
            step(*args), sql.Literal(seconds)
        )

    monkeypatch.setattr(recipes, "step_sql", slow)


# --- A new layer ----------------------------------------------------------------------------


def test_a_new_layer(env: Env) -> None:
    source, zone = points(env, title="Places"), env.source([box(-1, -1, 1, 1)], title="Zone")
    team = env.team()
    env.q("UPDATE karta.layers SET revision = 7 WHERE id = %s", source)
    steps = [{"tool": "clip", "layer": zone}, BUFFER]
    job_id = env.job(source, steps, title="Größe & Co", team_id=team, follow=False)
    result = env.start(job_id)
    (layer_id,) = result["layer_ids"]
    layer, job, recipe = env.layer(layer_id), env.row(job_id), env.recipe(layer_id)
    table = layer["source_table"]
    assert result == job["result"]
    assert result == {
        "layer_ids": [layer_id],
        "tables": [table],
        "style_warnings": [],
        "rebuild_job_id": None,
        "step_counts": [3, 2, 2],
        "repaired": 0,
        "bytes": recipe["bytes"],
    }
    assert (job["status"], job["progress"], str(job["layer_id"])) == ("succeeded", 1, layer_id)
    assert (layer["title"], layer["source_type"], layer["upload_id"]) == (
        "Größe & Co",
        "upload",
        None,
    )
    assert (layer["mode"], layer["visibility"]) == ("live", "private")
    assert (layer["geometry_type"], layer["srid"], layer["primary_key"]) == (
        "MultiPolygon",
        4326,
        "karta_fid",
    )
    assert table.startswith("gro_e_co_") or table.startswith("groe_co_") or "co_" in table
    style = env.one("SELECT spec FROM karta.styles WHERE id = %s", layer["default_style_id"])
    assert style["spec"]["layers"]

    assert recipe["recipe"] == {"version": 1, "source": source, "steps": steps}
    assert (recipe["follow"], str(recipe["owner_id"])) == (False, env.owner)
    assert (recipe["stopped"], recipe["step_counts"]) == (None, [3, 2, 2])
    assert recipe["source_state"] == {source: 7, zone: 1}
    assert recipe["bytes"] > 0
    sources = env.q(
        "SELECT source_layer_id::text AS id, title FROM karta.recipe_sources WHERE layer_id = %s",
        layer_id,
    )
    assert {r["id"]: r["title"] for r in sources} == {source: "Places", zone: "Zone"}
    schedule = env.one("SELECT * FROM karta.layer_schedules WHERE layer_id = %s", layer_id)
    assert (schedule["url"], schedule["every"], schedule["enabled"]) == (None, None, True)
    assert (schedule["next_run_at"], schedule["set_by"]) == (None, recipe["owner_id"])
    # Read, export and manage; an edit would be undone by the next run.
    given = env.q("SELECT action::text AS a FROM karta.permissions WHERE layer_id = %s", layer_id)
    assert sorted(r["a"] for r in given) == ["export", "manage", "read"]

    # Only the layer's own table is left: logged, with a key and a spatial index.
    assert env.tables_of(job_id) == [table]
    facts = env.one(
        "SELECT relpersistence::text AS p, reltuples::int AS n FROM pg_class "
        "WHERE oid = %s::regclass",
        env.table(layer_id).as_string(env.admin),
    )
    assert facts == {"p": "p", "n": 2}
    indexes = env.q("SELECT indexdef FROM pg_indexes WHERE tablename = %s", table)
    assert sorted("gist" in r["indexdef"] for r in indexes) == [False, True]


def test_karta_app_can_add_a_feature_to_a_kept_layer(env: Env) -> None:
    layer_id = env.make(points(env), [BUFFER])["layer_ids"][0]
    table = env.table(layer_id)
    with env.admin.transaction():
        env.q("SET LOCAL ROLE karta_app")
        row = env.one(sql.SQL("INSERT INTO {} (n) VALUES (9) RETURNING karta_fid").format(table))
        env.q(sql.SQL("UPDATE {} SET n = 8 WHERE karta_fid = %s").format(table), row["karta_fid"])
        env.q(sql.SQL("DELETE FROM {} WHERE karta_fid = 1").format(table))
    assert row["karta_fid"] == 4


def test_an_empty_result_numbers_from_one(env: Env) -> None:
    source = env.source([], "Point")
    table = env.table(env.make(source, [])["layer_ids"][0])
    assert env.one(sql.SQL("INSERT INTO {} DEFAULT VALUES RETURNING karta_fid").format(table)) == {
        "karta_fid": 1
    }


def test_a_team_or_a_person_that_is_gone(env: Env) -> None:
    result = env.make(points(env), [], team_id=str(uuid.uuid4()))
    assert result["team_gone"] is True
    job_id = env.job(points(env), [], owner_id=str(uuid.uuid4()))
    assert env.refused(job_id) == f"The source layer: {recipe_run.NO_ACCESS}"


# --- What is refused before anything is read ---------------------------------------------------


def test_layers_that_cannot_be_used(env: Env) -> None:
    source, other = points(env), points(env)
    clip = {"tool": "select", "layer": other, "relation": "intersects", "keep": "matching"}
    missing = str(uuid.uuid4())
    assert env.refused(env.job(missing, [])) == f"The source layer: {recipe_run.SOURCE_GONE}"
    gone = [BUFFER, {"tool": "clip", "layer": missing}]
    assert env.refused(env.job(source, gone)) == f"Step 2 (clip): {recipe_run.SOURCE_GONE}"
    # A row rule of any team, for any action.
    env.rule(other, RULE, "export")
    assert env.refused(env.job(source, [clip])) == f"Step 1 (select): {recipe_run.ROW_RULE}"
    env.q("DELETE FROM karta.permissions WHERE layer_id = %s", other)
    env.q("UPDATE karta.layers SET kind = 'raster' WHERE id = %s", other)
    try:
        assert "Step 1 (select): Only a layer from a file" in env.refused(env.job(source, [clip]))
    finally:
        env.q("UPDATE karta.layers SET kind = 'vector' WHERE id = %s", other)


def test_a_recipe_the_layers_do_not_fit(env: Env) -> None:
    source = points(env)
    rule = {"tool": "filter", "where": {"attr": "gone", "op": "is_null"}}
    error = env.refused(env.job(source, [BUFFER, rule]))
    assert error.startswith("Step 2 (filter): ")
    assert "gone" not in error
    assert "can't be read" in env.refused(env.job(source, [{"tool": "drop"}]))


def test_a_table_that_changed_or_may_not_be_read(env: Env) -> None:
    source = points(env, registered=True)
    table = env.table(source)
    env.q(sql.SQL("REVOKE SELECT ON {} FROM karta_worker").format(table))
    assert "may no longer read" in env.refused(env.job(source, []))
    env.q(sql.SQL("GRANT SELECT ON {} TO karta_worker").format(table))
    env.q(sql.SQL("ALTER TABLE {} DROP COLUMN n").format(table))
    assert "lost a column" in env.refused(env.job(source, []))
    env.q(sql.SQL("DROP TABLE {}").format(table))
    assert "not in the database" in env.refused(env.job(source, []))


def test_made_layers_in_a_circle_or_a_long_row(env: Env) -> None:
    first = env.make(points(env), [])["layer_ids"][0]
    chain = [first]
    for _ in range(9):
        chain.append(env.make(chain[-1], [])["layer_ids"][0])
    assert "at most 10 in a row" in env.refused(env.job(chain[-1], []))
    for source in (first, chain[1], chain[4]):
        assert "uses the layer that it makes" in env.refused(env.job(source, [], layer_id=first))


# --- Limits ---------------------------------------------------------------------------------


def test_the_limit_of_features(env: Env) -> None:
    source, small = points(env), env.source(["POINT(0 0)"], "Point")
    env.start(env.job(source, [BUFFER]), max_features=3)
    error = env.refused(env.job(source, [BUFFER]), max_features=2)
    assert error.startswith("The source layer: There are more than 2 features here.")
    assert recipe_run.MAX_FEATURES_ENV in error
    step = {"tool": "select", "layer": source, "relation": "intersects", "keep": "others"}
    error = env.refused(env.job(small, [step]), max_features=2)
    assert error.startswith("Step 1 (select): The layer it uses has more than 2 features.")
    # The condition on the other layer comes first.
    env.start(env.job(small, [{**step, "where": RULE}]), max_features=2)


def test_the_limit_of_bytes(env: Env) -> None:
    source = points(env)
    size = env.make(source, [BUFFER])["bytes"]
    env.make(source, [BUFFER], max_bytes=size)
    error = env.refused(env.job(source, [BUFFER], max_bytes=20_000))
    # It says how large the result is and how much is left, and why so little is too little.
    assert re.fullmatch(
        r"Step 1 \(buffer\): The result takes (?:more|[0-9.]+ (?:B|KB|MB)), "
        r"and you have 20 KB of storage left\. "
        r"Even the smallest layer takes about 40 KB, for its table and its indexes\. Make it "
        r"smaller, for example with a filter, or delete something you no longer need\.",
        error,
    )
    assert env.refused(env.job(source, [], max_bytes=0)).startswith("The source layer: The result")
    # Whose limit it was (D-263): the installation's, when karta-app says so.
    full = env.job(source, [BUFFER], max_bytes=20_000, max_bytes_of="installation")
    assert "and the installation has 20 KB of storage left for all its people together." in (
        env.refused(full)
    )


def test_the_limit_of_time(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    slow_steps(monkeypatch)
    monkeypatch.setattr(recipe_run, "WATCH_SECONDS", 0.05)
    monkeypatch.setattr(
        recipe_run._RecipeRun,
        "remaining",
        lambda self, cap=None: 1.0 if len(self.created) < 2 else self._late(),
    )

    def late(self: Any) -> float:
        raise recipes.RecipeError(self.too_slow)

    monkeypatch.setattr(recipe_run._RecipeRun, "_late", late, raising=False)
    began = time.monotonic()
    error = env.refused(env.job(points(env), [BUFFER]))
    assert error == f"Step 1 (buffer): {recipe_run.TOO_SLOW}"
    assert time.monotonic() - began < 20


# --- Cancel, and attempts ---------------------------------------------------------------------


def test_a_cancel_stops_the_statement(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    slow_steps(monkeypatch)
    monkeypatch.setattr(recipe_run, "WATCH_SECONDS", 0.05)
    monkeypatch.setattr("karta_worker.jobs.CANCEL_CHECK_INTERVAL", 0.05)
    job_id = env.job(points(env), [BUFFER])
    payload = RecipeRunJob.model_validate(env.row(job_id)["payload"])
    sleeping = "SELECT pid FROM pg_stat_activity WHERE wait_event = 'PgSleep'"
    with ThreadPoolExecutor(1) as pool:
        running = pool.submit(recipe_run.run, payload, deps=env.deps())
        until = time.monotonic() + 20
        while not env.q(sleeping):
            assert time.monotonic() < until
            time.sleep(0.05)
        env.q("UPDATE karta.jobs SET status = 'cancelled' WHERE id = %s", job_id)
        assert running.result(timeout=20) == {"status": "cancelled"}
    assert env.q(sleeping) == []
    assert env.tables_of(job_id) == []
    assert env.row(job_id)["status"] == "cancelled"


def test_a_stop_by_hatchet_is_recorded(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    slow_steps(monkeypatch)
    monkeypatch.setattr(recipe_run, "WATCH_SECONDS", 0.05)
    job_id = env.job(points(env), [BUFFER])
    began = time.monotonic()
    stopped = env.start(job_id, stop=lambda: time.monotonic() > began + 1)
    assert stopped == {"status": "stopped"}
    assert env.row(job_id)["status"] == "failed"
    assert env.tables_of(job_id) == []


def test_a_cancelled_job_does_nothing(env: Env) -> None:
    job_id = env.job(points(env), [])
    env.q("UPDATE karta.jobs SET status = 'cancelled' WHERE id = %s", job_id)
    assert env.start(job_id) == {"status": "skipped"}


def test_a_cancel_just_before_the_end(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    job_id = env.job(points(env), [])
    before = env.one("SELECT count(*) AS n FROM karta.layers")
    check = recipe_run._RecipeRun._new_layer

    def cancelled(self: Any, *args: Any) -> Any:
        made = check(self, *args)
        env.q("UPDATE karta.jobs SET status = 'cancelled' WHERE id = %s", job_id)
        return made

    monkeypatch.setattr(recipe_run._RecipeRun, "_new_layer", cancelled)
    assert env.start(job_id) == {"status": "cancelled"}
    assert env.tables_of(job_id) == []
    assert env.one("SELECT count(*) AS n FROM karta.layers") == before


@pytest.mark.parametrize("ended", [True, False], ids=["after", "before"])
def test_a_second_attempt_takes_over(
    env: Env, monkeypatch: pytest.MonkeyPatch, ended: bool
) -> None:
    job_id = env.job(points(env), [BUFFER])
    old, new = overtaken(
        monkeypatch,
        recipe_run._RecipeRun,
        "_result",
        lambda: env.start(job_id, run_id="run-1"),
        ended=ended,
    )
    assert old == {"status": "cancelled"}
    job = env.row(job_id)
    assert (job["status"], job["attempts"]) == ("succeeded", 2)
    assert env.tables_of(job_id) == new["tables"]


# --- What happens to a source meanwhile ---------------------------------------------------------


def test_a_row_rule_added_during_the_run(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    source = points(env)
    layer_id = env.make(source, [BUFFER])["layer_ids"][0]
    before = env.layer(layer_id)
    during(monkeypatch, lambda: env.rule(source, RULE))
    error = env.refused(env.job(source, [BUFFER], layer_id=layer_id))
    assert error == f"The source layer: {recipe_run.ROW_RULE}"
    assert env.layer(layer_id) == before
    assert env.recipe(layer_id)["stopped"] == "row_rule"


def test_a_row_rule_whose_transaction_is_not_over(
    env: Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The run waits for it, as long as it locks the layer's row."""
    source = points(env)
    team = env.team()
    locked, waiting = threading.Event(), threading.Event()

    def rule() -> None:
        with env.connect() as conn, env.connect() as looking, conn.transaction():
            conn.execute("SELECT 1 FROM karta.layers WHERE id = %s FOR UPDATE", (source,))
            conn.execute(
                "INSERT INTO karta.permissions (team_id, layer_id, action, row_filter) "
                "VALUES (%s, %s, 'read', %s::jsonb)",
                (team, source, json.dumps(RULE)),
            )
            locked.set()
            until = time.monotonic() + 20
            while looking.execute(WAITS_FOR_SOURCE).fetchone() is None:
                assert time.monotonic() < until, "the run did not wait"
                time.sleep(0.02)
            waiting.set()

    with ThreadPoolExecutor(1) as pool:
        rules: list[Any] = []
        during(monkeypatch, lambda: (rules.append(pool.submit(rule)), locked.wait(20)))
        error = env.refused(env.job(source, [BUFFER]))
        rules[0].result(20)
    assert waiting.is_set()
    assert error == f"The source layer: {recipe_run.ROW_RULE}"


def test_a_source_deleted_during_the_run(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    source, zone = points(env), env.source([box(-1, -1, 1, 1)])
    steps = [BUFFER, {"tool": "clip", "layer": zone}]
    layer_id = env.make(source, steps)["layer_ids"][0]
    before = env.layer(layer_id)
    during(monkeypatch, lambda: env.q("DELETE FROM karta.layers WHERE id = %s", zone))
    error = env.refused(env.job(source, steps, layer_id=layer_id))
    assert error == f"Step 2 (clip): {recipe_run.SOURCE_GONE}"
    assert env.layer(layer_id) == before
    recipe = env.recipe(layer_id)
    assert (recipe["stopped"], recipe["step_counts"]) == ("source_gone", [3, 3, 2])


def test_a_source_changed_during_the_run_is_not_current(
    env: Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = points(env)
    bump = "UPDATE karta.layers SET revision = revision + 1 WHERE id = %s"
    during(monkeypatch, lambda: env.q(bump, source))
    layer_id = env.make(source, [])["layer_ids"][0]
    assert env.recipe(layer_id)["source_state"] == {source: 1}
    assert env.layer(source)["revision"] == 2


# --- Running again --------------------------------------------------------------------------


def test_running_again_gives_the_same(env: Env) -> None:
    source = env.source(
        [(f"POINT({i % 7 / 100} {i % 5 / 100})", i % 3, i / 7) for i in range(300)],
        "Point",
        {"n": "integer", "x": "double precision"},
    )
    zones = env.source(
        [(box(i / 100, 0, (i + 3) / 100, 0.04), i) for i in range(6)], "Polygon", {"fid": "integer"}
    )
    stats = [{"op": "sum", "field": "x", "as": "sum"}, {"op": "avg", "field": "x", "as": "avg"}]
    steps = [
        {
            "tool": "join",
            "layer": zones,
            "relation": "intersects",
            "take": [{"field": "fid", "as": "zone"}],
        },
        {"tool": "buffer", "distance": 900},
        {"tool": "clip", "layer": zones},
        {"tool": "dissolve", "by": ["n", "zone"], "stats": stats},
    ]
    first = env.make(source, steps)
    layer_id = first["layer_ids"][0]
    rows, layer = env.features(layer_id), env.layer(layer_id)
    again = env.make(source, steps, layer_id=layer_id)
    assert len(rows) > 3
    assert env.features(layer_id) == rows
    assert again["step_counts"] == first["step_counts"]
    after = env.layer(layer_id)
    assert after["source_table"] != layer["source_table"]
    assert after["revision"] == layer["revision"] + 1
    for name in ("slug", "title", "mode", "default_style_id", "attributes", "extent", "upload_id"):
        assert after[name] == layer[name]
    retired = env.one(
        "SELECT layer_id::text AS id FROM karta.retired_tables WHERE table_name = %s",
        layer["source_table"],
    )
    assert retired["id"] == layer_id


def test_running_again_takes_new_data_and_keeps_the_rest(env: Env) -> None:
    source, team = points(env), env.team()
    layer_id = env.make(source, [BUFFER], team_id=team)["layer_ids"][0]
    env.q("UPDATE karta.layers SET title = 'Mine' WHERE id = %s", layer_id)
    env.q("UPDATE karta.recipes SET follow = false WHERE layer_id = %s", layer_id)
    env.q(
        sql.SQL("INSERT INTO {} (karta_fid, n, geom) VALUES (4, 4, 'SRID=4326;POINT(5 5)')").format(
            env.table(source)
        )
    )
    env.q("UPDATE karta.layers SET revision = revision + 1, title = 'New' WHERE id = %s", source)
    made_at = env.recipe(layer_id)["made_at"]
    result = env.make(source, [BUFFER], layer_id=layer_id, title="Ignored", follow=True)
    assert (result["features_before"], result["features_after"]) == (3, 4)
    recipe = env.recipe(layer_id)
    assert recipe["made_at"] > made_at
    assert (recipe["source_state"], recipe["step_counts"]) == ({source: 2}, [4, 4])
    assert (recipe["follow"], recipe["bytes"]) == (False, result["bytes"])
    assert env.layer(layer_id)["title"] == "Mine"
    sources = env.q("SELECT title FROM karta.recipe_sources WHERE layer_id = %s", layer_id)
    assert sources == [{"title": "New"}]
    given = "SELECT count(*) AS n FROM karta.permissions WHERE layer_id = %s"
    assert env.one(given, layer_id) == {"n": 3}


def test_running_again_with_another_recipe(env: Env) -> None:
    source, other = points(env), env.source([box(-1, -1, 9, 9)])
    layer_id = env.make(source, [BUFFER])["layer_ids"][0]
    spec = {"layers": [{"id": "a", "type": "fill", "filter": ["==", ["get", "n"], 1]}]}
    env.q(
        "INSERT INTO karta.styles (layer_id, name, spec) VALUES (%s, 'By n', %s::jsonb)",
        layer_id,
        json.dumps(spec),
    )
    steps = [BUFFER, {"tool": "clip", "layer": other}, {"tool": "dissolve", "by": []}]
    result = env.make(source, steps, layer_id=layer_id)
    assert result["columns_removed"] == ["n"]
    assert [w["style_name"] for w in result["style_warnings"]] == ["By n"]
    recipe = env.recipe(layer_id)
    assert recipe["recipe"]["steps"] == steps
    assert set(recipe["source_state"]) == {source, other}
    stored = "SELECT count(*) AS n FROM karta.recipe_sources WHERE layer_id = %s"
    assert env.one(stored, layer_id) == {"n": 2}


def test_a_recipe_saved_during_the_run_is_kept(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    source = points(env)
    layer_id = env.make(source, [BUFFER])["layer_ids"][0]
    saved = {"version": 1, "source": source, "steps": [BUFFER, BUFFER]}
    during(
        monkeypatch,
        lambda: env.q(
            "UPDATE karta.recipes SET recipe = %s::jsonb WHERE layer_id = %s",
            json.dumps(saved),
            layer_id,
        ),
    )
    env.make(source, [BUFFER], layer_id=layer_id)
    assert env.recipe(layer_id)["recipe"] == saved


def test_another_geometry_family_is_refused(env: Env) -> None:
    source = points(env)
    layer_id = env.make(source, [BUFFER])["layer_ids"][0]
    before = env.layer(layer_id)
    error = env.refused(env.job(source, [], layer_id=layer_id))
    assert error.startswith("The recipe makes points now, and this layer draws polygons.")
    assert env.layer(layer_id) == before


def test_a_field_the_layer_still_uses(env: Env) -> None:
    source = points(env)
    layer_id = env.make(source, [BUFFER])["layer_ids"][0]
    env.rule(layer_id, RULE)
    # The made layer's own rule is no obstacle while the field is there.
    env.make(source, [BUFFER], layer_id=layer_id)
    error = env.refused(
        env.job(source, [BUFFER, {"tool": "dissolve", "by": []}], layer_id=layer_id)
    )
    assert error.startswith('The recipe no longer makes "n", which this layer still uses')


def test_the_recipe_was_removed(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    source = points(env)
    layer_id = env.make(source, [])["layer_ids"][0]
    remove = "DELETE FROM karta.recipes WHERE layer_id = %s"
    before = env.layer(layer_id)
    during(monkeypatch, lambda: env.q(remove, layer_id))
    assert env.refused(env.job(source, [], layer_id=layer_id)) == recipe_run.NO_RECIPE
    assert env.refused(env.job(source, [], layer_id=layer_id)) == recipe_run.NO_RECIPE
    assert env.layer(layer_id) == before


def test_a_published_layer_is_built_again(env: Env) -> None:
    source = points(env)
    layer_id = env.make(source, [BUFFER])["layer_ids"][0]
    build_id = str(uuid.uuid4())
    env.q(
        "INSERT INTO karta.builds (id, layer_id, storage_key, size, format, min_zoom, max_zoom) "
        "VALUES (%s, %s, %s, 1, 'pmtiles', 0, 9)",
        build_id,
        layer_id,
        f"builds/{build_id}",
    )
    env.q(
        "UPDATE karta.layers SET mode = 'published', current_build_id = %s WHERE id = %s",
        build_id,
        layer_id,
    )
    env.enqueued.clear()
    result = env.make(source, [BUFFER], layer_id=layer_id)
    ((task, payload),) = env.enqueued
    assert (task, payload["job_id"]) == ("vector_tile_build", result["rebuild_job_id"])
    assert (env.layer(layer_id)["mode"], payload["max_zoom"]) == ("published", 9)


def test_two_runs_that_read_and_make_the_same_layers(env: Env) -> None:
    """Locks are taken in one order, so that neither waits for the other for ever."""
    source = points(env)
    first = env.make(source, [])["layer_ids"][0]
    second = env.make(first, [])["layer_ids"][0]
    jobs = []
    for _ in range(4):
        jobs += [env.job(source, [], layer_id=first), env.job(first, [], layer_id=second)]
    payloads = [RecipeRunJob.model_validate(env.row(j)["payload"]) for j in jobs]
    with ThreadPoolExecutor(3) as pool:
        for result in pool.map(lambda p: recipe_run.run(p, deps=env.deps()), payloads):
            assert result["step_counts"] == [3]


def test_the_worker_needs_no_more_rights(env: Env) -> None:
    """The runs above connect as karta_worker; this says so."""
    with env.db.connect() as conn:
        assert conn.execute("SELECT current_user AS u").fetchone() == {"u": "karta_worker"}
    assert make_conninfo(env.db.settings.url) != env.dsn


def test_a_row_rule_and_a_run_do_not_wait_for_each_other(
    env: Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The server holds the source, then stops the recipes made from it. A run that held the
    made layer or its recipe before its sources would be the other half of a deadlock."""
    source = points(env)
    layer_id = env.make(source, [BUFFER])["layer_ids"][0]
    team = env.team()
    locked = threading.Event()

    def rule() -> None:
        with env.connect() as conn, env.connect() as looking, conn.transaction():
            conn.execute("SELECT 1 FROM karta.layers WHERE id = %s FOR UPDATE", (source,))
            locked.set()
            until = time.monotonic() + 20
            while looking.execute(WAITS_FOR_SOURCE).fetchone() is None:
                assert time.monotonic() < until, "the run did not wait"
                time.sleep(0.02)
            # Neither is held by the run that waits.
            for held in (
                "SELECT 1 FROM karta.recipes WHERE layer_id = %s FOR UPDATE NOWAIT",
                "SELECT 1 FROM karta.layers WHERE id = %s FOR UPDATE NOWAIT",
            ):
                conn.execute(held, (layer_id,))
            conn.execute(
                "INSERT INTO karta.permissions (team_id, layer_id, action, row_filter) "
                "VALUES (%s, %s, 'read', %s::jsonb)",
                (team, source, json.dumps(RULE)),
            )
            conn.execute(
                "UPDATE karta.recipes SET stopped = 'row_rule' WHERE layer_id = %s", (layer_id,)
            )

    with ThreadPoolExecutor(1) as pool:
        rules: list[Any] = []
        during(monkeypatch, lambda: (rules.append(pool.submit(rule)), locked.wait(20)))
        error = env.refused(env.job(source, [BUFFER], layer_id=layer_id))
        rules[0].result(20)
    assert error == f"The source layer: {recipe_run.ROW_RULE}"
    assert env.recipe(layer_id)["stopped"] == "row_rule"


def test_neither_an_error_nor_a_result_tells_of_the_sources(env: Env) -> None:
    """Whoever sees the made layer reads its job, and may not see the other layer."""
    source = points(env, title="Secret places")
    other = env.source(
        [(box(-1, -1, 1, 1), "x")],
        "Polygon",
        {"hush": "text"},
        registered=True,
        title="Secret zones",
    )
    take = [{"field": "hush", "as": "zone"}]
    step = {"tool": "join", "layer": other, "relation": "within", "take": take}
    told = [json.dumps(env.make(source, [step]))]
    table = env.table(other)
    env.q(sql.SQL("REVOKE SELECT ON {} FROM karta_worker").format(table))
    told.append(env.refused(env.job(source, [step])))
    assert told[-1].startswith("Step 1 (join): ")
    env.q(sql.SQL("GRANT SELECT ON {} TO karta_worker").format(table))
    env.q(sql.SQL("ALTER TABLE {} RENAME COLUMN hush TO quiet").format(table))
    told.append(env.refused(env.job(source, [step])))
    assert told[-1].startswith("Step 1 (join): ")
    where = {**step, "where": {"attr": "hidden", "op": "is_null"}}
    env.q(sql.SQL("ALTER TABLE {} RENAME COLUMN quiet TO hush").format(table))
    told.append(env.refused(env.job(source, [where])))
    told.append(env.refused(env.job(source, [step]), max_features=0))
    env.rule(other, {"attr": "hush", "op": "is_null"})
    told.append(env.refused(env.job(source, [step])))
    names = ("Secret", "hush", "quiet", "hidden", source, other, env.layer(other)["source_table"])
    for text in told:
        assert not [n for n in names if n in text], text


# --- What one run may take ------------------------------------------------------------------


def test_a_table_is_stopped_while_it_grows(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    """A long text taken many times: a gigabyte from a hundred points, in one statement."""
    seen: list[int] = []
    size = recipe_run._size

    def looked(*args: Any) -> int:
        seen.append(size(*args))
        return seen[-1]

    monkeypatch.setattr(recipe_run, "_size", looked)
    monkeypatch.setattr(recipe_run, "WATCH_SECONDS", 0.02)
    places = env.source(["POINT(0 0)"] * 100, "Point")
    # Text that can't be made smaller.
    text = env.one("SELECT string_agg(md5(i::text), '') AS t FROM generate_series(1, 6400) i")["t"]
    notes = env.source([("POINT(0 0)", text)], "Point", {"note": "text"})
    take = [{"field": "note", "as": f"n{i}"} for i in range(50)]
    step = {"tool": "join", "layer": notes, "relation": "intersects", "take": take}
    for limits, message in (
        ({"max_bytes": 20_000_000}, recipe_run.too_large(20_000_000)),
        ({}, recipe_run.TOO_MUCH),
    ):
        seen.clear()
        job_id = env.job(places, [step], **limits)
        error = env.refused(job_id, max_bytes=30_000_000)
        assert error == f"Step 1 (join): {message}"
        assert max(seen) < 300_000_000
    # What is read is watched too, by the server's own limit.
    large = env.source([("POINT(0 0)", text)] * 100, "Point", {"note": "text"})
    away = {"tool": "filter", "where": {"attr": "note", "op": "eq", "value": "x"}}
    env.make(large, [away], max_bytes=1_000_000)
    error = env.refused(env.job(large, [away]), max_bytes=1_000_000)
    assert error == f"The source layer: {recipe_run.TOO_MUCH}"


def memory_limited(env: Env) -> bool:
    limits = env.one("SELECT pg_read_file('/proc/self/limits') AS t")["t"]
    (line,) = [i for i in limits.splitlines() if i.startswith("Max address space")]
    return "unlimited" not in line


def strips(env: Env, n: int = 1500) -> str:
    """Thin strips along and across: their union has a hole between any four."""
    along = [box(0, i / 1000, n / 1000, i / 1000 + 0.0005) for i in range(n)]
    across = [box(i / 1000, 0, i / 1000 + 0.0005, n / 1000) for i in range(n)]
    return env.source([*along, *across])


def test_shapes_that_take_all_memory_fail_alone(env: Env) -> None:
    """Without the limit of deploy/postgres/start.sh this kills PostgreSQL's process, and
    PostgreSQL restarts for everyone."""
    if not memory_limited(env):
        pytest.skip("start PostgreSQL with deploy/postgres/start.sh to run this")
    began = "SELECT pg_postmaster_start_time() AS t, (SELECT count(*) FROM pg_stat_activity) > 0"
    before, source = env.one(began), strips(env)
    error = env.refused(env.job(source, [{"tool": "dissolve", "by": []}]))
    assert error.startswith("Step 1 (dissolve): The shapes are too complex to merge")
    area = env.source([box(-1, -1, 2, 2)])
    error = env.refused(env.job(area, [{"tool": "erase", "layer": source}]))
    assert error.startswith("Step 1 (erase): The shapes are too complex to cut")
    # The connection of the tests is the one from before: nothing was restarted.
    assert env.one(began) == before


# --- Old tables ----------------------------------------------------------------------------


def retired(env: Env, layer_id: str) -> list[str]:
    rows = env.q(
        "SELECT table_name FROM karta.retired_tables WHERE layer_id = %s ORDER BY retired_at",
        layer_id,
    )
    return [r["table_name"] for r in rows]


def exists(env: Env, table: str) -> bool:
    query = "SELECT to_regclass(format('%%I.%%I', %s::text, %s::text)) IS NOT NULL AS found"
    return bool(env.one(query, env.schema, table)["found"])


def older(env: Env, table: str, minutes: int = 11) -> None:
    env.q(
        "UPDATE karta.retired_tables SET retired_at = now() - make_interval(mins => %s) "
        "WHERE table_name = %s",
        minutes,
        table,
    )


def test_a_run_drops_the_old_tables_of_its_layer(env: Env) -> None:
    source = points(env)
    layer_id = env.make(source, [])["layer_ids"][0]
    other_id = env.make(source, [])["layer_ids"][0]
    for i in (layer_id, layer_id, layer_id, other_id):
        env.make(source, [], layer_id=i)
    first, second, third = retired(env, layer_id)
    (others,) = retired(env, other_id)
    for table in (first, second, others):
        older(env, table)
    with env.connect() as conn, conn.transaction():
        # Somebody still reads the second: the run goes on, and a later one drops it.
        conn.execute(sql.SQL("SELECT 1 FROM {}").format(sql.Identifier(env.schema, second)))
        env.make(source, [], layer_id=layer_id)
    assert [exists(env, t) for t in (first, second, third, others)] == [False, True, True, True]
    assert retired(env, layer_id)[:2] == [second, third]


def test_cleanup_drops_the_old_tables_of_made_layers_sooner(env: Env) -> None:
    source = points(env)
    made, kept = (env.make(source, [])["layer_ids"][0] for _ in range(2))
    for i in (made, made, kept):
        env.make(source, [], layer_id=i)
    env.q("DELETE FROM karta.recipes WHERE layer_id = %s", kept)
    old, young = retired(env, made)
    (of_kept,) = retired(env, kept)
    older(env, old)
    older(env, of_kept)
    with env.db.connect() as conn:
        rows = conn.execute(
            RETIRED_SQL, {"schema": env.schema, "grace": 86400, "layers": [made, kept]}
        ).fetchall()
    assert [r["table_name"] for r in rows] == [old]
    assert drop_retired(env.db, old)
    assert not drop_retired(env.db, str(env.layer(made)["source_table"]))
    assert [exists(env, t) for t in (old, young, of_kept)] == [False, True, True]


# --- The rights of the recipe's owner ---------------------------------------------------------


def test_rights_lost_while_the_job_waited(env: Env) -> None:
    source, zone = points(env), env.source([box(-1, -1, 1, 1)])
    person, team = env.user("publisher"), env.team()
    env.join_team(team, person)
    for layer in (source, zone):
        env.give(team, layer, "read", "export")
    steps = [BUFFER, {"tool": "clip", "layer": zone}]
    layer_id = env.make(source, steps, owner_id=person)["layer_ids"][0]
    before = env.layer(layer_id)
    env.q("DELETE FROM karta.permissions WHERE layer_id = %s AND action = 'export'", zone)
    error = env.refused(env.job(source, steps, layer_id=layer_id, owner_id=person))
    assert error == f"Step 2 (clip): {recipe_run.NO_ACCESS}"
    assert env.recipe(layer_id)["stopped"] == "no_access"
    assert env.layer(layer_id) == before


def test_rights_lost_during_the_run(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    source, person, team = points(env), env.user("viewer"), env.team()
    env.join_team(team, person)
    env.give(team, source, "read", "export")
    during(
        monkeypatch,
        lambda: env.q("UPDATE karta.users SET status = 'disabled' WHERE id = %s", person),
    )
    error = env.refused(env.job(source, [], owner_id=person))
    assert error == f"The source layer: {recipe_run.NO_ACCESS}"
