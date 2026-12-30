# SPDX-License-Identifier: MIT
#
# Copyright (c) 2026 Jatmiko Herjati and kartaCMS contributors
#
# Permission is hereby granted, free of charge, to any person obtaining a copy
# of this software and associated documentation files (the "Software"), to deal
# in the Software without restriction, including without limitation the rights
# to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
# copies of the Software, and to permit persons to whom the Software is
# furnished to do so, subject to the following conditions:
#
# The above copyright notice and this permission notice shall be included in all
# copies or substantial portions of the Software.
#
# THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
# IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
# FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
# AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
# LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
# OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
# SOFTWARE.
"""Makes a Python script a custom tool for kartaCMS. EXPERIMENTAL: it can change in any release.

Copy this file beside your script. It needs Python 3.11 or newer on Linux or macOS, and
nothing else::

    import karta_tool

    MANIFEST = {"contract": 1, "name": "my-tool", ...}

    def run(job: karta_tool.Job) -> None:
        # Read job.inputs["regions"] and job.params["limit"], write job.result.
        job.progress(0.5, "Half way")
        job.used["limit"] = job.params["limit"]
        job.note("Two regions are empty.")

    if __name__ == "__main__":
        karta_tool.serve(MANIFEST, run)

Then::

    python tool.py                  # answers karta-worker
    python tool.py run --input regions=a.gpkg --params p.json --out r.gpkg
    python tool.py check            # tests the manifest and the protocol

Each job runs in a process of its own: this script again. Cancelling kills it with every
program it started, and deletes its files.

Karta speaks to a tool with OGC API - Processes 1.0, and this file does the tool's part: it
offers the manifest as a process with two outputs, the layer (``result``) and what
``job.used`` and ``job.notes`` say (``report``). Files come by link, or inside the request.
``packages/schemas/tools/README.md`` describes both.

Settings, from the environment:

- ``KARTA_TOOL_HOST`` (127.0.0.1; 0.0.0.0 in a container) and ``KARTA_TOOL_PORT`` (8080)
- ``KARTA_TOOL_RUNS`` (1): how many runs may exist at once, each with its files
- ``KARTA_TOOL_MAX_BYTES`` (2 GiB): the largest input or result
- ``KARTA_TOOL_IDLE_SECONDS`` (600): a run nobody asks about for so long is deleted
- ``KARTA_TOOL_IMAGE``: the image this runs from, shown with the layers it makes
"""

from __future__ import annotations

import argparse
import base64
import binascii
import contextlib
import fcntl
import http.client
import ipaddress
import json
import math
import os
import re
import secrets
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from collections.abc import Callable
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, BinaryIO
from urllib.parse import urlsplit

__all__ = [
    "Job",
    "ToolError",
    "Wrong",
    "check_manifest",
    "check_params",
    "check_result",
    "describe",
    "serve",
]

CONTRACT = 1
MANIFEST_BYTES = 64 * 1024
REQUEST_BYTES = 4 * 1024 * 1024
"""With small files inside it. A larger file comes by link."""
PARAMETER_BYTES = 64 * 1024
USED_BYTES = 8 * 1024
MESSAGE_LENGTH = 500
NOTES = 5
CONNECTIONS = 32
CHUNK = 1024 * 1024
FETCH_SECONDS = 30.0
"""Without a byte of a file that comes by link."""
TRIES = 3
FIELD_TYPES = ("text", "integer", "number", "boolean", "date", "timestamp")
GEOMETRIES = ("point", "line", "polygon")


class ToolError(Exception):
    """Fails the run with this message, for the person who started it."""


class Wrong(ValueError):
    """What is wrong with a manifest, with parameters or with a result."""


class Job:
    """One run, as the tool's own code sees it."""

    def __init__(
        self,
        inputs: dict[str, Path],
        params: dict[str, Any],
        folder: Path,
        result: Path,
        report: Callable[[dict[str, Any]], None],
    ) -> None:
        self.inputs = inputs
        """The files by input name. An optional input that wasn't given isn't in it."""
        self.params = params
        """The parameters, checked against the manifest, with its defaults."""
        self.folder = folder
        """An empty folder for files in the making, deleted after the run."""
        self.result = result
        """Where the result goes: a GeoPackage with one layer, in WGS 84."""
        self.used: dict[str, Any] = {}
        """The values the tool worked with, defaults it chose itself above all."""
        self.notes: list[str] = []
        self._report = report

    def progress(self, fraction: float, message: str = "") -> None:
        """How far the run is, from 0 to 1, and what it does now."""
        fraction = min(max(float(fraction), 0.0), 1.0) if math.isfinite(fraction) else 0.0
        self._report({"progress": fraction, "message": message[:MESSAGE_LENGTH]})

    def note(self, text: str) -> None:
        """Something to know about this result. At most five are shown."""
        self.notes.append(text[:MESSAGE_LENGTH])


# --- The manifest, the parameters and the result ------------------------------------------

_TOOL_NAME = re.compile(r"[a-z][a-z0-9-]{0,62}")
_NAME = re.compile(r"[a-z][a-z0-9_]{0,62}")
_TEXTS = {"title": 200, "description": 2000}


def _members(value: Any, where: str, required: tuple[str, ...], optional: tuple[str, ...]) -> dict:
    if not isinstance(value, dict):
        raise Wrong(f"{where} must be an object")
    for name in required:
        if name not in value:
            raise Wrong(f"{where} has no {name}")
    for name in value:
        if name not in required and name not in optional:
            raise Wrong(f"{where} has {str(name)[:80]!r}, which this contract doesn't know")
    for name, longest in _TEXTS.items():
        if name in value:
            _text(value[name], f"{where}.{name}", 1 if name == "title" else 0, longest)
    return value


def _text(value: Any, where: str, shortest: int, longest: int) -> str:
    if not isinstance(value, str) or not shortest <= len(value) <= longest:
        raise Wrong(f"{where} must be a text of {shortest} to {longest} characters")
    return value


def _name(value: Any, where: str, pattern: re.Pattern[str] = _NAME) -> str:
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise Wrong(f"{where} must be a name in lower case, a letter first, up to 63 characters")
    return value


def _one_of(value: Any, where: str, choices: tuple[str, ...]) -> str:
    if not isinstance(value, str) or value not in choices:
        raise Wrong(f"{where} must be one of {', '.join(choices)}")
    return value


def _list(value: Any, where: str, shortest: int, longest: int) -> list:
    if not isinstance(value, list) or not shortest <= len(value) <= longest:
        raise Wrong(f"{where} must be a list of {shortest} to {longest}")
    return value


def _is_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return False
    return isinstance(value, int) or math.isfinite(value)


def _is_integer(value: Any) -> bool:
    return _is_number(value) and (isinstance(value, int) or value.is_integer())


def _distinct(values: list) -> bool:
    """1 and 1.0 are the same value, 1 and true are not."""
    return len({(isinstance(value, bool), value) for value in values}) == len(values)


def check_manifest(manifest: Any) -> None:
    """Raises :class:`Wrong` where the manifest breaks the contract."""
    try:
        size = len(json.dumps(manifest, allow_nan=False, ensure_ascii=False).encode())
    except (TypeError, ValueError, RecursionError) as error:
        raise Wrong(f"the manifest isn't JSON: {error}") from None
    if size > MANIFEST_BYTES:
        raise Wrong("the manifest is over 64 KB")
    _members(
        manifest,
        "the manifest",
        ("contract", "name", "version", "title", "inputs", "params", "output"),
        ("image", "description"),
    )
    if not _is_number(manifest["contract"]) or manifest["contract"] != CONTRACT:
        raise Wrong(f"contract must be {CONTRACT}")
    _name(manifest["name"], "name", _TOOL_NAME)
    _text(manifest["version"], "version", 1, 64)
    if "image" in manifest:
        _text(manifest["image"], "image", 1, 512)
    inputs = _check_inputs(manifest["inputs"])
    _check_params_schema(manifest["params"], inputs)
    _check_output(manifest["output"], inputs)


