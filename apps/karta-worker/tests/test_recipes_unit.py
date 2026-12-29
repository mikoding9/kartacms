"""Recipes without a database: their shape, their fields, and that nothing in them is SQL."""

from __future__ import annotations

import json
import shutil
import subprocess
import uuid
from pathlib import Path
from typing import Any

import pytest
from psycopg import sql

from karta_worker import loads
from karta_worker.recipes import Plan, RecipeError, Source, plan, read_recipe, read_sql, step_sql
from karta_worker.slots import heavy_slot_cost
from karta_worker.tasks import recipe_run

SCHEMAS = next(p for p in Path(__file__).resolve().parents if (p / "packages").is_dir())
FIXTURES = SCHEMAS / "packages/schemas/recipes/fixtures/recipes.json"
CHECK = SCHEMAS / "packages/schemas/typescript/src/recipe.ts"
if not FIXTURES.exists():  # the development container mounts only what the worker reads
    pytest.skip("the shared recipes are not here", allow_module_level=True)
SHARED = json.loads(FIXTURES.read_text(encoding="utf-8"))
IDS = {name: str(uuid.uuid5(uuid.NAMESPACE_URL, name)) for name in SHARED["layers"]}
SOURCES = {
    IDS[name]: Source(
        id=IDS[name],
        schema="public",
        table=name,
        geometry_column="shape",
        geometry_type=layer["geometry_type"],
        srid=3857,
        key=layer["key"],
        attributes=layer["attributes"],
    )
    for name, layer in SHARED["layers"].items()
}


def with_ids(value: Any) -> Any:
    if isinstance(value, dict):
        return {k: with_ids(v) for k, v in value.items()}
    if isinstance(value, list):
        return [with_ids(v) for v in value]
    if isinstance(value, str) and value.startswith("$"):
        return IDS[value[1:]]
    return value


def planned(recipe: Any) -> Plan:
    return plan(read_recipe(with_ids(recipe)), SOURCES)


@pytest.mark.parametrize("case", SHARED["cases"], ids=lambda c: c["name"])
def test_the_shared_cases(case: dict[str, Any]) -> None:
    if "refused" not in case:
        found = [
            {
                "geometryFamily": s.family,
                "fields": [{"name": f.name, "type": f.type} for f in s.fields],
            }
            for s in planned(case["recipe"]).stages
        ]
        assert found == case["steps"]
        return
    with pytest.raises(RecipeError) as refusal:
        planned(case["recipe"])
    message, step = str(refusal.value), case["refused"]
    if step is None:
        assert message.startswith("The recipe can't be read: ")
    else:
        assert refusal.value.step == step
        assert message.startswith(f"Step {step} ({case['recipe']['steps'][step - 1]['tool']}): ")


# The server's and the panel's check, on every case: what each step gives, or the first step
# with a problem (a recipe that can't be read has one of any kind).
_RUN_CHECK = """
import { readFileSync } from "node:fs";
const [check, fixtures] = process.argv.slice(1);
const { checkRecipe, geometryFamily } = await import(check);
const { layers, cases } = JSON.parse(readFileSync(fixtures, "utf8"));
const known = new Map(Object.entries(layers).map(([name, layer]) => ["$" + name, {
  geometryFamily: geometryFamily(layer.geometry_type), fields: layer.attributes }]));
console.log(JSON.stringify(cases.map(({ recipe }) => checkRecipe(recipe, known))));
"""


def test_the_server_agrees_on_the_shared_cases() -> None:
    node = shutil.which("node")
    if node is None or not CHECK.exists():
        pytest.skip("needs node and packages/schemas/typescript")
    ran = subprocess.run(  # noqa: S603 (our own script)
        [node, "--input-type=module", "-e", _RUN_CHECK, str(CHECK), str(FIXTURES)],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    if "ERR_UNKNOWN_FILE_EXTENSION" in ran.stderr:
        pytest.skip("this node can't run TypeScript")
    assert ran.returncode == 0, ran.stderr
    for case, found in zip(SHARED["cases"], json.loads(ran.stdout), strict=True):
        problems = found["problems"]
        if "refused" not in case:
            steps = [
                {**s, "geometryFamily": s["geometryFamily"] or "geometry"} for s in found["steps"]
            ]
            assert (case["name"], problems, steps) == (case["name"], [], case["steps"])
        else:
            assert problems, case["name"]
            if case["refused"] is not None:
                assert (case["name"], problems[0]["step"]) == (case["name"], case["refused"])


REFUSED = [c for c in SHARED["cases"] if c.get("refused")]


@pytest.mark.parametrize("case", REFUSED, ids=lambda c: c["name"])
def test_an_error_names_nothing_of_the_layers(case: dict[str, Any]) -> None:
    """Whoever sees the made layer reads it, and may not see the layers it is made from."""
    with pytest.raises(RecipeError) as refusal:
        planned(case["recipe"])
    names = {a["name"] for layer in SHARED["layers"].values() for a in layer["attributes"]}
    names -= {"fid", "geom"}  # the made layer's own
    said = str(refusal.value)
    # "name" is also a plain word in "the name of one that is already there".
    assert not [n for n in names - {"name"} if n in said.split() or f'"{n}"' in said], said
    assert '"name"' not in said
    assert not [i for i in IDS.values() if i in said]


def test_names_and_values_are_quoted() -> None:
    (case,) = [c for c in SHARED["cases"] if c["name"].startswith("names with quotes")]
    stages = planned(case["recipe"]).stages
    table = sql.Identifier("karta_data", "t")
    source = read_sql(stages[0], 10).as_string(None)
    assert 't."a ""b""; drop table x --" AS "c2"' in source
    rule = step_sql(stages[0], stages[1], table, None).as_string(None)
    assert "'''; --'" in rule
    # Only our own column names are left after the source.
    assert "drop table" not in step_sql(stages[1], stages[2], table, None).as_string(None)


def test_at_most_ten_layers() -> None:
    steps = [{"tool": "clip", "layer": str(uuid.uuid4())} for _ in range(10)]
    recipe = {"version": 1, "source": str(uuid.uuid4()), "steps": steps}
    with pytest.raises(RecipeError, match="at most 10 layers"):
        read_recipe(recipe)
    steps[0]["layer"] = recipe["source"]
    assert len(read_recipe(recipe).layers()) == 10


@pytest.mark.parametrize(
    ("read", "name", "least"),
    [
        (recipe_run.max_features_from_env, recipe_run.MAX_FEATURES_ENV, 1),
        (recipe_run.timeout_from_env, recipe_run.TIMEOUT_ENV, 60),
    ],
)
def test_settings(read: Any, name: str, least: int) -> None:
    assert read({}) == read({name: " "}) in (1_000_000, 3600)
    assert read({name: str(least)}) == least
    for wrong in ("0", "-1", "two", "1.5", "٣", str(least - 1)):
        with pytest.raises(ValueError, match=name):
            read({name: wrong})


def test_it_is_a_load_and_heavy(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (loads.ENV, "KARTA_WORKER_SLOTS", recipe_run.TIMEOUT_ENV):
        monkeypatch.delenv(name, raising=False)

    class FakeHatchet:
        options: dict[str, Any]

        def task(self, **options: Any) -> Any:
            self.options = options
            return lambda fn: fn

    hatchet = FakeHatchet()
    recipe_run.register(hatchet)  # type: ignore[arg-type]
    assert hatchet.options["concurrency"] == loads.per_person()
    assert hatchet.options["slot_cost"] == heavy_slot_cost()
    assert hatchet.options["execution_timeout"].total_seconds() == 3600
