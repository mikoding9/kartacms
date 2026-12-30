"""Reads the manifest of a custom tool out of its process description (D-266, experimental).

A tool offers one process of OGC API - Processes 1.0. What Karta needs and the standard has
no word for stands in ``additionalParameters``, under names that begin with ``karta-``. The
rest of Karta knows the manifest only, so this is the one place that knows both.
``packages/schemas/tools/README.md`` has the rules, and ``describe`` in
``tools/karta_tool.py`` is the way back.
"""

from __future__ import annotations

from typing import Any

from karta_worker.tool_manifest import Wrong

__all__ = ["GEOPACKAGE", "GEOTIFF", "manifest_of"]

GEOPACKAGE = "application/geopackage+sqlite3"
GEOTIFF = "image/tiff; application=geotiff"
_KINDS = {"application/geopackage+sqlite3": "vector", "image/tiff": "raster"}


def _object(value: Any, where: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise Wrong(f"{where} must be an object")
    return value


def _extras(one: dict[str, Any], where: str) -> dict[str, list[Any]]:
    """Karta's own words, by name. Those it doesn't know are for somebody else."""
    where = f"{where}/additionalParameters"
    parameters = _object(one.get("additionalParameters", {}), where).get("parameters", [])
    if not isinstance(parameters, list):
        raise Wrong(f"{where}/parameters must be a list")
    found: dict[str, list[Any]] = {}
    for parameter in parameters:
        name = _object(parameter, f"{where}/parameters").get("name")
        value = parameter.get("value")
        if isinstance(name, str) and name.startswith("karta-"):
            if not isinstance(value, list) or name in found:
                raise Wrong(f"{where} must have {name[:80]} once, with a list as its value")
            found[name] = value
    return found


def _first(extras: dict[str, list[Any]], name: str, where: str) -> Any:
    if len(extras[name]) != 1:
        raise Wrong(f"{name} of {where} must have one value")
    return extras[name][0]


def _texts(one: dict[str, Any]) -> dict[str, Any]:
    return {name: one[name] for name in ("title", "description") if name in one}


def _media_type(schema: dict[str, Any]) -> str | None:
    media_type = schema.get("contentMediaType")
    return media_type.partition(";")[0].strip().lower() if isinstance(media_type, str) else None


def _value_schema(schema: dict[str, Any]) -> dict[str, Any]:
    """With exclusive limits as JSON Schema has them now: a number, not a yes."""
    found = dict(schema)
    for limit, exclusive in (("minimum", "exclusiveMinimum"), ("maximum", "exclusiveMaximum")):
        if isinstance(found.get(exclusive), bool):
            if found.pop(exclusive) and limit in found:
                found[exclusive] = found.pop(limit)
    if isinstance(found.get("items"), dict):
        found["items"] = _value_schema(found["items"])
    return found


def manifest_of(process: Any) -> dict[str, Any]:
    """The manifest, which :func:`karta_worker.tool_manifest.check_manifest` checks next."""
    process = _object(process, "the process description")
    own = _extras(process, "the process")
    if "karta-contract" not in own or "karta-source" not in own:
        raise Wrong("the process has no karta-contract and karta-source, so it isn't for Karta")
    for member, needed in (
        ("jobControlOptions", ("async-execute", "dismiss")),
        ("outputTransmission", ("value", "reference")),
    ):
        given = process.get(member)
        if not isinstance(given, list) or any(one not in given for one in needed):
            raise Wrong(f"{member} must have {' and '.join(needed)}")

    inputs: list[dict[str, Any]] = []
    properties: dict[str, Any] = {}
    required: list[str] = []
    for name, one in _object(process.get("inputs"), "inputs").items():
        where = f"inputs/{name[:80]}"
        extras = _extras(_object(one, where), where)
        schema = _object(one.get("schema"), f"{where}/schema")
        if one.get("maxOccurs", 1) != 1:
            raise Wrong(f"{where}/maxOccurs must be 1")
        needed = one.get("minOccurs", 1) != 0
        kind = _KINDS.get(_media_type(schema) or "")
        if kind:
            entry = {"name": name, "kind": kind, **_texts(one)}
            if "karta-geometry" in extras:
                entry["geometry"] = _first(extras, "karta-geometry", where)
            if "karta-when-absent" in extras:
                entry["whenAbsent"] = _first(extras, "karta-when-absent", where)
            if not needed:
                entry["required"] = False
            inputs.append(entry)
            continue
        value = _value_schema(schema)
        if "karta-field" in extras:
            at = value["items"] if isinstance(value.get("items"), dict) else value
            at["x-karta-field"] = _first(extras, "karta-field", where)
        properties[name] = {**value, **_texts(one)}
        if needed:
            required.append(name)

    contract = _first(own, "karta-contract", "the process")
    if not isinstance(contract, str) or not contract.isascii() or not contract.isdigit():
        raise Wrong("karta-contract must be a number written as a text")
    source = _first(own, "karta-source", "the process")
    inputs.sort(key=lambda entry: entry["name"] != source)
    if not inputs or inputs[0]["name"] != source:
        raise Wrong("karta-source must name an input that is a file")

    outputs = _object(process.get("outputs"), "outputs")
    _object(outputs.get("report"), "outputs/report")
    result = _object(outputs.get("result"), "outputs/result")
    layer = _extras(result, "outputs/result")
    if _media_type(_object(result.get("schema"), "outputs/result/schema")) != GEOPACKAGE:
        raise Wrong(f"outputs/result must be {GEOPACKAGE}")
    if "karta-geometry" not in layer:
        raise Wrong("outputs/result has no karta-geometry")
    output = {
        "geometry": _first(layer, "karta-geometry", "outputs/result"),
        "fields": layer.get("karta-fields", []),
    }
    if "karta-keeps-fields-of" in layer:
        output["keepsFieldsOf"] = _first(layer, "karta-keeps-fields-of", "outputs/result")

    params: dict[str, Any] = {"type": "object", "additionalProperties": False}
    if required:
        params["required"] = required
    manifest = {
        "contract": int(contract[:9]),
        "name": process.get("id"),
        "version": process.get("version"),
        **_texts(process),
        "inputs": inputs,
        "params": {**params, "properties": properties},
        "output": output,
    }
    if "karta-image" in own:
        manifest["image"] = _first(own, "karta-image", "the process")
    return manifest