def _check_inputs(value: Any) -> dict[str, dict]:
    inputs: dict[str, dict] = {}
    for index, entry in enumerate(_list(value, "inputs", 1, 10)):
        where = f"inputs[{index}]"
        _members(
            entry,
            where,
            ("name", "kind"),
            ("geometry", "title", "description", "required", "whenAbsent"),
        )
        name = _name(entry["name"], f"{where}.name")
        if name in inputs:
            raise Wrong(f"two inputs have the name {name}")
        _one_of(entry["kind"], f"{where}.kind", ("vector", "raster"))
        if not isinstance(entry.get("required", True), bool):
            raise Wrong(f"{where}.required must be true or false")
        if "geometry" in entry:
            _one_of(entry["geometry"], f"{where}.geometry", GEOMETRIES)
            if entry["kind"] != "vector":
                raise Wrong(f"{where} is a raster and can't have a geometry")
        if "whenAbsent" in entry:
            _text(entry["whenAbsent"], f"{where}.whenAbsent", 1, 500)
            if entry.get("required", True):
                raise Wrong(f"{where} is required, so whenAbsent makes no sense")
        inputs[name] = entry
    first = value[0]
    if first["kind"] != "vector" or not first.get("required", True):
        raise Wrong("the first input is the recipe's result so far: it must be vector and required")
    return inputs


def _vector_input(name: Any, where: str, inputs: dict[str, dict]) -> dict:
    if not isinstance(name, str) or name not in inputs or inputs[name]["kind"] != "vector":
        raise Wrong(f"{where} must name a vector input")
    return inputs[name]


def _check_params_schema(schema: Any, inputs: dict[str, dict]) -> None:
    _members(schema, "params", ("type", "additionalProperties", "properties"), ("required",))
    if schema["type"] != "object" or schema["additionalProperties"] is not False:
        raise Wrong("params must have type object and additionalProperties false")
    properties = schema["properties"]
    if not isinstance(properties, dict) or len(properties) > 50:
        raise Wrong("params.properties must be an object of at most 50 parameters")
    required = _list(schema.get("required", []), "params.required", 0, 50)
    for name in required:
        if not isinstance(name, str) or name not in properties:
            raise Wrong("params.required names a parameter that doesn't exist")
    if not _distinct(required):
        raise Wrong("params.required names a parameter twice")
    for name, one in properties.items():
        where = f"params.properties.{_name(name, 'a parameter')}"
        if name in inputs:
            raise Wrong(f"{where} has the name of an input")
        _check_param(one, where, inputs)
        field = one.get("x-karta-field") or one.get("items", {}).get("x-karta-field")
        if field and name in required and not inputs[field["input"]].get("required", True):
            raise Wrong(f"{where} is required, but its input {field['input']} is not")


def _check_param(schema: Any, where: str, inputs: dict[str, dict], in_list: bool = False) -> None:
    kind = schema.get("type") if isinstance(schema, dict) else None
    texts = ("title", "description", "default")
    if kind == "array" and not in_list:
        _members(schema, where, ("type", "items", "maxItems"), (*texts, "minItems", "uniqueItems"))
        for name, least in (("minItems", 0), ("maxItems", 1)):
            limit = schema.get(name, least)
            if not _is_integer(limit) or not least <= limit <= 1000:
                raise Wrong(f"{where}.{name} must be a whole number of {least} to 1000")
        if not isinstance(schema.get("uniqueItems", False), bool):
            raise Wrong(f"{where}.uniqueItems must be true or false")
        _check_param(schema["items"], f"{where}.items", inputs, in_list=True)
    elif kind == "string":
        _members(schema, where, ("type",), (*texts, "enum", "minLength", "maxLength", _FIELD))
        for name in ("minLength", "maxLength"):
            limit = schema.get(name, 0)
            if not _is_integer(limit) or not 0 <= limit <= 1000:
                raise Wrong(f"{where}.{name} must be a whole number of 0 to 1000")
        if _FIELD in schema:
            field = _members(schema[_FIELD], f"{where}.{_FIELD}", ("input",), ("types",))
            _vector_input(field["input"], f"{where}.{_FIELD}.input", inputs)
            if "types" in field:
                types = _list(field["types"], f"{where}.{_FIELD}.types", 1, len(FIELD_TYPES))
                for one in types:
                    _one_of(one, f"{where}.{_FIELD}.types", FIELD_TYPES)
                if not _distinct(types):
                    raise Wrong(f"{where}.{_FIELD}.types has a type twice")
    elif kind in ("integer", "number"):
        _members(schema, where, ("type",), (*texts, "enum", *_LIMITS))
        for name in _LIMITS:
            if name in schema and not _is_number(schema[name]):
                raise Wrong(f"{where}.{name} must be a number")
    elif kind == "boolean":
        _members(schema, where, ("type",), texts)
    else:
        kinds = "string, integer, number or boolean" + ("" if in_list else ", or a list of them")
        raise Wrong(f"{where}.type must be {kinds}")
    if "enum" in schema:
        for one in _list(schema["enum"], f"{where}.enum", 1, 100):
            if kind == "string":
                _text(one, f"{where}.enum", 0, 200)
            _check_value(one, {**schema, "enum": [one]}, f"{where}.enum")
        if not _distinct(schema["enum"]):
            raise Wrong(f"{where}.enum has a value twice")
    if "default" in schema:
        if kind == "string":
            _text(schema["default"], f"{where}.default", 0, 1000)
        _check_value(schema["default"], schema, f"{where}.default")


_FIELD = "x-karta-field"
_LIMITS: dict[str, tuple[Callable[[Any, Any], bool], str]] = {
    "minimum": (lambda value, limit: value >= limit, "at least"),
    "maximum": (lambda value, limit: value <= limit, "at most"),
    "exclusiveMinimum": (lambda value, limit: value > limit, "more than"),
    "exclusiveMaximum": (lambda value, limit: value < limit, "less than"),
}


def _check_output(value: Any, inputs: dict[str, dict]) -> None:
    _members(value, "output", ("geometry", "fields"), ("keepsFieldsOf",))
    _one_of(value["geometry"], "output.geometry", GEOMETRIES)
    if "keepsFieldsOf" in value:
        _vector_input(value["keepsFieldsOf"], "output.keepsFieldsOf", inputs)
    names = []
    for index, field in enumerate(_list(value["fields"], "output.fields", 0, 100)):
        where = f"output.fields[{index}]"
        _members(field, where, ("name", "type"), ("title", "description"))
        names.append(_name(field["name"], f"{where}.name"))
        _one_of(field["type"], f"{where}.type", FIELD_TYPES)
    if not _distinct(names):
        raise Wrong("output.fields has a name twice")


def _check_value(value: Any, schema: dict, where: str) -> Any:
    """The value as the tool gets it: 5.0 for an integer is 5."""
    kind = schema["type"]
    if kind == "array":
        if not isinstance(value, list):
            raise Wrong(f"{where} must be a list")
        if not schema.get("minItems", 0) <= len(value) <= schema["maxItems"]:
            raise Wrong(
                f"{where} must have {schema.get('minItems', 0)} to {schema['maxItems']} values"
            )
        items = [_check_value(one, schema["items"], f"a value of {where}") for one in value]
        if schema.get("uniqueItems") and not _distinct(items):
            raise Wrong(f"{where} has a value twice")
        return items
    if kind == "boolean":
        if not isinstance(value, bool):
            raise Wrong(f"{where} must be true or false")
        return value
    if kind == "string":
        longest = schema.get("maxLength", 1000)
        _text(value, where, int(schema.get("minLength", 0)), int(longest))
    else:
        if not (_is_integer if kind == "integer" else _is_number)(value):
            raise Wrong(f"{where} must be a {'whole ' if kind == 'integer' else ''}number")
        for name, (fits, words) in _LIMITS.items():
            if name in schema and not fits(value, schema[name]):
                raise Wrong(f"{where} must be {words} {schema[name]}")
        if kind == "integer":
            value = int(value)
    if "enum" in schema and value not in schema["enum"]:
        raise Wrong(f"{where} must be one of {', '.join(map(str, schema['enum']))}")
    return value


def check_params(manifest: dict, params: Any) -> dict[str, Any]:
    """The parameters with the manifest's defaults, or :class:`Wrong`."""
    schema = manifest["params"]
    if not isinstance(params, dict):
        raise Wrong("params must be an object")
    for name in params:
        if name not in schema["properties"]:
            raise Wrong(f"there is no parameter {str(name)[:80]!r}")
    for name in schema.get("required", []):
        if name not in params:
            raise Wrong(f"the parameter {name} is missing")
    checked = {}
    for name, one in schema["properties"].items():
        if name in params:
            checked[name] = _check_value(params[name], one, name)
        elif "default" in one:
            checked[name] = _check_value(one["default"], one, name)
    return checked


