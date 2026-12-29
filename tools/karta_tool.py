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
program it started, and deletes its files. ``packages/schemas/tools/README.md`` describes
the manifest and the protocol.

Settings, from the environment:

- ``KARTA_TOOL_HOST`` (127.0.0.1; 0.0.0.0 in a container) and ``KARTA_TOOL_PORT`` (8080)
- ``KARTA_TOOL_RUNS`` (1): how many runs may exist at once, each with its files
- ``KARTA_TOOL_MAX_BYTES`` (2 GiB): the largest input or result
- ``KARTA_TOOL_IDLE_SECONDS`` (600): a run nobody asks about for so long is deleted
- ``KARTA_TOOL_IMAGE``: the image this runs from, shown in the manifest
"""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import http.client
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
from typing import Any

__all__ = ["Job", "ToolError", "Wrong", "check_manifest", "check_params", "check_result", "serve"]

CONTRACT = 1
MANIFEST_BYTES = 64 * 1024
REQUEST_BYTES = 256 * 1024
USED_BYTES = 8 * 1024
MESSAGE_LENGTH = 500
NOTES = 5
CONNECTIONS = 32
CHUNK = 1024 * 1024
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


class _Refused(Exception):
    def __init__(self, status: HTTPStatus, message: str) -> None:
        super().__init__(message)
        self.status = status


def _not_found() -> _Refused:
    return _Refused(HTTPStatus.NOT_FOUND, "There is nothing here.")


class _Run:
    def __init__(self, folder: Path, inputs: list[str], params: dict[str, Any]) -> None:
        self.folder = folder
        self.inputs = inputs
        self.params = params
        self.received: dict[str, Path] = {}
        self.arriving: set[str] = set()
        self.sending = 0
        self.child: _Child | None = None
        self.watcher: threading.Thread | None = None
        self.state = "waiting"
        self.progress = 0.0
        self.message = ""
        self.used: dict[str, Any] = {}
        self.notes: list[str] = []
        self.deleted = False
        self.seen = time.monotonic()

    @property
    def result(self) -> Path:
        return self.folder / "result.gpkg"

    def status(self) -> dict[str, Any]:
        status = {"state": self.state, "progress": self.progress, "message": self.message}
        if self.state == "done":
            status |= {"used": self.used, "notes": self.notes}
        return status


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

    def _find(self, run_id: str) -> _Run:
        run = self._runs.get(run_id)
        if run is None or run.deleted:
            raise _not_found()
        run.seen = time.monotonic()
        return run

    def create(self, body: Any) -> str:
        if not isinstance(body, dict) or set(body) != {"params", "inputs"}:
            raise Wrong('the body must be {"params": …, "inputs": …}')
        params = check_params(self.manifest, body["params"])
        inputs = _check_input_names(self.manifest, body["inputs"])
        with self._lock:
            if len(self._runs) >= self.most or self._closing.is_set():
                raise _Refused(HTTPStatus.SERVICE_UNAVAILABLE, "The tool is busy.")
            run_id = secrets.token_hex(16)
            # The folder has a name of its own: the id is a secret, and never a path.
            folder = Path(tempfile.mkdtemp(prefix="run-", dir=self.folder))
            self._runs[run_id] = _Run(folder, inputs, params)
        return run_id

    def receive(self, run_id: str, name: str, length: int, read: Callable[[int], bytes]) -> None:
        with self._lock:
            run = self._find(run_id)
            if name not in run.inputs:
                raise _not_found()
            if run.state != "waiting":
                raise _Refused(HTTPStatus.CONFLICT, "The run has started.")
            if name in run.arriving:
                raise _Refused(HTTPStatus.CONFLICT, "This input is arriving already.")
            if length > self.max_bytes:
                raise _Refused(
                    HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                    f"The file is larger than this tool takes ({self.max_bytes} bytes).",
                )
            run.arriving.add(name)
        raster = self.kinds[name] == "raster"
        # Named by position, never by anything from the request.
        part = run.folder / f"{run.inputs.index(name)}.part"
        try:
            self._store(run, part, length, read, raster)
            with self._lock:
                if run.deleted:
                    raise _not_found()
                path = part.with_suffix(".tif" if raster else ".gpkg")
                part.replace(path)
                run.received[name] = path
        except OSError as error:
            if run.deleted:
                raise _not_found() from None
            if isinstance(error, TimeoutError | ConnectionError):
                raise
            print(f"An input could not be stored: {error}", file=sys.stderr, flush=True)
            raise _Refused(
                HTTPStatus.INSUFFICIENT_STORAGE, "The tool can't store the file."
            ) from None
        finally:
            part.unlink(missing_ok=True)
            with self._lock:
                run.arriving.discard(name)
                if run.deleted:
                    shutil.rmtree(run.folder, ignore_errors=True)

    def _store(
        self, run: _Run, part: Path, length: int, read: Callable[[int], bytes], raster: bool
    ) -> None:
        with open(part, "wb") as file:
            start = b""
            while length:
                chunk = read(min(CHUNK, length))
                if not chunk:
                    raise _Refused(HTTPStatus.BAD_REQUEST, "The file was cut off.")
                if run.deleted:
                    raise _not_found()
                if len(start) < 16:
                    start += chunk[:16]
                file.write(chunk)
                length -= len(chunk)
                run.seen = time.monotonic()
        tiff = start[:4] in (b"II*\0", b"MM\0*", b"II+\0", b"MM\0+")
        if not (tiff if raster else start[:16] == b"SQLite format 3\0"):
            kind = "GeoTIFF" if raster else "GeoPackage"
            raise _Refused(HTTPStatus.BAD_REQUEST, f"The file isn't a {kind}.")

    def start(self, run_id: str) -> None:
        with self._lock:
            run = self._find(run_id)
            if run.state != "waiting":
                return
            missing = [n for n in run.inputs if n not in run.received or n in run.arriving]
            if missing:
                raise _Refused(HTTPStatus.CONFLICT, f"The input {missing[0]} is missing.")
            run.child = _Child(
                run.folder,
                {
                    "inputs": {name: str(path) for name, path in run.received.items()},
                    "params": run.params,
                    "result": str(run.result),
                },
            )
            run.state = "running"
            run.watcher = threading.Thread(target=self._watch, args=(run, run.child), daemon=True)
            run.watcher.start()

    def _watch(self, run: _Run, child: _Child) -> None:
        def on_progress(fraction: float, message: str) -> None:
            with self._lock:
                run.progress, run.message = fraction, message

        outcome = child.wait(on_progress)
        # Only the result is still needed.
        for path in (*run.received.values(), run.folder / "work"):
            shutil.rmtree(path, ignore_errors=True)
            with contextlib.suppress(OSError):
                path.unlink(missing_ok=True)
        if "done" in outcome:
            try:
                if run.result.stat().st_size > self.max_bytes:
                    outcome = {"failed": f"The result is larger than {self.max_bytes} bytes."}
            except OSError:
                outcome = {"failed": "The result is gone."}
        if "failed" in outcome:
            run.result.unlink(missing_ok=True)
        with self._lock:
            if "done" in outcome:
                run.used, run.notes = outcome["done"]["used"], outcome["done"]["notes"]
                run.state, run.progress, run.message = "done", 1.0, ""
            else:
                run.state, run.message = "failed", outcome["failed"]
            print(f"A run is {run.state}. {run.message}", file=sys.stderr, flush=True)

    def status(self, run_id: str) -> dict[str, Any]:
        with self._lock:
            return self._find(run_id).status()

    @contextlib.contextmanager
    def result(self, run_id: str):
        with self._lock:
            run = self._find(run_id)
            if run.state != "done":
                raise _Refused(HTTPStatus.CONFLICT, "The run isn't done.")
            file = open(run.result, "rb")
            run.sending += 1
        try:
            with file:
                yield file
        finally:
            with self._lock:
                run.sending -= 1
                run.seen = time.monotonic()

    def delete(self, run_id: str) -> None:
        with self._lock:
            run = self._find(run_id)
        self._remove(run_id, run)

    def _remove(self, run_id: str, run: _Run) -> None:
        with self._lock:
            run.deleted = True
            child, watcher = run.child, run.watcher
        if child and watcher and watcher.is_alive():
            child.kill()
            watcher.join(10)
        shutil.rmtree(run.folder, ignore_errors=True)
        # Its place is free only when its process and its files are gone.
        with self._lock:
            self._runs.pop(run_id, None)

    def _drop_idle(self) -> None:
        while not self._closing.wait(min(5, self.idle / 4)):
            before = time.monotonic() - self.idle
            with self._lock:
                idle = [
                    (run_id, run)
                    for run_id, run in self._runs.items()
                    if run.seen < before and not run.sending
                ]
            for run_id, run in idle:
                print("A run nobody asked about was deleted.", file=sys.stderr, flush=True)
                self._remove(run_id, run)

    def close(self) -> None:
        self._closing.set()
        with self._lock:
            runs = list(self._runs.items())
        for run_id, run in runs:
            self._remove(run_id, run)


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
            self._json(error.status, {"error": str(error)})
            self._drain()
        except Wrong as error:
            text = str(error)
            self._json(HTTPStatus.BAD_REQUEST, {"error": f"{text[:1].upper()}{text[1:]}."})
            self._drain()
        except (TimeoutError, ConnectionError):
            pass
        except Exception:
            traceback.print_exc()
            self._json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": "The tool has a problem."})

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
        length = self._length()
        # Compared as they came: nothing is decoded, and nothing becomes a path.
        match self.path.split("/")[1:] if self.path.startswith("/") else []:
            case ["manifest"]:
                self._only("GET")
                self._json(HTTPStatus.OK, runs.manifest)
            case ["runs"]:
                self._only("POST")
                self._json(HTTPStatus.CREATED, {"id": runs.create(self._body(length))})
            case ["runs", run_id]:
                self._only("GET", "DELETE")
                if self.command == "GET":
                    self._json(HTTPStatus.OK, runs.status(run_id))
                else:
                    runs.delete(run_id)
                    self._json(HTTPStatus.NO_CONTENT, None)
            case ["runs", run_id, "start"]:
                self._only("POST")
                runs.start(run_id)
                self._json(HTTPStatus.ACCEPTED, runs.status(run_id))
            case ["runs", run_id, "inputs", name]:
                self._only("PUT")
                if "Content-Length" not in self.headers:
                    raise _Refused(HTTPStatus.LENGTH_REQUIRED, "Content-Length is missing.")
                runs.receive(run_id, name, length, self.rfile.read1)
                self._json(HTTPStatus.NO_CONTENT, None)
            case ["runs", run_id, "result"]:
                self._only("GET")
                self._result(run_id)
            case _:
                raise _not_found()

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
            raise _Refused(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, "The request is over 256 KB.")
        try:
            return json.loads(self.rfile.read(length).decode())
        except (ValueError, RecursionError):
            raise Wrong("the body isn't JSON") from None

    def _json(self, status: HTTPStatus, body: Any) -> None:
        content = b"" if body is None else json.dumps(body).encode()
        with contextlib.suppress(OSError):
            self.send_response(status)
            if body is not None:
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(content)))
            if status == HTTPStatus.SERVICE_UNAVAILABLE:
                self.send_header("Retry-After", "10")
            self.send_header("Connection", "close")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(content)

    def _result(self, run_id: str) -> None:
        with self.server.runs.result(run_id) as file:
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "application/geopackage+sqlite3")
            self.send_header("Content-Length", str(os.fstat(file.fileno()).st_size))
            self.send_header("Connection", "close")
            self.end_headers()
            shutil.copyfileobj(file, self.wfile, CHUNK)

    def send_error(self, code: int, message: str | None = None, explain: str | None = None) -> None:
        # The standard library's own refusals (a broken request line, a header too long).
        self.close_connection = True
        self.command = getattr(self, "command", None) or ""
        self.request_version = self.protocol_version  # Else it answers without a status.
        self._json(HTTPStatus(code), {"error": "The request isn't one this tool knows."})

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
            threading.Thread(target=server.serve_forever, daemon=True).start()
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
            threading.Thread(target=server.serve_forever, daemon=True).start()
            ask = _Client(server.server_address[1])
            checks = [("the protocol", lambda: _check_protocol(ask, manifest))]
            if whole:
                checks.append(("a whole run", lambda: _check_run(ask, inputs, params)))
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
            if response.headers.get_content_type() == "application/json":
                return response.status, json.loads(content)
            return response.status, content


def _expect(what: str, found: Any, wanted: Any) -> None:
    if found != wanted:
        raise AssertionError(f"{what} answered {found!r}, not {wanted!r}")


def _check_protocol(ask: _Client, manifest: dict[str, Any]) -> None:
    status, served = ask("GET", "/manifest")
    _expect("GET /manifest", status, 200)
    check_manifest(served)
    nobody = "0" * 32
    names = [entry["name"] for entry in manifest["inputs"]]
    wrong = {"params": {"no such parameter": 1}, "inputs": names}
    _expect("a wrong parameter", ask("POST", "/runs", wrong)[0], 400)
    _expect("no inputs", ask("POST", "/runs", {"params": {}, "inputs": []})[0], 400)
    _expect("an unknown run", ask("GET", f"/runs/{nobody}")[0], 404)
    _expect("an unknown address", ask("GET", "/../etc/passwd")[0], 404)
    _expect("a wrong method", ask("DELETE", "/manifest")[0], 405)


def _check_run(ask: _Client, inputs: dict[str, Path], params: dict[str, Any]) -> None:
    status, body = ask("POST", "/runs", {"params": params, "inputs": list(inputs)})
    _expect(f"POST /runs ({body})", status, 201)
    run = f"/runs/{body['id']}"
    _expect("a start without files", ask("POST", f"{run}/start")[0], 409)
    for name, path in inputs.items():
        with open(path, "rb") as file:
            length = {"Content-Length": str(path.stat().st_size)}
            status, body = ask("PUT", f"{run}/inputs/{name}", file, length)
        _expect(f"PUT {name} ({body})", status, 204)
    _expect("the start", ask("POST", f"{run}/start")[0], 202)
    while (state := ask("GET", run)[1])["state"] == "running":
        time.sleep(0.2)
    _expect(f"the run ({state['message']})", state["state"], "done")
    status, content = ask("GET", f"{run}/result")
    _expect("the result", (status, content[:15]), (200, b"SQLite format 3"))
    _expect("DELETE", ask("DELETE", run)[0], 204)
    _expect("the deleted run", ask("GET", run)[0], 404)
