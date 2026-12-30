"""What a custom tool says about itself, and the parameters it takes (D-260, experimental).

The rules are those of ``packages/schemas/tools/README.md``: the manifest's shape as
``tool_manifest.schema.json`` has it, then what a JSON Schema can't express. Its fixtures
run against this module too. ``tools/karta_tool.py`` is the same for the tool's side.
"""

from __future__ import annotations

import json
import math
from typing import Annotated, Any, Literal

from pydantic import AfterValidator, BaseModel, BeforeValidator, ConfigDict, Field, ValidationError

__all__ = ["MANIFEST_BYTES", "Wrong", "check_manifest", "check_params"]

MANIFEST_BYTES = 64 * 1024
TEXT_LENGTH = 1000


class Wrong(ValueError):
    """What is wrong with a manifest or with parameters, as the end of a sentence."""


def _is_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return False
    return isinstance(value, int) or math.isfinite(value)


def _is_whole(value: Any) -> bool:
    return _is_number(value) and (isinstance(value, int) or value.is_integer())


def _distinct(values: list[Any]) -> bool:
    """1 and 1.0 are the same value, 1 and true are not."""
    return len({(isinstance(value, bool), value) for value in values}) == len(values)


def _whole(value: Any) -> int:
    if not _is_whole(value):
        raise ValueError("must be a whole number")
    return int(value)


def _number(value: Any) -> Any:
    if not _is_number(value):
        raise ValueError("must be a number")
    return value


def _all_different(values: list[Any]) -> list[Any]:
    if not _distinct(values):
        raise ValueError("must not have a value twice")
    return values


# --- The shape (tool_manifest.schema.json) ------------------------------------------------

ToolName = Annotated[str, Field(pattern=r"\A[a-z][a-z0-9-]{0,62}\z")]
Name = Annotated[str, Field(pattern=r"\A[a-z][a-z0-9_]{0,62}\z")]
Title = Annotated[str, Field(min_length=1, max_length=200)]
Geometry = Literal["point", "line", "polygon"]
FieldType = Literal["text", "integer", "number", "boolean", "date", "timestamp"]
Number = Annotated[Any, BeforeValidator(_number)]
Length = Annotated[int, BeforeValidator(_whole), Field(ge=0, le=1000)]


