"""The worker's row-rule compiler (D-084, D-098).

A row rule reaches the worker as JSON (an export's payload), never as SQL. This
module checks it against the layer's registered attributes, then compiles it to
one SQL condition on the alias ``t``. It mirrors, case for case:

- ``packages/schemas/typescript/src/row-rule.ts`` (``validateRowRule``,
  ``attributeKind``, the operators per kind, ``ROW_RULE_LIMITS``);
- ``apps/karta-app/server/src/permissions/compile.ts`` (``compileRowRule``).

The shared fixtures in ``packages/schemas/rules/fixtures/row_rules.json`` run
through both compilers against PostgreSQL, so the two stay in step.

Rule 14: attribute and geometry names go through ``sql.Identifier``. Every
constant is a ``sql.Literal`` (quoted by psycopg) with a fixed cast chosen by
the attribute's kind, never by the stored type text. Literals rather than
placeholders, because the statement also runs inside ``ogr2ogr -sql``, which
takes one finished statement.

A null attribute never matches a comparison, ``in`` or ``not_in``; ``not`` is
SQL's, so ``not (t.c = 1)`` leaves null rows out too.
"""

from __future__ import annotations

import json
import math
import re
import struct
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from typing import Any

from psycopg import sql

__all__ = [
    "LIMITS",
    "MAX_UNION",
    "RuleError",
    "RuleLayer",
    "attribute_kind",
    "compile_rule",
    "compile_rules",
    "operators_for",
    "rule_problems",
    "union_problems",
    "validate_rule",
]

# Limits on one rule (D-084), as ROW_RULE_LIMITS.
LIMITS = {
    "conditions": 50,
    "vertices": 1000,
    "depth": 8,
    "values": 200,
    "string_length": 1000,
    "contains_length": 200,
}
# Most rules a union can join: one per team, as MAX_TEAMS_PER_USER (D-165).
MAX_UNION = 20


class RuleError(ValueError):
    """A rule that is malformed or does not fit the layer. The message is plain words."""


@dataclass(frozen=True, slots=True)
class RuleLayer:
    """What the compiler needs to know about a layer."""

    attributes: Sequence[Mapping[str, Any]]
    geometry_column: str | None = None
    srid: int | None = None


# --- Kinds and operators (row-rule.ts) -----------------------------------------------

_NUMBER_TYPES = frozenset({"smallint", "integer", "bigint", "real", "double precision"})
_TEXT_TYPES = frozenset({"text", "citext", "name"})

_COMPARE = ("eq", "ne", "lt", "le", "gt", "ge")
_ORDERED = ("eq", "ne", "lt", "le", "gt", "ge", "is_null", "not_null")
_OPERATORS: dict[str, tuple[str, ...]] = {
    "number": ("eq", "ne", "lt", "le", "gt", "ge", "in", "not_in", "is_null", "not_null"),
    "text": ("eq", "ne", "in", "not_in", "contains", "is_null", "not_null"),
    "boolean": ("eq", "ne", "is_null", "not_null"),
    "date": _ORDERED,
    "timestamp": _ORDERED,
    "timestamptz": _ORDERED,
    "uuid": ("eq", "ne", "in", "not_in", "is_null", "not_null"),
    "other": ("is_null", "not_null"),
}

_LEAF_KEYS: dict[str, tuple[str, ...]] = {
    **{op: ("attr", "op", "value") for op in _COMPARE},
    "in": ("attr", "op", "values"),
    "not_in": ("attr", "op", "values"),
    "is_null": ("attr", "op"),
    "not_null": ("attr", "op"),
    "contains": ("attr", "op", "value"),
    "intersects": ("op", "geometry"),
}


def attribute_kind(pg_type: str) -> str:
    """The family of a PostgreSQL type (``format_type`` text), as ``attributeKind``."""
    t = pg_type.strip().lower()
    if t.endswith("[]"):
        return "other"
    if t in _NUMBER_TYPES or t == "numeric" or t.startswith("numeric("):
        return "number"
    if t in _TEXT_TYPES or t.startswith("character varying") or t.startswith("character("):
        return "text"
    if t == "character":
        return "text"
    if t == "boolean":
        return "boolean"
    if t == "date":
        return "date"
    if (
        t.startswith("timestamp")
        and t.endswith("with time zone")
        and not t.endswith("without time zone")
    ):
        return "timestamptz"
    if t.startswith("timestamp"):
        return "timestamp"
    if t == "uuid":
        return "uuid"
    return "other"