def _check_input_names(manifest: dict, names: Any) -> list[str]:
    known = {entry["name"]: entry.get("required", True) for entry in manifest["inputs"]}
    if not isinstance(names, list) or not all(isinstance(name, str) for name in names):
        raise Wrong("inputs must be a list of names")
    for name in names:
        if name not in known:
            raise Wrong(f"there is no input {name[:80]!r}")
    if len(set(names)) != len(names):
        raise Wrong("inputs has a name twice")
    for name, required in known.items():
        if required and name not in names:
            raise Wrong(f"the input {name} is missing")
    return names


_COLUMN_TYPES = {
    "text": ("TEXT",),
    "integer": ("INTEGER", "INT", "MEDIUMINT", "SMALLINT", "TINYINT"),
    "number": ("REAL", "DOUBLE", "FLOAT"),
    "boolean": ("BOOLEAN",),
    "date": ("DATE",),
    "timestamp": ("DATETIME",),
}


def _columns(path: Path) -> list[tuple[str, bool]]:
    """The columns of a GeoPackage's first layer, and whether each has the rows' numbers."""
    with contextlib.closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as db:
        layer = db.execute("SELECT table_name FROM gpkg_geometry_columns").fetchone()
        if layer is None:
            raise ValueError("no layer")
        found = db.execute("SELECT name, pk FROM pragma_table_info(?)", layer).fetchall()
    return [(name, bool(key)) for name, key in found]


def check_result(manifest: dict, path: Path, kept: Path | None = None) -> None:
    """Raises :class:`Wrong` where the result isn't what the manifest says. Karta checks more.
    ``kept`` is the input whose fields the result should have."""
    if not path.is_file():
        raise Wrong("the tool wrote no result")
    output = manifest["output"]
    try:
        with contextlib.closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as db:
            layers = db.execute(
                "SELECT c.table_name, g.geometry_type_name, s.organization_coordsys_id"
                " FROM gpkg_contents c JOIN gpkg_geometry_columns g USING (table_name)"
                " JOIN gpkg_spatial_ref_sys s ON s.srs_id = g.srs_id"
                " WHERE c.data_type = 'features'"
            ).fetchall()
            if len(layers) != 1:
                raise Wrong(f"the result has {len(layers)} layers, not one")
            table, geometry, system = layers[0]
            columns = {
                name.lower(): kind.upper().split("(")[0]
                for name, kind in db.execute("SELECT name, type FROM pragma_table_info(?)", [table])
            }
    except sqlite3.Error as error:
        raise Wrong(f"the result isn't a GeoPackage: {error}") from None
    if output["geometry"].upper() not in geometry.upper() and geometry.upper() != "GEOMETRY":
        raise Wrong(f"the result has the geometry {geometry}, not {output['geometry']}")
    if system != 4326:
        raise Wrong(f"the result is in EPSG:{system}, not in WGS 84 (EPSG:4326)")
    for field in output["fields"]:
        found = columns.get(field["name"])
        if found is None:
            raise Wrong(f"the result has no field {field['name']}")
        if found not in _COLUMN_TYPES[field["type"]]:
            raise Wrong(f"the field {field['name']} is {found}, not {field['type']}")
    if kept is None:
        return
    try:
        fields = {name.lower() for name, key in _columns(kept) if not key}
    except (sqlite3.Error, ValueError):
        return  # an input that no GeoPackage is: for the tool to say
    for name, key in _columns(path):
        if key and name.lower() in fields:
            raise Wrong(
                f"the field {name} became the numbers of the rows: make the layer with the"
                " option FID=karta_fid"
            )


def _check_reported(used: Any, notes: Any) -> None:
    def scalar(value: Any) -> bool:
        return value is None or isinstance(value, bool | str) or _is_number(value)

    if not isinstance(used, dict) or not all(
        isinstance(name, str)
        and (scalar(value) or (isinstance(value, list) and all(map(scalar, value))))
        for name, value in used.items()
    ):
        raise Wrong("job.used must be flat: texts, numbers, true, false, None, and lists of them")
    if len(json.dumps(used, ensure_ascii=False).encode()) > USED_BYTES:
        raise Wrong("job.used is over 8 KB")
    if len(notes) > NOTES:
        raise Wrong(f"there are more than {NOTES} notes")


# --- The manifest as a process of OGC API - Processes -------------------------------------

GEOPACKAGE = "application/geopackage+sqlite3"
GEOTIFF = "image/tiff; application=geotiff"
_OUTPUTS = {"result": GEOPACKAGE, "report": "application/json"}


def _described(one: dict, extras: dict[str, list], **members: Any) -> dict[str, Any]:
    """With what only Karta needs in the place that the standard has for additions."""
    texts = {name: one[name] for name in _TEXTS if name in one}
    parameters = [{"name": name, "value": value} for name, value in extras.items()]
    more = {"additionalParameters": {"parameters": parameters}} if parameters else {}
    return {**texts, **members, **more}


def _file_schema(media_type: str) -> dict[str, str]:
    return {"type": "string", "contentEncoding": "base64", "contentMediaType": media_type}


def _value_schema(schema: dict) -> dict[str, Any]:
    """As the standard's schemas have it: an exclusive limit is a limit and a yes."""
    found = {name: value for name, value in schema.items() if name != _FIELD}
    for limit, exclusive, stricter in (
        ("minimum", "exclusiveMinimum", max),
        ("maximum", "exclusiveMaximum", min),
    ):
        if exclusive in found:
            value = found.pop(exclusive)
            if limit not in found or stricter(value, found[limit]) == value:
                found |= {limit: value, exclusive: True}
    if "items" in found:
        found["items"] = _value_schema(found["items"])
    return found


def describe(manifest: dict) -> dict[str, Any]:
    """The process description. karta-worker reads the manifest out of it again."""
    inputs = {}
    for entry in manifest["inputs"]:
        extras = {
            f"karta-{name}": [entry[member]]
            for name, member in (("geometry", "geometry"), ("when-absent", "whenAbsent"))
            if member in entry
        }
        inputs[entry["name"]] = _described(
            entry,
            extras,
            minOccurs=int(entry.get("required", True)),
            maxOccurs=1,
            schema=_file_schema(GEOTIFF if entry["kind"] == "raster" else GEOPACKAGE),
        )
    for name, one in manifest["params"]["properties"].items():
        field = one.get(_FIELD) or one.get("items", {}).get(_FIELD)
        inputs[name] = _described(
            one,
            {"karta-field": [field]} if field else {},
            minOccurs=int(name in manifest["params"].get("required", [])),
            maxOccurs=1,
            schema=_value_schema({key: one[key] for key in one if key not in _TEXTS}),
        )
    output = manifest["output"]
    layer = {"karta-geometry": [output["geometry"]], "karta-fields": output["fields"]}
    if "keepsFieldsOf" in output:
        layer["karta-keeps-fields-of"] = [output["keepsFieldsOf"]]
    own = {"karta-contract": [str(CONTRACT)], "karta-source": [manifest["inputs"][0]["name"]]}
    if "image" in manifest:
        own["karta-image"] = [manifest["image"]]
    report = {
        "type": "object",
        "properties": {
            "used": {"type": "object"},
            "notes": {"type": "array", "items": {"type": "string"}, "maxItems": NOTES},
        },
    }
    return _described(
        manifest,
        own,
        id=manifest["name"],
        version=manifest["version"],
        jobControlOptions=["async-execute", "dismiss"],
        outputTransmission=["value", "reference"],
        inputs=inputs,
        outputs={
            "result": _described({"title": "Result"}, layer, schema=_file_schema(GEOPACKAGE)),
            "report": _described({"title": "Values used, and notes"}, {}, schema=report),
        },
    )


# --- One job in a process of its own ------------------------------------------------------


