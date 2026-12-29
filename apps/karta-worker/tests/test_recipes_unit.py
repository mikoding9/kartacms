"""Recipes without a database: their shape, their fields, and that nothing in them is SQL."""

from __future__ import annotations

import json
import uuid
from pathlib import Path
from typing import Any

import psycopg
import pytest
from psycopg import sql

from karta_worker import app, loads
from karta_worker.recipe_raster import edges, height_unit, max_pixels_from_env, slope_system
from karta_worker.recipes import (
    Plan,
    RasterLayer,
    RecipeError,
    Source,
    plan,
    read_recipe,
    read_sql,
    step_sql,
)
from karta_worker.slots import heavy_slot_cost
from karta_worker.tasks import recipe_run

SCHEMAS = next(p for p in Path(__file__).resolve().parents if (p / "packages").is_dir())
FIXTURES = SCHEMAS / "packages/schemas/recipes/fixtures/recipes.json"
if not FIXTURES.exists():  # a container that mounts only what the worker reads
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


# --- Rasters and custom tools (D-260, D-261) ---

MORE = json.loads(FIXTURES.with_name("raster_and_tools.json").read_text(encoding="utf-8"))


def test_the_shared_cases_have_names_of_their_own() -> None:
    assert len({c["name"] for c in MORE["cases"]}) == len(MORE["cases"])