def operators_for(kind: str) -> tuple[str, ...]:
    return _OPERATORS[kind]


# --- Validation (validateRowRule) ----------------------------------------------------

_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_TIMESTAMP = re.compile(
    r"^(\d{4})-(\d{2})-(\d{2})"
    r"(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?)?"
    r"(?:Z|[+-](\d{2})(?::?(\d{2}))?)?$"
)
_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)


def _is_number(value: Any) -> bool:
    """A JSON number: not a boolean (a Python bool is an int), and finite."""
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return True
    return isinstance(value, float) and math.isfinite(value)


def _valid_date(text: str) -> bool:
    try:
        date(int(text[0:4]), int(text[5:7]), int(text[8:10]))
    except ValueError:
        return False
    return True


def _valid_timestamp(text: str) -> bool:
    match = _TIMESTAMP.match(text)
    if not match or not _valid_date(text):
        return False
    hour, minute, second, off_h, off_m = (int(g) if g else 0 for g in match.groups()[3:])
    if hour == 24:  # ISO 8601 allows 24:00:00, as Date.parse does
        if minute or second:
            return False
    elif hour > 23 or minute > 59 or second > 59:
        return False
    return off_h <= 23 and off_m <= 59


def _value_problem(kind: str, value: Any) -> str | None:
    match kind:
        case "number":
            return None if _is_number(value) else "must be a number"
        case "text":
            if not isinstance(value, str):
                return "must be text"
            if len(value) > LIMITS["string_length"]:
                return f"must be at most {LIMITS['string_length']} characters"
            return None
        case "boolean":
            return None if isinstance(value, bool) else "must be true or false"
        case "date":
            ok = isinstance(value, str) and _DATE.match(value) and _valid_date(value)
            return None if ok else "must be a date, as YYYY-MM-DD"
        case "timestamp" | "timestamptz":
            ok = isinstance(value, str) and _valid_timestamp(value)
            return None if ok else "must be a date and time, as YYYY-MM-DDTHH:MM:SS"
        case "uuid":
            ok = isinstance(value, str) and _UUID.match(value)
            return None if ok else "must be a UUID"
    return "cannot be compared"


def _join(path: str, key: str | int) -> str:
    if isinstance(key, int):
        return f"{path}[{key}]"
    return f"{path}.{key}" if path else key


def _kinds(attributes: Iterable[Mapping[str, Any]]) -> dict[str, str]:
    return {str(a["name"]): attribute_kind(str(a.get("type") or "")) for a in attributes}