class _Child:
    """Runs this script again as ``_job``, in its own process group."""

    def __init__(self, folder: Path, spec: dict[str, Any]) -> None:
        script = getattr(sys.modules["__main__"], "__file__", None)
        if script is None:
            raise RuntimeError("karta_tool.serve must be called from a script")
        # The folder for files in the making is the job's TMPDIR and working folder.
        work = folder / "work"
        work.mkdir(exist_ok=True)
        (folder / "job.json").write_text(json.dumps(spec), encoding="utf-8")
        self._lock = threading.Lock()
        self._outcome: dict[str, Any] | None = None
        read, write = os.pipe()
        try:
            self._process = subprocess.Popen(  # noqa: S603
                [sys.executable, os.path.abspath(script), "_job", str(folder), str(write)],
                stdin=subprocess.PIPE,
                cwd=work,
                env={**os.environ, "TMPDIR": str(work)},
                pass_fds=(write,),
                start_new_session=True,
            )
        except BaseException:
            os.close(read)
            raise
        finally:
            os.close(write)
        # Its stdin stays open and empty: when this process dies, the job sees the end of it.
        self._reports = os.fdopen(read, "rb")

    def wait(self, on_progress: Callable[[float, str], None]) -> dict[str, Any]:
        """``{"done": …}`` or ``{"failed": …}``, when nothing of the job runs any more."""
        reader = threading.Thread(target=self._read, args=(on_progress,), daemon=True)
        reader.start()
        while True:
            # Not without a limit: a signal could then wait until the job has ended.
            with contextlib.suppress(subprocess.TimeoutExpired):
                code = self._process.wait(5)
                break
        self.kill()  # Programs it started and left behind.
        reader.join(5)
        if self._outcome is not None:
            return self._outcome
        if code == -signal.SIGKILL:
            return {"failed": "The tool was stopped from outside. It may have run out of memory."}
        return {"failed": f"The tool stopped without a result (exit code {code})."}

    def _read(self, on_progress: Callable[[float, str], None]) -> None:
        # Only the job's own process writes here, one line of JSON at a time.
        while line := self._reports.readline(CHUNK):
            with contextlib.suppress(ValueError, TypeError, KeyError):
                report = json.loads(line)
                if "progress" in report:
                    on_progress(report["progress"], report["message"])
                else:
                    self._outcome = report

    def kill(self) -> None:
        with self._lock, contextlib.suppress(ProcessLookupError, PermissionError):
            os.killpg(self._process.pid, signal.SIGKILL)


def _end_with_the_server() -> None:
    """Kills the job and its programs when the process that started it is gone."""
    lifeline = os.dup(0)  # Not inherited by the job's own programs, which get an empty stdin.
    with open(os.devnull, "rb") as nothing:
        os.dup2(nothing.fileno(), 0)

    def watch() -> None:
        os.read(lifeline, 1)
        os.killpg(0, signal.SIGKILL)

    threading.Thread(target=watch, daemon=True).start()


def _job(manifest: dict, run: Callable[[Job], None], folder: Path, pipe: int) -> None:
    """The child's side. Never returns."""
    os.set_inheritable(pipe, False)
    _end_with_the_server()
    reports = os.fdopen(pipe, "wb")
    lock = threading.Lock()

    def send(report: dict[str, Any]) -> None:
        with lock:
            reports.write(json.dumps(report).encode() + b"\n")
            reports.flush()

    # When memory runs out, the kernel stops the job and not the server.
    with contextlib.suppress(OSError):
        Path("/proc/self/oom_score_adj").write_text("1000")
    spec = json.loads((folder / "job.json").read_text(encoding="utf-8"))
    job = Job(
        inputs={name: Path(path) for name, path in spec["inputs"].items()},
        params=spec["params"],
        folder=Path.cwd(),
        result=Path(spec["result"]),
        report=send,
    )
    code = 0
    try:
        run(job)
        _check_reported(job.used, job.notes)
        check_result(manifest, job.result, job.inputs.get(manifest["output"].get("keepsFieldsOf")))
        send({"done": {"used": job.used, "notes": job.notes}})
    except ToolError as error:
        send({"failed": str(error)[:MESSAGE_LENGTH] or "The tool failed."})
    except Wrong as error:
        send({"failed": f"This tool has a mistake: {error}."[:MESSAGE_LENGTH]})
    except MemoryError:
        send({"failed": "The tool ran out of memory."})
    except BaseException as error:
        # The log has the whole error; the person may not be the one who should see it.
        traceback.print_exc()
        send({"failed": f"The tool failed on an unexpected error ({type(error).__name__})."})
        code = 1
    sys.stdout.flush()
    sys.stderr.flush()
    # Not sys.exit: a thread the tool left behind would keep the process.
    os._exit(code)


class _Folder:
    """A folder of this process, and the removal of those that dead ones left behind."""

    PREFIX = "karta-tool-"

    def __init__(self) -> None:
        self._sweep()
        while True:
            self.path = Path(tempfile.mkdtemp(prefix=self.PREFIX))
            # Held until the process ends, however it ends.
            self._lock = open(self.path / "lock", "w")
            fcntl.flock(self._lock, fcntl.LOCK_EX)
            # Another process may have swept it away just before it was locked.
            if (self.path / "lock").exists():
                return
            self._lock.close()

    def _sweep(self) -> None:
        for path in Path(tempfile.gettempdir()).glob(f"{self.PREFIX}*/lock"):
            folder = path.parent
            if folder.is_symlink():
                continue
            with contextlib.suppress(OSError), open(path) as lock:
                if os.fstat(lock.fileno()).st_uid != os.getuid():
                    continue
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                shutil.rmtree(folder, ignore_errors=True)

    def close(self) -> None:
        shutil.rmtree(self.path, ignore_errors=True)
        self._lock.close()


# --- The protocol -------------------------------------------------------------------------


_EXCEPTIONS = "http://www.opengis.net/def/exceptions/ogcapi-processes-1/1.0/"


class _Refused(Exception):
    def __init__(self, status: HTTPStatus, message: str, kind: str = "about:blank") -> None:
        super().__init__(message)
        self.status = status
        self.kind = kind


def _not_found(what: str = "") -> _Refused:
    kind = f"{_EXCEPTIONS}{what}" if what else "about:blank"
    return _Refused(HTTPStatus.NOT_FOUND, "There is nothing here.", kind)


class _Gone(Exception):
    """The run was deleted meanwhile."""


def _check_kind(start: bytes, raster: bool, name: str) -> None:
    tiff = start[:4] in (b"II*\0", b"MM\0*", b"II+\0", b"MM\0+")
    if not (tiff if raster else start[:16] == b"SQLite format 3\0"):
        raise Wrong(f"the file {name} isn't a {'GeoTIFF' if raster else 'GeoPackage'}")


class _Order:
    """What a request asks for, checked as far as it can be without the files behind links."""

    def __init__(self, manifest: dict, body: Any, peer: str, max_bytes: int) -> None:
        if not isinstance(body, dict) or not isinstance(body.get("inputs", {}), dict):
            raise Wrong('the body must be {"inputs": {…}}')
        if "subscriber" in body:
            raise Wrong("this tool calls nobody back: ask for the job's status")
        self.links: dict[str, str] = {}
        self.files: dict[str, bytes] = {}
        self.params: dict[str, Any] = {}
        kinds = {entry["name"]: entry["kind"] for entry in manifest["inputs"]}
        for name, value in body.get("inputs", {}).items():
            if isinstance(value, dict) and "href" in value:
                self.links[name] = _check_link(value["href"], name, peer)
                continue
            if isinstance(value, dict) and "value" in value:
                value = value["value"]
            if name not in kinds:
                self.params[name] = value
                continue
            try:
                content = base64.b64decode(value, validate=True)
            except (TypeError, ValueError, binascii.Error):
                raise Wrong(f"the file {name} must be a link, or its bytes as base64") from None
            if len(content) > max_bytes:
                raise _too_large(max_bytes)
            _check_kind(content, kinds[name] == "raster", name)
            self.files[name] = content
        self.inputs = _check_input_names(
            manifest, [name for name in body.get("inputs", {}) if name in kinds]
        )
        self.linked_params = [name for name in self.links if name not in kinds]
        for name in self.linked_params:
            if name not in manifest["params"]["properties"]:
                raise Wrong(f"there is no input {name[:80]!r}")
        if not self.linked_params:
            self.params = check_params(manifest, self.params)
        self._read_outputs(body)

    def _read_outputs(self, body: dict) -> None:
        response = body.get("response", "raw")
        if response not in ("raw", "document"):
            raise Wrong("response must be raw or document")
        self.document = response == "document"
        asked = body.get("outputs", {name: {} for name in _OUTPUTS})
        if not isinstance(asked, dict) or not asked:
            raise Wrong("outputs must be an object with at least one output")
        self.by_reference: dict[str, bool] = {}
        for name, one in asked.items():
            if name not in _OUTPUTS:
                raise Wrong(f"there is no output {name[:80]!r}")
            mode = one.get("transmissionMode", "value") if isinstance(one, dict) else None
            if mode not in ("value", "reference"):
                raise Wrong(f"the transmissionMode of {name} must be value or reference")
            self.by_reference[name] = mode == "reference"