@pytest.mark.parametrize("case", MORE["cases"], ids=lambda c: c["name"])
def test_the_shared_cases_with_rasters_and_tools(
    case: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    ids = {name: str(uuid.uuid5(uuid.NAMESPACE_URL, name)) for name in MORE["layers"]}
    monkeypatch.setattr(f"{__name__}.IDS", ids)
    recipe = read_recipe(with_ids(case["recipe"]))
    used = recipe.layers()
    pictures = [ids[n] for n, layer in MORE["layers"].items() if layer.get("refused")]
    names = [s["name"] for s in case["recipe"]["steps"] if s["tool"] == "custom"]
    if any(p in used for p in pictures) or any(n not in MORE["tools"] for n in names):
        # Refused by the run itself, before there is a plan (test_recipe_raster_integration.py).
        assert case["refused"] in (0, 1)
        return
    layers = {ids[n]: made_layer(ids[n], n, layer) for n, layer in MORE["layers"].items()}
    if "refused" in case:
        with pytest.raises(RecipeError) as refusal:
            plan(recipe, layers, MORE["tools"])
        assert (refusal.value.step or 0) == case["refused"]
        return
    assert case["steps"] == [
        {
            "kind": "raster" if s.family is None else "vector",
            "geometryFamily": s.family,
            "fields": [{"name": f.name, "type": f.type} for f in s.fields],
        }
        for s in plan(recipe, layers, MORE["tools"]).stages
    ]


def made_layer(layer_id: str, name: str, layer: dict[str, Any]) -> Source | RasterLayer:
    if layer["kind"] == "raster":
        return RasterLayer(layer_id, "k", "f.tif", 1, categorical=layer.get("categorical", False))
    return Source(
        id=layer_id,
        schema="public",
        table=name,
        geometry_column="shape",
        geometry_type=layer["geometry_type"],
        srid=3857,
        key="karta_fid",
        attributes=layer["attributes"],
    )


@pytest.mark.parametrize("which", ["first", "other"])
def test_names_that_differ_in_capitals_only(which: str) -> None:
    manifest = {
        "inputs": [
            {"name": "a", "kind": "vector"},
            {"name": "b", "kind": "vector", "required": False},
        ],
        "params": {"type": "object", "properties": {}},
        "output": {"geometry": "point", "fields": []},
    }
    ids = [str(uuid.uuid4()) for _ in range(2)]
    twice = {"Name": "text", "NAME": "text"}

    def layer(n: int, fields: dict[str, str]) -> Source:
        attributes = [{"name": k, "type": t} for k, t in fields.items()]
        made = {"kind": "vector", "geometry_type": "Point", "attributes": attributes}
        return made_layer(ids[n], f"t{n}", made)

    layers = {
        ids[0]: layer(0, twice if which == "first" else {"Name": "text"}),
        ids[1]: layer(1, twice if which == "other" else {"Name": "text"}),
    }
    step = {"tool": "custom", "name": "t", "inputs": {"b": ids[1]}, "params": {}}
    recipe = read_recipe({"version": 1, "source": ids[0], "steps": [step]})
    with pytest.raises(RecipeError) as refusal:
        plan(recipe, layers, {"t": manifest})
    assert refusal.value.step == 1
    assert "have the same name but for capitals" in str(refusal.value)
    assert 'ame"' not in str(refusal.value)


def test_every_layer_of_a_tool_counts() -> None:
    ids = [str(uuid.uuid4()) for _ in range(4)]
    recipe = {
        "version": 1,
        "source": ids[0],
        "steps": [
            {"tool": "zonal", "layer": ids[1], "measure": "value", "stats": [STAT]},
            {"tool": "custom", "name": "t", "inputs": {"a": ids[2], "b": ids[3]}, "params": {}},
        ],
    }
    assert read_recipe(recipe).layers() == ids


STAT = {"op": "mean", "as": "m"}


def test_levels_enclose_the_values() -> None:
    assert edges(10, 0, 25) == [0, 10, 20, 30]
    assert edges(10, 3, 20) == [0, 10, 20, 30]  # 20 itself lies in the last area
    assert edges(10, -5, -5) == [-10, 0]
    assert edges(0.1, 0.25, 0.35) == [0.2, 0.3, 0.4]
    assert len(edges(1, 0.5, 200.5)) == 202  # 200 levels are among the values
    with pytest.raises(RecipeError, match="gives 201 levels here, and at most 200"):
        edges(1, 0.5, 201.5)
    with pytest.raises(RecipeError, match="levels here"):
        edges(1e-300, 0, 8000)


def test_the_units_of_heights() -> None:
    assert (height_unit("m"), height_unit(" Metre "), height_unit("ft")) == (1, 1, 0.3048)
    assert height_unit("") is height_unit("degC") is None


def test_the_system_for_a_slope_is_centred() -> None:
    assert slope_system([10, 50, 12, 54]).startswith("+proj=laea +lat_0=52.000000 +lon_0=11.000000")


def test_the_most_pixels() -> None:
    assert max_pixels_from_env({}) > 1_000_000
    assert max_pixels_from_env({"KARTA_RECIPE_MAX_PIXELS": "5"}) == 5
    with pytest.raises(ValueError, match="KARTA_RECIPE_MAX_PIXELS"):
        max_pixels_from_env({"KARTA_RECIPE_MAX_PIXELS": "0"})


def test_the_worker_refuses_a_wrong_number_of_pixels(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("KARTA_RECIPE_MAX_PIXELS", "many")
    monkeypatch.setattr(app, "refuse_example_secrets", lambda: None)
    monkeypatch.delenv("HATCHET_CLIENT_TOKEN", raising=False)
    with pytest.raises(SystemExit, match="KARTA_RECIPE_MAX_PIXELS must be"):
        app.main([])


REFUSED = [c for c in SHARED["cases"] if c.get("refused")]


@pytest.mark.parametrize("case", REFUSED, ids=lambda c: c["name"])
def test_an_error_names_nothing_of_the_layers(case: dict[str, Any]) -> None:
    """Whoever sees the made layer reads it, and may not see the layers it is made from."""
    with pytest.raises(RecipeError) as refusal:
        planned(case["recipe"])
    names = {a["name"] for layer in SHARED["layers"].values() for a in layer["attributes"]}
    names -= {"karta_fid", "geom"}  # the made layer's own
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
        (recipe_run.max_bytes_from_env, recipe_run.MAX_BYTES_ENV, 1),
    ],
)
def test_settings(read: Any, name: str, least: int) -> None:
    assert read({}) == read({name: " "}) in (1_000_000, 900, 10 * 1024**3)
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
    assert hatchet.options["execution_timeout"].total_seconds() == 900


def test_no_memory_for_a_step_in_words_for_people() -> None:
    """GEOS says it so, when the database limits its processes."""
    stage = planned(
        {"version": 1, "source": "$districts", "steps": [{"tool": "dissolve", "by": []}]}
    ).stages[1]
    for failure in (
        psycopg.errors.InternalError_("lwgeom_unaryunion_prec: GEOS Error: std::bad_alloc"),
        psycopg.errors.OutOfMemory("out of memory"),
    ):
        with pytest.raises(RecipeError) as refusal, recipe_run._step(1, stage):
            raise failure
        assert str(refusal.value).startswith(
            "Step 1 (dissolve): The shapes are too complex to merge"
        )