def rule_problems(value: Any, attributes: Iterable[Mapping[str, Any]]) -> list[tuple[str, str]]:
    """Every problem with a rule for one layer, as (path, message); empty when valid."""
    by_name = _kinds(attributes)
    errors: list[tuple[str, str]] = []
    conditions = 0
    vertices = 0

    def fail(path: str, message: str) -> None:
        if len(errors) < 50:
            errors.append((path, message))

    def extra_keys(node: Mapping[str, Any], allowed: Sequence[str], path: str) -> None:
        for key in node:
            if key not in allowed:
                fail(_join(path, str(key)), "is not allowed here")

    def check_ring(ring: Any, path: str) -> None:
        nonlocal vertices
        if not isinstance(ring, list) or len(ring) < 4:
            fail(path, "must be a closed ring of at least 4 positions")
            return
        for i, pos in enumerate(ring):
            if not isinstance(pos, list) or len(pos) != 2 or not all(_is_number(n) for n in pos):
                fail(_join(path, i), "must be [longitude, latitude]")
                continue
            lon, lat = pos
            if lon < -180 or lon > 180 or lat < -90 or lat > 90:
                fail(_join(path, i), "must be a WGS84 longitude and latitude")
        vertices += len(ring)
        first, last = ring[0], ring[-1]
        if (
            isinstance(first, list)
            and isinstance(last, list)
            and (first[:1] != last[:1] or first[1:2] != last[1:2])
        ):
            fail(path, "must end where it starts")

    def check_polygon(coords: Any, path: str) -> None:
        if not isinstance(coords, list) or not coords:
            fail(path, "must be a list of rings")
            return
        for i, ring in enumerate(coords):
            check_ring(ring, _join(path, i))

    def check_geometry(geometry: Any, path: str) -> None:
        if not isinstance(geometry, dict):
            fail(path, "must be a GeoJSON Polygon or MultiPolygon")
            return
        extra_keys(geometry, ("type", "coordinates"), path)
        coords_path = _join(path, "coordinates")
        kind = geometry.get("type")
        if kind == "Polygon":
            check_polygon(geometry.get("coordinates"), coords_path)
        elif kind == "MultiPolygon":
            polygons = geometry.get("coordinates")
            if not isinstance(polygons, list) or not polygons:
                fail(coords_path, "must be a list of polygons")
            else:
                for i, p in enumerate(polygons):
                    check_polygon(p, _join(coords_path, i))
        else:
            fail(_join(path, "type"), "must be Polygon or MultiPolygon")

    def check_leaf(node: dict[str, Any], path: str) -> None:
        nonlocal conditions
        conditions += 1
        op = node.get("op")
        if not isinstance(op, str) or op not in _LEAF_KEYS:
            fail(_join(path, "op"), "is not a known operator")
            return
        extra_keys(node, _LEAF_KEYS[op], path)
        if op == "intersects":
            check_geometry(node.get("geometry"), _join(path, "geometry"))
            return
        attr = node.get("attr")
        if not isinstance(attr, str) or not attr:
            fail(_join(path, "attr"), "must name an attribute")
            return
        kind = by_name.get(attr)
        if kind is None:
            fail(_join(path, "attr"), f"“{attr}” is not an attribute of this layer")
            return
        if op not in _OPERATORS[kind]:
            fail(_join(path, "op"), f"cannot be used on “{attr}”")
            return
        if op in ("in", "not_in"):
            values = node.get("values")
            values_path = _join(path, "values")
            if not isinstance(values, list) or not values:
                fail(values_path, "must list at least one value")
            elif len(values) > LIMITS["values"]:
                fail(values_path, f"must list at most {LIMITS['values']} values")
            else:
                for i, v in enumerate(values):
                    problem = _value_problem(kind, v)
                    if problem:
                        fail(_join(values_path, i), problem)
        elif op == "contains":
            v = node.get("value")
            if not isinstance(v, str) or not v or len(v) > LIMITS["contains_length"]:
                fail(
                    _join(path, "value"),
                    f"must be text of 1 to {LIMITS['contains_length']} characters",
                )
        elif op not in ("is_null", "not_null"):
            if "value" not in node:
                fail(_join(path, "value"), "is required")
            else:
                problem = _value_problem(kind, node["value"])
                if problem:
                    fail(_join(path, "value"), problem)

    def walk(node: Any, path: str, depth: int) -> None:
        if not isinstance(node, dict):
            fail(path, "must be a condition or a group")
            return
        if depth > LIMITS["depth"]:
            fail(path, f"nests deeper than {LIMITS['depth']} levels")
            return
        for group in ("all", "any"):
            if group in node:
                extra_keys(node, (group,), path)
                items = node[group]
                if not isinstance(items, list) or not items:
                    fail(_join(path, group), "must hold at least one condition")
                    return
                for i, item in enumerate(items):
                    walk(item, _join(_join(path, group), i), depth + 1)
                return
        if "not" in node:
            extra_keys(node, ("not",), path)
            walk(node["not"], _join(path, "not"), depth + 1)
            return
        check_leaf(node, path)

    walk(value, "", 1)
    if conditions > LIMITS["conditions"]:
        fail("", f"has {conditions} conditions; at most {LIMITS['conditions']} are allowed")
    if vertices > LIMITS["vertices"]:
        fail("", f"has {vertices} polygon positions; at most {LIMITS['vertices']} are allowed")
    return errors