def _too_large(max_bytes: int) -> _Refused:
    return _Refused(
        HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
        f"The file is larger than this tool takes ({max_bytes} bytes).",
    )


def _check_link(url: Any, name: str, peer: str) -> str:
    """Only files of the one who asks: a tool must not be a way to other addresses."""
    try:
        if not re.fullmatch(r"http://[!-~]{1,2000}", url):
            raise ValueError
        parts = urlsplit(url)
        same = ipaddress.ip_address(parts.hostname or "") == ipaddress.ip_address(peer)
        if not same or "@" in parts.netloc or parts.port == 0:
            raise ValueError
    except (TypeError, ValueError):
        raise Wrong(
            f"the link of {name[:80]} must begin with http:// and the address (in numbers) that"
            " the request comes from"
        ) from None
    return url


def _delete(path: Path) -> None:
    """A file or a folder: a tool can leave either under any name."""
    shutil.rmtree(path, ignore_errors=True)
    with contextlib.suppress(OSError):
        path.unlink(missing_ok=True)


class _Unstored(Exception):
    """The disk is full, or refuses for another reason."""


@contextlib.contextmanager
def _storing():
    try:
        yield
    except OSError as error:
        raise _Unstored(str(error)) from None


class _Run:
    def __init__(self, job_id: str, folder: Path, order: _Order) -> None:
        self.id = job_id
        self.folder = folder
        self.order = order
        self.received: dict[str, Path] = {}
        self.fetching: socket.socket | None = None
        self.sending = 0
        self.child: _Child | None = None
        self.worker: threading.Thread | None = None
        self.state = "accepted"
        self.progress = 0.0
        self.message = ""
        self.report: dict[str, Any] = {}
        self.deleted = False
        self.seen = time.monotonic()

    @property
    def result(self) -> Path:
        return self.folder / "result.gpkg"


class _Runs:
    """All runs. One lock guards every state; files are read and written outside it."""

    def __init__(self, manifest: dict, folder: Path) -> None:
        self.manifest = manifest
        self.folder = folder
        self.most = _setting("KARTA_TOOL_RUNS", 1)
        self.max_bytes = _setting("KARTA_TOOL_MAX_BYTES", 2 * 1024**3)
        self.idle = _setting("KARTA_TOOL_IDLE_SECONDS", 600)
        self.kinds = {entry["name"]: entry["kind"] for entry in manifest["inputs"]}
        self._runs: dict[str, _Run] = {}
        self._lock = threading.Lock()
        self._closing = threading.Event()
        threading.Thread(target=self._drop_idle, daemon=True).start()

    def _find(self, job_id: str) -> _Run:
        run = self._runs.get(job_id)
        if run is None or run.deleted:
            raise _not_found("no-such-job")
        run.seen = time.monotonic()
        return run

    def _status(self, run: _Run) -> dict[str, Any]:
        return {
            "type": "process",
            "processID": self.manifest["name"],
            "jobID": run.id,
            "status": run.state,
            "progress": int(run.progress * 100),
            "message": run.message,
        }

    def create(self, body: Any, peer: str) -> dict[str, Any]:
        order = _Order(self.manifest, body, peer, self.max_bytes)
        with self._lock:
            if len(self._runs) >= self.most or self._closing.is_set():
                raise _Refused(HTTPStatus.SERVICE_UNAVAILABLE, "The tool is busy.")
            job_id = secrets.token_hex(16)
            # The folder has a name of its own: the id is a secret, and never a path.
            folder = Path(tempfile.mkdtemp(prefix="run-", dir=self.folder))
            run = self._runs[job_id] = _Run(job_id, folder, order)
            run.worker = threading.Thread(target=self._work, args=(run,), daemon=True)
            run.worker.start()
            return self._status(run)

    def _work(self, run: _Run) -> None:
        def on_progress(fraction: float, message: str) -> None:
            with self._lock:
                run.progress, run.message = fraction, message

        try:
            self._collect(run)
            with self._lock:
                if run.deleted:
                    return
                run.child = _Child(
                    run.folder,
                    {
                        "inputs": {name: str(path) for name, path in run.received.items()},
                        "params": run.order.params,
                        "result": str(run.result),
                    },
                )
                run.state = "running"
            outcome = run.child.wait(on_progress)
        except _Gone:
            return
        except (ToolError, Wrong) as error:
            text = str(error).rstrip(".")
            outcome = {"failed": f"{text[:1].upper()}{text[1:]}."}
        except Exception:
            traceback.print_exc()
            outcome = {"failed": "The tool has a problem."}
        self._finish(run, outcome)

    def _finish(self, run: _Run, outcome: dict[str, Any]) -> None:
        # Only the result is still needed.
        for path in run.folder.iterdir():
            if path != run.result:
                _delete(path)
        if "done" in outcome:
            try:
                if run.result.stat().st_size > self.max_bytes:
                    outcome = {"failed": f"The result is larger than {self.max_bytes} bytes."}
            except OSError:
                outcome = {"failed": "The result is gone."}
        if "failed" in outcome:
            _delete(run.result)
        with self._lock:
            if "done" in outcome:
                run.report = outcome["done"]
                run.state, run.progress, run.message = "successful", 1.0, ""
            else:
                run.state, run.message = "failed", outcome["failed"]
            print(f"A run is {run.state}. {run.message}", file=sys.stderr, flush=True)

    def _collect(self, run: _Run) -> None:
        """Puts the files of the order in the run's folder, named by position and never by
        anything from the request."""
        order = run.order
        try:
            for number, name in enumerate(order.inputs):
                raster = self.kinds[name] == "raster"
                path = run.folder / f"{number}{'.tif' if raster else '.gpkg'}"
                if name in order.links:
                    self._fetch(run, name, path, self.max_bytes)
                    with open(path, "rb") as file:
                        _check_kind(file.read(16), raster, name)
                else:
                    path.write_bytes(order.files.pop(name))
                run.received[name] = path
            for name in order.linked_params:
                path = run.folder / "parameter"
                self._fetch(run, name, path, PARAMETER_BYTES)
                try:
                    order.params[name] = json.loads(path.read_bytes().decode())
                except (ValueError, RecursionError):
                    raise Wrong(f"what the link of {name} leads to isn't JSON") from None
            if order.linked_params:
                order.params = check_params(self.manifest, order.params)
        except (OSError, _Unstored) as error:
            if run.deleted:
                raise _Gone from None
            print(f"An input could not be stored: {error}", file=sys.stderr, flush=True)
            raise ToolError("The tool can't store the files it gets.") from None

    def _fetch(self, run: _Run, name: str, path: Path, longest: int) -> None:
        for left in reversed(range(TRIES)):
            try:
                return self._fetch_once(run, name, path, longest)
            except (OSError, http.client.HTTPException) as error:
                if run.deleted:
                    raise _Gone from None
                print(f"The file {name} did not arrive: {error}", file=sys.stderr, flush=True)
                if not left:
                    raise ToolError(f"The tool could not get the file {name} from Karta.") from None
            time.sleep(1)

    def _fetch_once(self, run: _Run, name: str, path: Path, longest: int) -> None:
        parts = urlsplit(run.order.links[name])
        connection = http.client.HTTPConnection(
            parts.hostname or "", parts.port or 80, timeout=FETCH_SECONDS
        )
        with contextlib.closing(connection):
            connection.connect()
            with self._lock:
                if run.deleted:
                    raise _Gone
                run.fetching = connection.sock
            # http.client follows no redirect and knows no proxy.
            target = (parts.path or "/") + (f"?{parts.query}" if parts.query else "")
            connection.request("GET", target, headers={"Connection": "close"})
            with contextlib.closing(connection.getresponse()) as response:
                if response.status != HTTPStatus.OK:
                    raise ToolError(
                        f"The tool could not get the file {name} (status {response.status})."
                    )
                if response.length is None:
                    raise ToolError(f"The link of the file {name} answers without its length.")
                if response.length > longest:
                    raise ToolError(str(_too_large(longest)))
                self._store(run, response, path)

    def _store(self, run: _Run, response: http.client.HTTPResponse, path: Path) -> None:
        left = response.length or 0
        with _storing():
            file = open(path, "wb", buffering=0)
        with file:
            # A connection that breaks off looks like the end of the file.
            while left:
                chunk = response.read(min(CHUNK, left))
                if not chunk:
                    raise ConnectionError("it was cut off")
                left -= len(chunk)
                with _storing():
                    rest = memoryview(chunk)
                    while rest:
                        rest = rest[file.write(rest) :]
                run.seen = time.monotonic()
                if run.deleted:
                    raise _Gone

    def status(self, job_id: str) -> dict[str, Any]:
        with self._lock:
            return self._status(self._find(job_id))

    @contextlib.contextmanager
    def results(self, job_id: str):
        """The finished run and its open result."""
        with self._lock:
            run = self._find(job_id)
            if run.state == "failed":
                raise _Refused(HTTPStatus.INTERNAL_SERVER_ERROR, run.message, "JobFailed")
            if run.state != "successful":
                kind = f"{_EXCEPTIONS}result-not-ready"
                raise _Refused(HTTPStatus.NOT_FOUND, "The job isn't done.", kind)
            file = open(run.result, "rb")
            run.sending += 1
        try:
            with file:
                yield run, file
        finally:
            with self._lock:
                run.sending -= 1
                run.seen = time.monotonic()

    def delete(self, job_id: str) -> dict[str, Any]:
        with self._lock:
            run = self._find(job_id)
        self._remove(run)
        return {**self._status(run), "status": "dismissed", "message": ""}

    def _remove(self, run: _Run) -> None:
        with self._lock:
            run.deleted = True
            child, worker, fetching = run.child, run.worker, run.fetching
        if worker and worker.is_alive():
            if child:
                child.kill()
            elif fetching:
                with contextlib.suppress(OSError):
                    fetching.shutdown(socket.SHUT_RDWR)
            worker.join(10)
        shutil.rmtree(run.folder, ignore_errors=True)
        # Its place is free only when its process and its files are gone.
        with self._lock:
            self._runs.pop(run.id, None)

    def _drop_idle(self) -> None:
        while not self._closing.wait(min(5, self.idle / 4)):
            before = time.monotonic() - self.idle
            with self._lock:
                idle = [run for run in self._runs.values() if run.seen < before and not run.sending]
            for run in idle:
                print("A run nobody asked about was deleted.", file=sys.stderr, flush=True)
                self._remove(run)

    def close(self) -> None:
        self._closing.set()
        with self._lock:
            runs = list(self._runs.values())
        for run in runs:
            self._remove(run)


