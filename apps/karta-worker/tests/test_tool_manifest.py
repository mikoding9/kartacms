"""The manifests and parameters of custom tools, against the fixtures both sides share."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

import pytest

from karta_worker.tool_client import ToolError
from karta_worker.tool_client import check_params as client_check_params
from karta_worker.tool_manifest import Wrong, check_manifest, check_params

FIXTURES = Path(__file__).resolve().parents[3] / "packages/schemas/tools/fixtures"
MANIFESTS = json.loads((FIXTURES / "manifests.json").read_text(encoding="utf-8"))
PARAMS = json.loads((FIXTURES / "params.json").read_text(encoding="utf-8"))
MANIFEST = MANIFESTS["manifest"]


def changed(case: dict[str, Any]) -> Any:
    manifest = copy.deepcopy(MANIFEST)

    def holder(path: str) -> tuple[Any, Any]:
        *steps, last = path.split("/")
        at = manifest
        for step in steps:
            at = at[int(step)] if isinstance(at, list) else at[step]
        return at, int(last) if isinstance(at, list) else last

    for path, value in case.get("set", {}).items():
        at, key = holder(path)
        at[key] = value
    for path in case.get("remove", []):
        at, key = holder(path)
        del at[key]
    return manifest


@pytest.mark.parametrize("case", MANIFESTS["cases"], ids=lambda case: case["name"])
def test_manifest(case: dict[str, Any]) -> None:
    if case["valid"]:
        check_manifest(changed(case))
    else:
        with pytest.raises(Wrong):
            check_manifest(changed(case))


def test_more_wrong_manifests() -> None:
    params = MANIFEST["params"]
    for manifest in (
        None,
        [],
        {**MANIFEST, "name": "echo\n"},
        {**MANIFEST, "title": float("nan")},
        {**MANIFEST, "title": None},
        {**MANIFEST, "output": {**MANIFEST["output"], "keepsFieldsOf": None}},
        {**MANIFEST, "params": {**params, "required": [["label"]]}},
        {**MANIFEST, "params": {**params, "properties": {"a": None}}},
        {**MANIFEST, "params": {**params, "properties": {"a": {"type": ["string"]}}}},
        {
            **MANIFEST,
            "params": {
                **params,
                "required": [],
                "properties": {"a": {"type": "string", "x-karta-field": None}},
            },
        },
        {
            **MANIFEST,
            "params": {
                **params,
                "required": [],
                "properties": {
                    "a": {"type": "string", "x-karta-field": {"input": "areas", "types": [[1]]}}
                },
            },
        },
    ):
        with pytest.raises(Wrong):
            check_manifest(manifest)
    # Every member is allowed, but not together.
    fields = [{"name": f"f{n}", "type": "text", "description": "é" * 2000} for n in range(40)]
    with pytest.raises(Wrong, match="64 KB"):
        check_manifest({**MANIFEST, "output": {"geometry": "point", "fields": fields}})


@pytest.mark.parametrize("case", PARAMS["cases"], ids=lambda case: case["name"])
def test_params(case: dict[str, Any]) -> None:
    if case["valid"]:
        found = check_params(MANIFEST, case["params"])
        assert found == case["becomes"]
        assert {n: type(v) for n, v in found.items()} == {
            n: type(v) for n, v in case["becomes"].items()
        }
    else:
        with pytest.raises(Wrong):
            check_params(MANIFEST, case["params"])
        with pytest.raises(ToolError) as error:
            client_check_params(MANIFEST, case["params"])
        assert error.value.stopped == "tool_changed"