def union_problems(value: Any, attributes: Sequence[Mapping[str, Any]]) -> list[tuple[str, str]]:
    """As :func:`rule_problems`, but ``value`` may also be a union of teams' rules (D-166).

    A person in several teams reads ``{"any": [rule, …]}``, one rule per team.
    The limits are on each team's rule, so the union as a whole may exceed them.
    """
    problems = rule_problems(value, attributes)
    if not problems or not isinstance(value, dict) or set(value) != {"any"}:
        return problems
    rules = value["any"]
    if not isinstance(rules, list) or not 2 <= len(rules) <= MAX_UNION:
        return problems
    for i, rule in enumerate(rules):
        own = rule_problems(rule, attributes)
        if own:
            return [(f"any[{i}].{p}" if p else f"any[{i}]", m) for p, m in own]
    return []


def validate_rule(value: Any, attributes: Sequence[Mapping[str, Any]]) -> None:
    """Raise :class:`RuleError` with the first few problems, in plain words."""
    problems = union_problems(value, attributes)
    if problems:
        shown = "; ".join(f"{p} {m}" if p else m for p, m in problems[:3])
        more = f" (and {len(problems) - 3} more)" if len(problems) > 3 else ""
        raise RuleError(f"A row rule does not fit the layer: {shown}{more}.")


# --- Compilation (compile.ts) --------------------------------------------------------

_COMPARE_SQL = {
    "eq": sql.SQL("="),
    "ne": sql.SQL("<>"),
    "lt": sql.SQL("<"),
    "le": sql.SQL("<="),
    "gt": sql.SQL(">"),
    "ge": sql.SQL(">="),
}
# The cast of a constant compared with an attribute of this kind; fixed text only.
_CAST = {
    "number": ("numeric", "numeric[]"),
    "text": ("text", "text[]"),
    "boolean": ("boolean", "boolean[]"),
    "date": ("date", "date[]"),
    "timestamp": ("timestamp", "timestamp[]"),
    "timestamptz": ("timestamptz", "timestamptz[]"),
    "uuid": ("uuid", "uuid[]"),
}
_BIGINT = ("bigint", "bigint[]")
_INTEGER_TYPES = frozenset({"smallint", "integer", "bigint"})
_INTEGER_TEXT = re.compile(r"^[+-]?\d{1,18}$")
_MAX_SAFE_INTEGER = 2**53 - 1


_REAL = ("real", "real[]")


def _fits_real(value: Any) -> bool:
    """Whether PostgreSQL can cast a number to real, as ``fitsReal`` in compile.ts."""
    try:
        (real,) = struct.unpack("f", struct.pack("f", float(value)))
    except OverflowError:
        return False
    return real != 0 or value == 0


def _is_integer(value: Any) -> bool:
    """A whole number that fits a bigint, as ``isInteger`` in compile.ts (Number.isSafeInteger)."""
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return abs(value) <= _MAX_SAFE_INTEGER
    if isinstance(value, float):
        return value.is_integer() and abs(value) <= _MAX_SAFE_INTEGER
    return isinstance(value, str) and bool(_INTEGER_TEXT.match(value))


def _number(value: Any, as_integer: bool) -> int | Decimal:
    """A JSON number as psycopg should quote it: exact, never through a float's binary form."""
    if as_integer:
        return int(value)
    return Decimal(repr(value)) if isinstance(value, float) else Decimal(value)


def _constant(value: Any, cast: str) -> sql.Composable:
    # Parenthesised, so a negative number or an array literal takes the cast whole.
    return sql.SQL("({})::{}").format(sql.Literal(value), sql.SQL(cast))


