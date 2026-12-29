"""Recipes without a database: their shape, their fields, and that nothing in them is SQL."""

from __future__ import annotations

import json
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
SHARED = json.loads(
    (SCHEMAS / "packages/schemas/recipes/fixtures/recipes.json").read_text(encoding="utf-8")
)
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
    elif step == 0:
        assert message.startswith("The source layer has ")
    else:
        assert refusal.value.step == step
        assert message.startswith(f"Step {step} ({case['recipe']['steps'][step - 1]['tool']}): ")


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
