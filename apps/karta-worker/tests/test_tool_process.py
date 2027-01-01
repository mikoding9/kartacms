"""The process description of a custom tool, and the manifest in it."""

from __future__ import annotations

import copy
import importlib.util
import json
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest
from test_tool_manifest import MANIFEST, MANIFESTS, changed

from karta_worker.tool_manifest import Wrong, check_manifest, check_params
from karta_worker.tool_process import manifest_of

ROOT = Path(__file__).resolve().parents[3]
PROCESS = json.loads((ROOT / "packages/schemas/tools/fixtures/process.json").read_text())


def karta_tool() -> ModuleType:
    spec = importlib.util.spec_from_file_location("karta_tool", ROOT / "tools/karta_tool.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


TOOL = karta_tool()


def test_the_manifest_of_the_fixture() -> None:
    assert manifest_of(PROCESS) == MANIFEST


@pytest.mark.parametrize(
    "case", [one for one in MANIFESTS["cases"] if one["valid"]], ids=lambda case: case["name"]
)
def test_there_and_back(case: dict[str, Any]) -> None:
    """A manifest is the same after the way through a process description."""
    manifest = changed(case)
    found = manifest_of(json.loads(json.dumps(TOOL.describe(manifest))))
    check_manifest(found)
    assert TOOL.describe(found) == TOOL.describe(manifest)
    properties = manifest["params"]["properties"]
    params = {name: "a" for name in ("label", "field") if name in properties}
    assert check_params(found, params) == check_params(manifest, params)


def test_exclusive_limits() -> None:
    process = copy.deepcopy(PROCESS)
    share = process["inputs"]["share"]
    assert share["schema"]["exclusiveMinimum"] is True
    share["schema"] = {
        "type": "array",
        "maxItems": 3,
        "items": {"type": "number", "minimum": 0, "exclusiveMinimum": False, "maximum": 1},
    }
    items = manifest_of(process)["params"]["properties"]["share"]["items"]
    assert items == {"type": "number", "minimum": 0, "maximum": 1}


def test_the_source_comes_first_and_words_of_others_are_ignored() -> None:
    process = copy.deepcopy(PROCESS)
    process["inputs"] = dict(reversed(process["inputs"].items()))
    process["additionalParameters"]["parameters"].append({"name": "color", "value": "red"})
    process["keywords"] = ["energy"]
    found = manifest_of(process)
    assert [one["name"] for one in found["inputs"]] == ["areas", "grid"]
    check_manifest(found)


def put(path: str, value: Any) -> dict[str, Any]:
    process = copy.deepcopy(PROCESS)
    *steps, last = path.split("/")
    at = process
    for step in steps:
        at = at[step]
    at[last] = value
    return process


@pytest.mark.parametrize(
    "process",
    [
        None,
        [],
        {},
        MANIFEST,
        put("id", None),
        put("version", 2),
        put("title", ""),
        put("additionalParameters", {}),
        put("additionalParameters", []),
        put("additionalParameters/parameters", {}),
        put("additionalParameters/parameters", [7]),
        put("additionalParameters/parameters", [{"name": "karta-contract", "value": "1"}]),
        put(
            "additionalParameters/parameters",
            [
                {"name": "karta-contract", "value": ["2"]},
                {"name": "karta-source", "value": ["areas"]},
            ],
        ),
        put(
            "additionalParameters/parameters",
            [
                {"name": "karta-contract", "value": ["1"]},
                {"name": "karta-source", "value": ["label"]},
            ],
        ),
        put(
            "additionalParameters/parameters",
            [
                {"name": "karta-contract", "value": ["1"]},
                {"name": "karta-source", "value": ["grid"]},
            ],
        ),
        put(
            "additionalParameters/parameters",
            [
                {"name": "karta-contract", "value": []},
                {"name": "karta-source", "value": [["areas"]]},
            ],
        ),
        put(
            "additionalParameters/parameters",
            [
                {"name": "karta-contract", "value": [1]},
                {"name": "karta-source", "value": ["areas"]},
            ],
        ),
        put("jobControlOptions", ["sync-execute"]),
        put("jobControlOptions", 5),
        put("outputTransmission", ["value"]),
        put("inputs", []),
        put("inputs/label", 7),
        put("inputs/label/schema", None),
        put("inputs/label/schema", {"type": "object"}),
        put("inputs/label/schema", {"$ref": "http://example.org/"}),
        put("inputs/label/schema/pattern", "(a+)+$"),
        put("inputs/label/maxOccurs", "unbounded"),
        put("inputs/count/schema/items", 7),
        put("inputs/codes/schema/items", {"type": "array", "items": {"type": "array"}}),
        put("inputs/areas/schema/contentMediaType", "text/csv"),
        put("outputs", {}),
        put("outputs/report", None),
        put("outputs/result/schema/contentMediaType", "image/png"),
        put("outputs/result/additionalParameters", {}),
    ],
)
def test_descriptions_that_karta_cannot_use(process: Any) -> None:
    with pytest.raises(Wrong):
        check_manifest(manifest_of(process))