def compile_rule(
    rule: Any,
    attributes: Sequence[Mapping[str, Any]] | RuleLayer,
    *,
    geometry_column: str | None = None,
    srid: int | None = None,
) -> sql.Composable:
    """Validate a rule for the layer, then compile it to one condition on alias ``t``.

    ``attributes`` is the layer's registered attributes (``name``, ``type``), or
    a :class:`RuleLayer`. ``intersects`` needs the geometry column and its SRID.
    ``rule`` may be a union of several teams' rules (:func:`union_problems`).
    Raises :class:`RuleError` for a rule that does not fit.
    """
    if isinstance(attributes, RuleLayer):
        layer = attributes
    else:
        layer = RuleLayer(attributes, geometry_column, srid)
    validate_rule(rule, layer.attributes)
    kinds = _kinds(layer.attributes)
    integer_columns = {
        str(a["name"])
        for a in layer.attributes
        if str(a.get("type") or "").strip().lower() in _INTEGER_TYPES
    }

    real_columns = {
        str(a["name"])
        for a in layer.attributes
        if str(a.get("type") or "").strip().lower() == "real"
    }

    def column(attr: str) -> sql.Composable:
        return sql.SQL("t.{}").format(sql.Identifier(attr))

    def number_casts(attr: str, values: Sequence[Any]) -> tuple[tuple[str, str], bool]:
        # Whole numbers against an integer column are cast to bigint, so the
        # column's own btree index can be used; numeric would prevent that.
        whole = attr in integer_columns and all(_is_integer(v) for v in values)
        if whole:
            return _BIGINT, True
        # Against a real column the cast is to real: its 0.1 is not the numeric 0.1.
        real = attr in real_columns and all(_fits_real(v) for v in values)
        return (_REAL if real else _CAST["number"]), False

    def walk(node: dict[str, Any]) -> sql.Composable:
        if "all" in node:
            return sql.SQL("({})").format(sql.SQL(" and ").join(walk(n) for n in node["all"]))
        if "any" in node:
            return sql.SQL("({})").format(sql.SQL(" or ").join(walk(n) for n in node["any"]))
        if "not" in node:
            return sql.SQL("(not {})").format(walk(node["not"]))
        op = node["op"]
        if op == "intersects":
            if not layer.geometry_column or not layer.srid:
                raise RuleError("The layer has no geometry to compare with an area.")
            area = sql.SQL("ST_SetSRID(ST_GeomFromGeoJSON({}), 4326)").format(
                _constant(json.dumps(node["geometry"]), "text")
            )
            if int(layer.srid) != 4326:
                area = sql.SQL("ST_Transform({}, {})").format(
                    area, _constant(int(layer.srid), "integer")
                )
            # A scalar subquery: the polygon is built once per statement, not per row.
            return sql.SQL("ST_Intersects(t.{}, (select {}))").format(
                sql.Identifier(layer.geometry_column), area
            )
        attr = node["attr"]
        ref = column(attr)
        kind = kinds[attr]
        if op == "is_null":
            return sql.SQL("({} is null)").format(ref)
        if op == "not_null":
            return sql.SQL("({} is not null)").format(ref)
        if op == "contains":
            return sql.SQL("(strpos(lower({}), lower({})) > 0)").format(
                ref, _constant(node["value"], "text")
            )
        if op in ("in", "not_in"):
            values = list(node["values"])
            if attr in real_columns:
                # A real column never holds the others; an empty list would
                # answer false, not unknown, for a null.
                values = [v for v in values if _fits_real(v)] or values
            if kind == "number":
                (_, many), whole = number_casts(attr, values)
                values = [_number(v, whole) for v in values]
            else:
                _, many = _CAST[kind]
            # One array constant, not one per value.
            array = _constant(values, many)
            if op == "in":
                return sql.SQL("({} = any({}))").format(ref, array)
            return sql.SQL("({} is not null and not ({} = any({})))").format(ref, ref, array)
        value = node["value"]
        if kind == "number":
            (one, _), whole = number_casts(attr, [value])
            value = _number(value, whole)
        else:
            one, _ = _CAST[kind]
        return sql.SQL("({} {} {})").format(ref, _COMPARE_SQL[op], _constant(value, one))

    return walk(rule)


def compile_rules(
    rules: Sequence[Any],
    attributes: Sequence[Mapping[str, Any]] | RuleLayer,
    *,
    geometry_column: str | None = None,
    srid: int | None = None,
) -> sql.Composable | None:
    """Several rules joined with AND; ``None`` when there are none."""
    if not isinstance(rules, list | tuple):
        raise RuleError("The rules must be a list.")
    parts = [compile_rule(r, attributes, geometry_column=geometry_column, srid=srid) for r in rules]
    if not parts:
        return None
    return sql.SQL("({})").format(sql.SQL(" and ").join(parts))
