"""Finding and renaming fields in styles and rules (karta_worker/field_names.py, D-178)."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

import pytest

from karta_worker import field_names as fn

FIXTURES = Path(__file__).resolve().parents[3] / "packages/schemas/rules/fixtures/style_fields.json"
if not FIXTURES.exists():  # the dev worker container mounts the worker's sources only
    pytest.skip("the shared fixtures are not mounted here", allow_module_level=True)
DATA = json.loads(FIXTURES.read_text(encoding="utf-8"))
CASES = [pytest.param(case, id=case["name"]) for case in DATA["cases"]]


@pytest.mark.parametrize("case", CASES)
def test_style_columns(case: dict[str, Any]) -> None:
    assert fn.style_columns(case["spec"]) == set(case["columns"])


@pytest.mark.parametrize("case", CASES)
def test_rename_in_style(case: dict[str, Any]) -> None:
    before = copy.deepcopy(case["spec"])
    renamed = fn.rename_in_style(case["spec"], DATA["from"], DATA["to"])
    assert renamed == case["renamed"]
    assert case["spec"] == before  # a copy
    assert fn.rename_in_style(renamed, DATA["to"], DATA["from"]) == case["spec"]
    # Another field's rename changes nothing.
    assert fn.rename_in_style(case["spec"], "other", "x") == case["spec"]


@pytest.mark.parametrize("spec", [None, [], "x", {"layers": None}, {"layers": [None, 3, {}]}])
def test_odd_styles_pass_through(spec: Any) -> None:
    assert fn.map_style(spec, str.upper) == spec
    assert fn.style_columns(spec) == set()


def test_keys_of_the_style_form_that_name_a_field() -> None:
    """D-229: as isEditorAttributeKey in the server's registry/columns.ts."""
    for key in ("attribute", "attr", "sortAttribute", "heightAttribute"):
        assert fn.is_editor_attribute_key(key), key
    for key in ("attributes", "attribution", "name", "value", "values", "font", "id"):
        assert not fn.is_editor_attribute_key(key), key


def test_rename_in_every_drawing() -> None:
    def drawing(field: str, other: str) -> dict[str, Any]:
        return {
            "id": "main",
            "name": "a",
            "label": {"attribute": field, "font": "a"},
            "size": {"attribute": other},
            "filter": {
                "all": [
                    {"attr": field, "op": "eq", "value": "a"},
                    {"not": {"attr": other, "op": "in", "values": ["a"]}},
                ]
            },
        }

    def spec(field: str) -> dict[str, Any]:
        drawings = [drawing(field, "b"), drawing("c", field)]
        return {"layers": [], "metadata": {"karta:editor": {"version": 2, "drawings": drawings}}}

    assert fn.style_columns(spec("a")) == {"a", "b", "c"}
    assert fn.rename_in_style(spec("a"), "a", "z") == spec("z")
    # A name or a value that reads like the field is no field.
    assert fn.rename_in_style(spec("x"), "a", "z") == spec("x")


def test_rename_in_rule() -> None:
    def rule(name: str) -> dict[str, Any]:
        return {
            "all": [
                {"attr": name, "op": "eq", "value": "a"},
                {"not": {"any": [{"attr": name, "op": "in", "values": ["a", "attr"]}]}},
                {"attr": "b", "op": "contains", "value": "a"},
                {"op": "intersects", "geometry": {"type": "Polygon", "coordinates": [[[0, 0]]]}},
            ]
        }

    assert fn.rename_in_rule(rule("a"), "a", "c") == rule("c")
    assert fn.rename_in_rule(rule("a"), "x", "c") == rule("a")
    assert fn.rule_attributes(rule("a")) == {"a", "b"}


def test_rename_leaves_a_charts_own_colours() -> None:
    """They are of values, which may read like the field (D-233)."""

    def design(field: str) -> dict[str, Any]:
        colors = [{"value": "a", "color": "#112233"}, {"value": None, "color": "#445566"}]
        chart = {"id": "c", "type": "chart", "form": "bars", "layer": "l", "field": field}
        blocks = [{**chart, "color": "#778899", "colors": colors}]
        return {"version": 1, "panels": [{"id": "p", "place": "left", "blocks": blocks}]}

    assert fn.rename_in_design(design("a"), "l", "a", "z") == design("z")


def test_no_column_is_listed_twice() -> None:
    assert not fn.FIELD_COLUMNS.keys() & fn.OTHER_COLUMNS.keys()