class _Model(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class _Described(_Model):
    # Members that may be left out have a default of their type and not None: null is no
    # way to leave one out.
    title: Title = ""
    description: Annotated[str, Field(max_length=2000)] = ""


class Input(_Described):
    name: Name
    kind: Literal["vector", "raster"]
    geometry: Geometry = "point"
    required: bool = True
    when_absent: Annotated[str, Field(min_length=1, max_length=500)] = Field("", alias="whenAbsent")


class FieldOf(_Model):
    input: Name
    types: Annotated[list[FieldType], Field(min_length=1), AfterValidator(_all_different)] = []


class StringParam(_Described):
    type: Literal["string"]
    enum: Annotated[
        list[Annotated[str, Field(max_length=200)]], Field(min_length=1, max_length=100)
    ] = []
    default: Annotated[str, Field(max_length=TEXT_LENGTH)] = ""
    min_length: Length = Field(0, alias="minLength")
    max_length: Length = Field(0, alias="maxLength")
    field_of: FieldOf = Field(None, alias="x-karta-field")


class NumberParam(_Described):
    type: Literal["integer", "number"]
    enum: Annotated[list[Number], Field(min_length=1, max_length=100)] = []
    default: Number = 0
    minimum: Number = 0
    maximum: Number = 0
    exclusive_minimum: Number = Field(0, alias="exclusiveMinimum")
    exclusive_maximum: Number = Field(0, alias="exclusiveMaximum")


class BooleanParam(_Described):
    type: Literal["boolean"]
    default: bool = False


ScalarParam = StringParam | NumberParam | BooleanParam


class ListParam(_Described):
    type: Literal["array"]
    items: Annotated[ScalarParam, Field(discriminator="type")]
    min_items: Length = Field(0, alias="minItems")
    max_items: Annotated[Length, Field(ge=1)] = Field(alias="maxItems")
    unique_items: bool = Field(False, alias="uniqueItems")
    default: Annotated[list[Any], Field(max_length=1000)] = []


class Params(_Model):
    type: Literal["object"]
    closed: Annotated[bool, Field(alias="additionalProperties")]
    required: Annotated[list[str], Field(max_length=50)] = []
    properties: Annotated[
        dict[Name, Annotated[ScalarParam | ListParam, Field(discriminator="type")]],
        Field(max_length=50),
    ]


class OutputField(_Described):
    name: Name
    type: FieldType


class Output(_Model):
    geometry: Geometry
    keeps_fields_of: Name = Field("", alias="keepsFieldsOf")
    fields: Annotated[list[OutputField], Field(max_length=100)]


class Manifest(_Described):
    contract: Annotated[Literal[1], BeforeValidator(_whole)]
    name: ToolName
    version: Annotated[str, Field(min_length=1, max_length=64)]
    image: Annotated[str, Field(min_length=1, max_length=512)] = ""
    title: Title
    inputs: Annotated[list[Input], Field(min_length=1, max_length=10)]
    params: Params
    output: Output


# --- The rules a JSON Schema can't express ------------------------------------------------


def check_manifest(manifest: Any) -> None:
    """Raises :class:`Wrong` where the manifest breaks the contract."""
    try:
        size = len(json.dumps(manifest, allow_nan=False, ensure_ascii=False).encode())
    except (TypeError, ValueError, RecursionError) as e:
        raise Wrong("the manifest isn't JSON") from e
    if size > MANIFEST_BYTES:
        raise Wrong("the manifest is over 64 KB")
    try:
        read = Manifest.model_validate(manifest)
    except ValidationError as e:
        first = e.errors(include_url=False, include_input=False, include_context=False)[0]
        where = "/".join(str(step)[:80] for step in first["loc"]) or "the manifest"
        raise Wrong(f"{where}: {first['msg']}") from None
    _check_inputs(read.inputs)
    _check_params_schema(read, manifest["params"]["properties"])
    if read.output.keeps_fields_of:
        _vector_input(read, read.output.keeps_fields_of, "output/keepsFieldsOf")
    if not _distinct([field.name for field in read.output.fields]):
        raise Wrong("two of the output's fields have the same name")


def _check_inputs(inputs: list[Input]) -> None:
    if not _distinct([one.name for one in inputs]):
        raise Wrong("two inputs have the same name")
    if inputs[0].kind != "vector" or not inputs[0].required:
        raise Wrong("the first input must be vector and required")
    for one in inputs:
        given = one.model_fields_set
        if one.kind != "vector" and "geometry" in given:
            raise Wrong(f"the input {one.name} is a raster and can't have a geometry")
        if one.required and "when_absent" in given:
            raise Wrong(f"the input {one.name} is required, so whenAbsent makes no sense")


def _vector_input(manifest: Manifest, name: str, where: str) -> Input:
    for one in manifest.inputs:
        if one.name == name and one.kind == "vector":
            return one
    raise Wrong(f"{where} must name a vector input")


def _check_params_schema(manifest: Manifest, schemas: dict[str, Any]) -> None:
    params = manifest.params
    if params.closed:
        raise Wrong("params/additionalProperties must be false")
    if not _distinct(params.required):
        raise Wrong("params/required names a parameter twice")
    if any(name not in params.properties for name in params.required):
        raise Wrong("params/required names a parameter that doesn't exist")
    names = {one.name for one in manifest.inputs}
    for name, param in params.properties.items():
        where = f"params/properties/{name}"
        if name in names:
            raise Wrong(f"{where} has the name of an input")
        one = param.items if isinstance(param, ListParam) else param
        # The values as they came: the models are only for the shape.
        schema = schemas[name]
        _check_own_values(schema, where)
        if one is not param:
            _check_own_values(schema["items"], f"{where}/items")
        if isinstance(one, StringParam) and one.field_of is not None:
            source = _vector_input(manifest, one.field_of.input, f"{where}/x-karta-field")
            if name in params.required and not source.required:
                raise Wrong(f"{where} is required, but its input {source.name} is not")


def _check_own_values(schema: dict[str, Any], where: str) -> None:
    if "enum" in schema:
        for value in schema["enum"]:
            _check_value(value, schema, f"{where}/enum")
        if not _distinct(schema["enum"]):
            raise Wrong(f"{where}/enum has a value twice")
    if "default" in schema:
        _check_value(schema["default"], schema, f"{where}/default")


# --- Parameters ---------------------------------------------------------------------------

_LIMITS = {
    "minimum": (lambda value, limit: value >= limit, "at least"),
    "maximum": (lambda value, limit: value <= limit, "at most"),
    "exclusiveMinimum": (lambda value, limit: value > limit, "more than"),
    "exclusiveMaximum": (lambda value, limit: value < limit, "less than"),
}


def _check_value(value: Any, schema: dict[str, Any], where: str) -> Any:
    """The value as the tool gets it: 5.0 for an integer is 5."""
    kind = schema["type"]
    if kind == "array":
        least, most = int(schema.get("minItems", 0)), int(schema["maxItems"])
        if not isinstance(value, list) or not least <= len(value) <= most:
            raise Wrong(f"{where} must be a list of {least} to {most} values")
        items = [_check_value(one, schema["items"], f"a value of {where}") for one in value]
        if schema.get("uniqueItems") and not _distinct(items):
            raise Wrong(f"{where} has a value twice")
        return items
    if kind == "boolean":
        if not isinstance(value, bool):
            raise Wrong(f"{where} must be true or false")
        return value
    if kind == "string":
        least = int(schema.get("minLength", 0))
        most = int(schema.get("maxLength", TEXT_LENGTH))
        if not isinstance(value, str) or not least <= len(value) <= most:
            raise Wrong(f"{where} must be a text of {least} to {most} characters")
    else:
        if not (_is_whole if kind == "integer" else _is_number)(value):
            raise Wrong(f"{where} must be a {'whole ' if kind == 'integer' else ''}number")
        for name, (fits, words) in _LIMITS.items():
            if name in schema and not fits(value, schema[name]):
                raise Wrong(f"{where} must be {words} {schema[name]}")
        if kind == "integer":
            value = int(value)
    if "enum" in schema and value not in schema["enum"]:
        raise Wrong(f"{where} must be one of {', '.join(map(str, schema['enum']))}")
    return value


def check_params(manifest: dict[str, Any], params: Any) -> dict[str, Any]:
    """The parameters with the defaults of a checked manifest, or :class:`Wrong`."""
    schema = manifest["params"]
    if not isinstance(params, dict):
        raise Wrong("the parameters must be an object")
    for name in params:
        if name not in schema["properties"]:
            raise Wrong(f'there is no parameter "{str(name)[:80]}"')
    for name in schema.get("required", []):
        if name not in params:
            raise Wrong(f"{name} is missing")
    checked = {}
    for name, one in schema["properties"].items():
        if name in params:
            checked[name] = _check_value(params[name], one, name)
        elif "default" in one:
            checked[name] = _check_value(one["default"], one, name)
    return checked