_SPEC = "http://www.opengis.net/spec/ogcapi-processes-1/1.0/conf/"
_CONFORMS_TO = [f"{_SPEC}{name}" for name in ("core", "ogc-process-description", "json", "dismiss")]
_RELATIONS = "http://www.opengis.net/def/rel/ogc/1.0/"
_OPENAPI = "application/vnd.oai.openapi+json;version=3.0"
_ADDRESSES = {
    "/": {"get": "What this service is"},
    "/api": {"get": "This document"},
    "/conformance": {"get": "The parts of the standard it follows"},
    "/processes": {"get": "The one process there is"},
    "/processes/{processID}": {"get": "Its inputs and outputs"},
    "/processes/{processID}/execution": {"post": "Start a job"},
    "/jobs/{jobID}": {"get": "The status of a job", "delete": "Stop it and delete its files"},
    "/jobs/{jobID}/results": {"get": "The outputs, as the job was asked for them"},
    "/jobs/{jobID}/results/{outputID}": {"get": "One output"},
}


def _api(manifest: dict) -> dict[str, Any]:
    def operation(path: str, method: str, summary: str) -> dict[str, Any]:
        names = re.findall(r"{(\w+)}", path)
        text = {"type": "string"}
        found: dict[str, Any] = {
            "summary": summary,
            "parameters": [
                {"name": name, "in": "path", "required": True, "schema": text} for name in names
            ],
            "responses": {
                "201" if method == "post" else "200": {"description": "Done as asked"},
                "default": {"description": "Refused, with the reason in detail"},
            },
        }
        if method == "post":
            order = {"schema": {"type": "object", "properties": {"inputs": {"type": "object"}}}}
            found["requestBody"] = {"required": True, "content": {"application/json": order}}
        return found

    return {
        "openapi": "3.0.3",
        "info": {"title": manifest["title"], "version": manifest["version"]},
        "paths": {
            path: {method: operation(path, method, text) for method, text in methods.items()}
            for path, methods in _ADDRESSES.items()
        },
    }


