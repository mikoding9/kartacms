"""A stand-in for karta_worker.tool_client: a tool that is a function, without HTTP."""

from __future__ import annotations

import sys
import types
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest


@dataclass(frozen=True, slots=True)
class Tool:
    name: str
    url: str
    manifest: dict[str, Any]
    manifest_hash: str


@dataclass(frozen=True, slots=True)
class ToolReport:
    used: dict[str, Any]
    notes: list[str]


class ToolError(Exception):
    def __init__(self, message: str, *, stopped: str | None = None) -> None:
        super().__init__(message)
        self.stopped = stopped


def check_params(manifest: Mapping[str, Any], params: Mapping[str, Any]) -> dict[str, Any]:
    """Only what the shared cases need."""
    schema = manifest["params"]
    if missing := [n for n in schema.get("required", []) if n not in params]:
        raise ToolError(f"{missing[0]} is missing", stopped="tool_changed")
    for name, value in params.items():
        least = schema["properties"][name].get("exclusiveMinimum")
        if least is not None and value <= least:
            raise ToolError(f"{name} is too small", stopped="tool_changed")
    defaults = {n: p["default"] for n, p in schema["properties"].items() if "default" in p}
    return {**defaults, **params}


Work = Callable[[dict[str, Any], Mapping[str, Path], Path], ToolReport]


def install(
    monkeypatch: pytest.MonkeyPatch, manifests: Mapping[str, dict[str, Any]], work: Work
) -> None:
    """Tools with these manifests are there from now on; each run of one calls ``work``."""

    def current_tool(name: str, *, env: Any = None) -> Tool:
        if name not in manifests:
            raise ToolError(f'The tool "{name}" is not installed.', stopped="tool_gone")
        return Tool(name, "http://tool", manifests[name], "a1b2")

    def run_tool(
        tool: Tool, params: Any, inputs: Any, result: Path, *, progress: Any, **_: Any
    ) -> ToolReport:
        progress(0.5)
        return work(params, inputs, result)

    fake = types.ModuleType("karta_worker.tool_client")
    vars(fake).update(
        ToolError=ToolError,
        check_params=check_params,
        current_tool=current_tool,
        run_tool=run_tool,
        max_bytes_from_env=lambda env=None: 2 * 1024**3,
    )
    monkeypatch.setitem(sys.modules, "karta_worker.tool_client", fake)