class _Handler(BaseHTTPRequestHandler):
    server: _Server
    protocol_version = "HTTP/1.1"
    timeout = 60
    server_version = "karta-tool"
    sys_version = ""

    def _handle(self) -> None:
        # One request for each connection: a body that wasn't read can't be taken for the next.
        self.close_connection = True
        try:
            self._route()
        except _Refused as error:
            self._refuse(error.status, str(error), error.kind)
            self._drain()
        except Wrong as error:
            text = str(error)
            self._refuse(
                HTTPStatus.BAD_REQUEST, f"{text[:1].upper()}{text[1:]}.", "InvalidParameterValue"
            )
            self._drain()
        except (TimeoutError, ConnectionError):
            pass
        except Exception:
            traceback.print_exc()
            self._refuse(HTTPStatus.INTERNAL_SERVER_ERROR, "The tool has a problem.")

    do_GET = do_POST = do_PUT = do_DELETE = do_HEAD = do_PATCH = do_OPTIONS = _handle

    def _drain(self) -> None:
        """Reads on for a moment: closing at once would take the answer from a sending client."""
        end = time.monotonic() + 2
        with contextlib.suppress(OSError):
            self.connection.shutdown(socket.SHUT_WR)
            self.connection.settimeout(1)
            while time.monotonic() < end and self.connection.recv(CHUNK):
                pass

    def _route(self) -> None:
        runs = self.server.runs
        name = runs.manifest["name"]
        length = self._length()
        path = self.path.partition("?")[0]
        # Compared as they came: nothing is decoded, and nothing becomes a path.
        match path.split("/")[1:] if path.startswith("/") else []:
            case [""]:
                self._only("GET")
                self._json(HTTPStatus.OK, self._landing())
            case ["api"]:
                self._only("GET")
                self._json(HTTPStatus.OK, _api(runs.manifest), {"Content-Type": _OPENAPI})
            case ["conformance"]:
                self._only("GET")
                self._json(HTTPStatus.OK, {"conformsTo": _CONFORMS_TO})
            case ["processes"]:
                self._only("GET")
                process = self._process()
                del process["inputs"], process["outputs"]
                links = [self._link("/processes", "self")]
                self._json(HTTPStatus.OK, {"processes": [process], "links": links})
            case ["processes", process_id, *more] if process_id != name and more in (
                [],
                ["execution"],
            ):
                raise _not_found("no-such-process")
            case ["processes", _]:
                self._only("GET")
                self._json(HTTPStatus.OK, self._process())
            case ["processes", _, "execution"]:
                self._only("POST")
                status = runs.create(self._body(length), self.client_address[0])
                job = f"/jobs/{status['jobID']}"
                self._json(HTTPStatus.CREATED, self._job(status), {"Location": self._url(job)})
            case ["jobs", job_id]:
                self._only("GET", "DELETE")
                act = runs.status if self.command == "GET" else runs.delete
                self._json(HTTPStatus.OK, self._job(act(job_id)))
            case ["jobs", job_id, "results"]:
                self._only("GET")
                self._results(job_id)
            case ["jobs", job_id, "results", output] if output in _OUTPUTS:
                self._only("GET")
                with runs.results(job_id) as (run, file):
                    self._one(run, output, file)
            case _:
                raise _not_found()

    def _url(self, path: str) -> str:
        """Whole, where the client says by which name it knows this service."""
        host = self.headers.get("Host", "")
        return f"http://{host}{path}" if re.fullmatch(r"[A-Za-z0-9._:\[\]-]{1,255}", host) else path

    def _link(self, path: str, rel: str, media_type: str = "application/json") -> dict[str, str]:
        return {"href": self._url(path), "rel": rel, "type": media_type}

    def _landing(self) -> dict[str, Any]:
        manifest = self.server.runs.manifest
        return {
            "title": manifest["title"],
            "description": manifest.get("description", ""),
            "links": [
                self._link("/", "self"),
                self._link("/api", "service-desc", _OPENAPI),
                self._link("/conformance", f"{_RELATIONS}conformance"),
                self._link("/processes", f"{_RELATIONS}processes"),
            ],
        }

    def _process(self) -> dict[str, Any]:
        process = describe(self.server.runs.manifest)
        path = f"/processes/{process['id']}"
        links = [
            self._link(path, "self"),
            self._link(f"{path}/execution", f"{_RELATIONS}execute"),
        ]
        return {**process, "links": links}

    def _job(self, status: dict[str, Any]) -> dict[str, Any]:
        path = f"/jobs/{status['jobID']}"
        links = [self._link(path, "self")]
        if status["status"] == "successful":
            links.append(self._link(f"{path}/results", f"{_RELATIONS}results"))
        return {**status, "links": links}

    def _only(self, *methods: str) -> None:
        if self.command not in methods:
            raise _Refused(HTTPStatus.METHOD_NOT_ALLOWED, "This address has no such method.")

    def _length(self) -> int:
        if "Transfer-Encoding" in self.headers:
            raise _Refused(HTTPStatus.LENGTH_REQUIRED, "Send Content-Length, not chunks.")
        values = self.headers.get_all("Content-Length", ["0"])
        if len(values) != 1 or not re.fullmatch(r"[0-9]{1,18}", values[0], re.ASCII):
            raise _Refused(HTTPStatus.BAD_REQUEST, "Content-Length isn't a number.")
        return int(values[0])

    def _body(self, length: int) -> Any:
        if self.headers.get_content_type() != "application/json":
            raise _Refused(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, "Send application/json.")
        if "Content-Length" not in self.headers:
            raise _Refused(HTTPStatus.LENGTH_REQUIRED, "Content-Length is missing.")
        if length > REQUEST_BYTES:
            raise _Refused(
                HTTPStatus.REQUEST_ENTITY_TOO_LARGE, f"The request is over {REQUEST_BYTES} bytes."
            )
        try:
            return json.loads(self.rfile.read(length).decode())
        except (ValueError, RecursionError):
            raise Wrong("the body isn't JSON") from None

    def _refuse(self, status: HTTPStatus, detail: str, kind: str = "about:blank") -> None:
        title = status.phrase
        self._json(status, {"type": kind, "title": title, "status": status, "detail": detail})

    def _json(self, status: HTTPStatus, body: Any, headers: dict[str, str] | None = None) -> None:
        content = json.dumps(body).encode()
        headers = {"Content-Type": "application/json", **(headers or {})}
        if status == HTTPStatus.SERVICE_UNAVAILABLE:
            headers["Retry-After"] = "10"
        with contextlib.suppress(OSError):
            self._head(status, len(content), headers)
            if self.command != "HEAD":
                self.wfile.write(content)

    def _head(self, status: HTTPStatus, length: int, headers: dict[str, str]) -> None:
        self.send_response(status)
        for name, value in headers.items():
            self.send_header(name, value)
        if status != HTTPStatus.NO_CONTENT:
            self.send_header("Content-Length", str(length))
        self.send_header("Connection", "close")
        self.end_headers()

    def _one(self, run: _Run, output: str, file: BinaryIO) -> None:
        if output == "report":
            self._json(HTTPStatus.OK, run.report)
            return
        size = os.fstat(file.fileno()).st_size
        self._head(HTTPStatus.OK, size, {"Content-Type": GEOPACKAGE})
        shutil.copyfileobj(file, self.wfile, CHUNK)

    def _results(self, job_id: str) -> None:
        """All outputs, in the way that the request for the job asked for."""
        with self.server.runs.results(job_id) as (run, file):
            asked = run.order.by_reference
            links = {
                name: self._url(f"/jobs/{job_id}/results/{name}")
                for name, by_reference in asked.items()
                if by_reference
            }
            if run.order.document:
                self._document(run, file, links)
            elif len(links) == len(asked):
                header = ", ".join(
                    f'<{url}>; rel="{_RELATIONS}results"; type="{_OUTPUTS[name]}"'
                    for name, url in links.items()
                )
                self._head(HTTPStatus.NO_CONTENT, 0, {"Link": header})
            elif len(asked) == 1:
                self._one(run, next(iter(asked)), file)
            else:
                self._multipart(run, file, links)

    def _document(self, run: _Run, file: BinaryIO, links: dict[str, str]) -> None:
        place = secrets.token_hex(16)
        outputs: dict[str, Any] = {}
        for name in run.order.by_reference:
            if name in links:
                outputs[name] = {"href": links[name], "type": _OUTPUTS[name]}
            elif name == "report":
                outputs[name] = {"value": run.report}
            else:
                outputs[name] = {"value": place, "mediaType": GEOPACKAGE, "encoding": "base64"}
        before, _, after = json.dumps(outputs).partition(place)
        size = os.fstat(file.fileno()).st_size if after else 0
        length = len(before) + (size + 2) // 3 * 4 + len(after)
        self._head(HTTPStatus.OK, length, {"Content-Type": "application/json"})
        self.wfile.write(before.encode())
        # In pieces, so that a large file never is in memory whole.
        while after and (chunk := file.read(3 * 256 * 1024)):
            self.wfile.write(base64.b64encode(chunk))
        self.wfile.write(after.encode())

    def _multipart(self, run: _Run, file: BinaryIO, links: dict[str, str]) -> None:
        boundary = secrets.token_hex(16)
        report = json.dumps(run.report).encode()
        sizes = {"report": len(report), "result": os.fstat(file.fileno()).st_size}
        heads = {}
        for name in run.order.by_reference:
            head = f"--{boundary}\r\nContent-Type: {_OUTPUTS[name]}\r\nContent-ID: <{name}>\r\n"
            if name in links:
                head += f"Content-Location: {links[name]}\r\n"
                sizes[name] = 0
            heads[name] = f"{head}\r\n".encode()
        end = f"--{boundary}--\r\n".encode()
        length = sum(len(head) + sizes[name] + 2 for name, head in heads.items()) + len(end)
        kind = f'multipart/related; boundary={boundary}; type="{_OUTPUTS[next(iter(heads))]}"'
        self._head(HTTPStatus.OK, length, {"Content-Type": kind})
        for name, head in heads.items():
            self.wfile.write(head)
            if name not in links:
                if name == "report":
                    self.wfile.write(report)
                else:
                    shutil.copyfileobj(file, self.wfile, CHUNK)
            self.wfile.write(b"\r\n")
        self.wfile.write(end)

    def send_error(self, code: int, message: str | None = None, explain: str | None = None) -> None:
        # The standard library's own refusals (a broken request line, a header too long).
        self.close_connection = True
        self.command = getattr(self, "command", None) or ""
        self.request_version = self.protocol_version  # Else it answers without a status.
        self._refuse(HTTPStatus(code), "The request isn't one this tool knows.")

    def log_message(self, format: str, *args: Any) -> None:
        # A run is asked about every few seconds, and its id is a secret.
        pass


class _Server(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address: tuple[str, int], runs: _Runs) -> None:
        self.runs = runs
        self._free = threading.BoundedSemaphore(CONNECTIONS)
        super().__init__(address, _Handler)

    def process_request(self, request: Any, client_address: Any) -> None:
        if not self._free.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self._free.release()
            raise

    def process_request_thread(self, request: Any, client_address: Any) -> None:
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._free.release()

    def handle_error(self, request: Any, client_address: Any) -> None:
        # A client that went away is no news.
        if not isinstance(sys.exception(), OSError):
            traceback.print_exc()


def _setting(name: str, default: int) -> int:
    text = os.environ.get(name) or str(default)
    if not re.fullmatch(r"[0-9]{1,15}", text, re.ASCII) or int(text) < 1:
        sys.exit(f"{name} must be a whole number above 0")
    return int(text)


# --- The commands -------------------------------------------------------------------------


def serve(manifest: dict[str, Any], run: Callable[[Job], None]) -> None:
    """Does what the command line says: answer Karta, ``run`` once, or ``check``."""
    if sys.argv[1:2] == ["_job"]:
        _job(manifest, run, Path(sys.argv[2]), int(sys.argv[3]))
    try:
        check_manifest(manifest)
    except Wrong as error:
        sys.exit(f"The manifest is wrong: {error}.")

    parser = argparse.ArgumentParser(description=manifest["title"])
    commands = parser.add_subparsers(dest="command")
    commands.add_parser("serve", help="answer karta-worker (the default)")
    once = commands.add_parser("run", help="run the tool once, without Karta")
    test = commands.add_parser(
        "check", help="test the manifest and the protocol, and with --input also a whole run"
    )
    for one in (once, test):
        one.add_argument("--input", action="append", default=[], metavar="NAME=FILE")
        one.add_argument("--params", metavar="FILE", help="a JSON file with the parameters")
    once.add_argument("--out", required=True, metavar="FILE", help="the GeoPackage to write")
    once.add_argument("--overwrite", action="store_true", help="replace the file of --out")
    arguments = parser.parse_args()

    if arguments.command in ("run", "check"):
        # Its files must go too, as with Ctrl+C.
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
        sys.exit((_run_once if arguments.command == "run" else _check)(manifest, arguments))
    _serve(manifest)


def _with_image(manifest: dict[str, Any]) -> dict[str, Any]:
    image = os.environ.get("KARTA_TOOL_IMAGE")
    return {**manifest, "image": image[:512]} if image else manifest


def _serve(manifest: dict[str, Any]) -> None:
    host = os.environ.get("KARTA_TOOL_HOST") or "127.0.0.1"
    port = _setting("KARTA_TOOL_PORT", 8080)
    # Python runs a signal's handler between two steps of this thread, where an exception from
    # it can be swallowed, and not at all while the thread waits. The pipe is written at once.
    stopped, stop = os.pipe()
    os.set_blocking(stop, False)
    signal.set_wakeup_fd(stop, warn_on_full_buffer=False)
    for number in (signal.SIGTERM, signal.SIGINT):
        signal.signal(number, lambda *_: None)
    folder = _Folder()
    runs = _Runs(_with_image(manifest), folder.path)
    try:
        with _Server((host, port), runs) as server:
            threading.Thread(target=server.serve_forever, args=(0.1,), daemon=True).start()
            print(f"{manifest['name']} {manifest['version']} on {host}:{port}", flush=True)
            os.read(stopped, 1)
            server.shutdown()
    finally:
        runs.close()
        folder.close()


def _given(manifest: dict[str, Any], arguments: argparse.Namespace) -> tuple[dict, dict]:
    """The files by input name and the parameters of ``run`` and ``check``."""
    inputs = {}
    for text in arguments.input:
        name, _, path = text.partition("=")
        if name in inputs:
            raise Wrong(f"the input {name} is given twice")
        inputs[name] = Path(path).resolve()
        if not inputs[name].is_file():
            raise Wrong(f"there is no file {path}")
    _check_input_names(manifest, list(inputs))
    params: Any = {}
    if arguments.params:
        try:
            params = json.loads(Path(arguments.params).read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise Wrong(f"{arguments.params} can't be read as JSON: {error}") from None
    check_params(manifest, params)
    return inputs, params


def _run_once(manifest: dict[str, Any], arguments: argparse.Namespace) -> int:
    out = Path(arguments.out).resolve()
    try:
        if out.exists() and not arguments.overwrite:
            raise Wrong(f"{arguments.out} exists; --overwrite replaces it")
        if not out.parent.is_dir():
            raise Wrong(f"there is no folder {out.parent}")
        inputs, params = _given(manifest, arguments)
    except Wrong as error:
        print(f"{error}.", file=sys.stderr)
        return 2
    folder = _Folder()
    child = None
    try:
        result = folder.path / "result.gpkg"
        child = _Child(
            folder.path,
            {
                "inputs": {name: str(path) for name, path in inputs.items()},
                "params": check_params(manifest, params),
                "result": str(result),
            },
        )
        outcome = child.wait(
            lambda fraction, message: print(f"{fraction:4.0%} {message}", file=sys.stderr)
        )
        if "failed" in outcome:
            print(outcome["failed"], file=sys.stderr)
            return 1
        shutil.move(result, out)
        print(json.dumps(outcome["done"], indent=2, ensure_ascii=False))
        return 0
    finally:
        if child:
            child.kill()
        folder.close()


def _check(manifest: dict[str, Any], arguments: argparse.Namespace) -> int:
    """Asks a server of its own what karta-worker would ask it."""
    whole = bool(arguments.input)
    try:
        inputs, params = _given(manifest, arguments) if whole else ({}, {})
    except Wrong as error:
        print(f"{error}.", file=sys.stderr)
        return 2
    folder = _Folder()
    runs = _Runs(_with_image(manifest), folder.path)
    failed = 0
    try:
        with _Server(("127.0.0.1", 0), runs) as server:
            threading.Thread(target=server.serve_forever, args=(0.1,), daemon=True).start()
            ask = _Client(server.server_address[1])
            checks = [("the protocol", lambda: _check_protocol(ask, manifest))]
            if whole:
                checks.append(("a whole run", lambda: _check_run(ask, manifest, inputs, params)))
            print("ok      the manifest")
            for name, one in checks:
                try:
                    one()
                    print(f"ok      {name}")
                except (AssertionError, OSError) as error:
                    failed += 1
                    print(f"FAILED  {name}: {error}")
            server.shutdown()
        if not whole:
            print("not done: a whole run. Give --input and --params for it.")
    finally:
        runs.close()
        folder.close()
    return 1 if failed else 0


class _Client:
    def __init__(self, port: int) -> None:
        self._port = port

    def __call__(
        self, method: str, path: str, body: Any = None, headers: dict[str, str] | None = None
    ) -> tuple[int, Any]:
        connection = http.client.HTTPConnection("127.0.0.1", self._port, timeout=60)
        with contextlib.closing(connection):
            if isinstance(body, dict | list):
                body = json.dumps(body).encode()
                headers = {"Content-Type": "application/json", **(headers or {})}
            connection.request(method, path, body, headers or {})
            response = connection.getresponse()
            content = response.read()
            if response.headers.get_content_type().endswith("json"):
                return response.status, json.loads(content)
            return response.status, content


def _expect(what: str, found: Any, wanted: Any) -> None:
    if found != wanted:
        raise AssertionError(f"{what} answered {found!r}, not {wanted!r}")


def _check_protocol(ask: _Client, manifest: dict[str, Any]) -> None:
    process = f"/processes/{manifest['name']}"
    status, served = ask("GET", process)
    _expect(f"GET {process}", (status, served.get("id")), (200, manifest["name"]))
    for path in ("/", "/api", "/conformance", "/processes"):
        _expect(f"GET {path}", ask("GET", path)[0], 200)
    nobody = "0" * 32
    wrong = {"inputs": {"no such input": 1}}
    _expect("a wrong input", ask("POST", f"{process}/execution", wrong)[0], 400)
    _expect("no inputs", ask("POST", f"{process}/execution", {"inputs": {}})[0], 400)
    _expect("an unknown job", ask("GET", f"/jobs/{nobody}")[0], 404)
    _expect("an unknown address", ask("GET", "/../etc/passwd")[0], 404)
    _expect("a wrong method", ask("DELETE", process)[0], 405)


class _Offer(ThreadingHTTPServer):
    """Offers files by link for a moment, as karta-worker does."""

    daemon_threads = True

    def __init__(self, files: dict[str, Path]) -> None:
        self.files = {f"/{secrets.token_urlsafe(32)}": path for path in files.values()}
        super().__init__(("127.0.0.1", 0), _OfferHandler)
        port = self.server_address[1]
        self.links = {
            name: {"href": f"http://127.0.0.1:{port}{path}"}
            for name, path in zip(files, self.files, strict=True)
        }


class _OfferHandler(BaseHTTPRequestHandler):
    server: _Offer

    def do_GET(self) -> None:
        with open(self.server.files[self.path], "rb") as file:
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Length", str(os.fstat(file.fileno()).st_size))
            self.end_headers()
            shutil.copyfileobj(file, self.wfile, CHUNK)

    def log_message(self, format: str, *args: Any) -> None:
        pass


def _check_run(
    ask: _Client, manifest: dict[str, Any], inputs: dict[str, Path], params: dict[str, Any]
) -> None:
    with _Offer(inputs) as offer:
        threading.Thread(target=offer.serve_forever, args=(0.1,), daemon=True).start()
        order = {
            "inputs": {**params, **offer.links},
            "outputs": {
                "result": {"transmissionMode": "reference"},
                "report": {"transmissionMode": "value"},
            },
            "response": "document",
        }
        status, body = ask("POST", f"/processes/{manifest['name']}/execution", order)
        _expect(f"the execution ({body})", status, 201)
        job = f"/jobs/{body['jobID']}"
        while (state := ask("GET", job)[1])["status"] in ("accepted", "running"):
            time.sleep(0.2)
        offer.shutdown()
    _expect(f"the job ({state['message']})", state["status"], "successful")
    status, results = ask("GET", f"{job}/results")
    _expect("the results", (status, sorted(results)), (200, ["report", "result"]))
    status, content = ask("GET", urlsplit(results["result"]["href"]).path)
    _expect("the result", (status, content[:15]), (200, b"SQLite format 3"))
    _expect("DELETE", ask("DELETE", job)[0], 200)
    _expect("the deleted job", ask("GET", job)[0], 404)
