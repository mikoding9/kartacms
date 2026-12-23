"""The row-rule compiler (karta_worker/rules.py, D-098).

Unit tests for validation, casts and quoting, then the shared fixture runner:
every case in packages/schemas/rules/fixtures/row_rules.json runs against
PostgreSQL in a temporary table (KARTA_TEST_ADMIN_DATABASE_URL; skipped
without it). karta-app runs the same cases through compile.ts.
"""

from __future__ import annotations

import json
import os
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import psycopg
import pytest
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo

from karta_worker.rules import (
    LIMITS,
    MAX_UNION,
    RuleError,
    RuleLayer,
    attribute_kind,
    compile_rule,
    compile_rules,
    rule_problems,
)

FIXTURES = Path(__file__).resolve().parents[3] / "packages/schemas/rules/fixtures/row_rules.json"
if not FIXTURES.exists():  # the dev worker container mounts the worker's sources only
    pytest.skip("the shared rule fixtures are not mounted here", allow_module_level=True)
DATA = json.loads(FIXTURES.read_text(encoding="utf-8"))
COLUMNS = DATA["table"]["columns"]
LAYER = RuleLayer(COLUMNS, DATA["table"]["geometry"], 4326)


def text(rule: Any, layer: RuleLayer = LAYER) -> str:
    return compile_rule(rule, layer).as_string()


# --- Kinds -----------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("pg_type", "kind"),
    [
        ("integer", "number"),
        ("numeric(10,2)", "number"),
        ("double precision", "number"),
        ("character varying(20)", "text"),
        ("character(3)", "text"),
        ("character", "text"),
        ("citext", "text"),
        ("boolean", "boolean"),
        ("date", "date"),
        ("timestamp with time zone", "timestamptz"),
        ("timestamp(3) with time zone", "timestamptz"),
        ("timestamp without time zone", "timestamp"),
        ("timestamptz", "timestamp"),  # format_type never says this; as row-rule.ts
        ("uuid", "uuid"),
        ("integer[]", "other"),
        ("jsonb", "other"),
        (" Integer ", "number"),
    ],
)
def test_attribute_kind(pg_type: str, kind: str) -> None:
    assert attribute_kind(pg_type) == kind


# --- Validation ------------------------------------------------------------------------


@pytest.mark.parametrize("case", DATA["invalid"], ids=lambda c: c["name"])
def test_fixture_invalid_rules_are_refused(case: dict[str, Any]) -> None:
    assert rule_problems(case["rule"], COLUMNS)
    with pytest.raises(RuleError):
        compile_rule(case["rule"], LAYER)


@pytest.mark.parametrize("case", DATA["cases"], ids=lambda c: c["name"])
def test_fixture_valid_rules_pass_validation(case: dict[str, Any]) -> None:
    assert rule_problems(case["rule"], COLUMNS) == []


def test_problems_have_paths() -> None:
    rule = {"all": [{"attr": "id", "op": "eq", "value": 1}, {"attr": "id", "op": "eq"}]}
    assert rule_problems(rule, COLUMNS) == [("all[1].value", "is required")]
    rule = {"any": [{"attr": "day", "op": "in", "values": ["2024-01-01"]}]}
    assert rule_problems(rule, COLUMNS) == [("any[0].op", "cannot be used on “day”")]


def test_limits() -> None:
    many = {"all": [{"attr": "id", "op": "eq", "value": i} for i in range(51)]}
    assert any("51 conditions" in m for _, m in rule_problems(many, COLUMNS))
    values = {"attr": "id", "op": "in", "values": list(range(LIMITS["values"] + 1))}
    assert rule_problems(values, COLUMNS) == [("values", "must list at most 200 values")]
    long = {"attr": "name", "op": "eq", "value": "x" * 1001}
    assert rule_problems(long, COLUMNS) == [("value", "must be at most 1000 characters")]
    contains = {"attr": "name", "op": "contains", "value": "x" * 201}
    assert rule_problems(contains, COLUMNS)
    ring = [[i / 1000, 0] for i in range(1000)] + [[0, 0]]
    area = {"op": "intersects", "geometry": {"type": "Polygon", "coordinates": [ring]}}
    assert any("1001 polygon positions" in m for _, m in rule_problems(area, COLUMNS))


def test_values_must_be_json_numbers() -> None:
    assert rule_problems({"attr": "id", "op": "eq", "value": float("nan")}, COLUMNS)
    assert rule_problems({"attr": "id", "op": "eq", "value": False}, COLUMNS)
    assert rule_problems({"attr": "id", "op": "in", "values": [1, True]}, COLUMNS)


@pytest.mark.parametrize(
    ("value", "ok"),
    [
        ("2024-01-15T08:00:00Z", True),
        ("2024-01-15 08:00", True),
        ("2024-01-15T08:00:00.123456+0130", True),
        ("2024-01-15", True),
        ("2024-01-15T24:00:00Z", True),
        ("2024-01-15T24:00:01Z", False),
        ("2024-01-15T25:00:00Z", False),
        ("2024-02-30T00:00:00Z", False),
        ("2024-01-15T08", False),
        ("2024-01-15T08:00:00+25:00", False),
    ],
)
def test_timestamp_values(value: str, ok: bool) -> None:
    problems = rule_problems({"attr": "seen", "op": "eq", "value": value}, COLUMNS)
    assert (problems == []) is ok


def test_error_message_is_plain() -> None:
    with pytest.raises(RuleError) as e:
        compile_rule({"attr": "secret", "op": "eq", "value": 1}, LAYER)
    message = str(e.value)
    assert "“secret” is not an attribute" in message
    assert "select" not in message.lower()


def test_compile_rules_needs_a_list() -> None:
    with pytest.raises(RuleError):
        compile_rules({"attr": "id", "op": "eq", "value": 1}, LAYER)  # type: ignore[arg-type]
    assert compile_rules([], LAYER) is None


# --- Compiled SQL ----------------------------------------------------------------------


def test_integer_column_with_whole_numbers_casts_to_bigint() -> None:
    assert text({"attr": "id", "op": "eq", "value": 3}) == '(t."id" = (3)::bigint)'
    assert text({"attr": "id", "op": "eq", "value": 3.0}) == '(t."id" = (3)::bigint)'
    assert text({"attr": "id", "op": "lt", "value": 2.5}) == '(t."id" < (2.5)::numeric)'
    assert text({"attr": "id", "op": "gt", "value": -5}) == '(t."id" > ( -5)::bigint)'
    assert text({"attr": "id", "op": "in", "values": [1, 2]}).endswith("::bigint[]))")
    assert text({"attr": "id", "op": "in", "values": [1, 2.5]}) == (
        "(t.\"id\" = any(('{1,2.5}'::numeric[])::numeric[]))"
    )
    # Not an integer column: numeric even for whole numbers.
    assert text({"attr": "amount", "op": "eq", "value": 3}) == '(t."amount" = (3)::numeric)'
    # Beyond a safe integer, as Number.isSafeInteger: numeric.
    assert text({"attr": "big", "op": "eq", "value": 2**53}).endswith("::numeric)")


def test_floats_are_exact_decimals() -> None:
    assert text({"attr": "ratio", "op": "eq", "value": 0.1}) == '(t."ratio" = (0.1)::numeric)'


def test_identifiers_are_quoted() -> None:
    assert text({"attr": "Mixed Case", "op": "is_null"}) == '(t."Mixed Case" is null)'
    layer = RuleLayer([{"name": 'a"b', "type": "text"}], None, None)
    assert text({"attr": 'a"b', "op": "eq", "value": "x"}, layer) == ('(t."a""b" = (\'x\')::text)')


def test_values_are_quoted_literals() -> None:
    sneaky = "x'); drop table karta.layers; --"
    out = text({"attr": "name", "op": "eq", "value": sneaky})
    assert out == "(t.\"name\" = ('x''); drop table karta.layers; --')::text)"
    out = text({"attr": "name", "op": "in", "values": ["a", 'b"c', "NULL"]})
    assert '"NULL"' in out and out.endswith("::text[]))")


def test_contains_is_strpos_on_lower_case() -> None:
    assert text({"attr": "name", "op": "contains", "value": "50%_\\"}) == (
        "(strpos(lower(t.\"name\"), lower(( E'50%_\\\\')::text)) > 0)"
    )


def test_not_in_and_groups() -> None:
    assert text({"not": {"attr": "id", "op": "not_in", "values": [1]}}) == (
        '(not (t."id" is not null and not (t."id" = any((\'{1}\'::int2[])::bigint[]))))'
    )
    rule = {"any": [{"attr": "id", "op": "is_null"}, {"attr": "id", "op": "not_null"}]}
    assert text({"all": [rule]}) == '(((t."id" is null) or (t."id" is not null)))'


def test_intersects_transforms_to_the_layer_srid() -> None:
    area = {"type": "Polygon", "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 0]]]}
    rule = {"op": "intersects", "geometry": area}
    in_4326 = text(rule)
    assert in_4326.startswith('ST_Intersects(t."geom", (select ST_SetSRID(ST_GeomFromGeoJSON((')
    assert "ST_Transform" not in in_4326
    in_3857 = text(rule, RuleLayer(COLUMNS, "the geom", 3857))
    assert in_3857.startswith('ST_Intersects(t."the geom", (select ST_Transform(ST_SetSRID(')
    assert in_3857.endswith(", (3857)::integer)))")
    with pytest.raises(RuleError, match="no geometry"):
        text(rule, RuleLayer(COLUMNS, None, None))


def test_compile_rules_joins_with_and() -> None:
    rules = [{"attr": "id", "op": "eq", "value": 1}, {"attr": "name", "op": "is_null"}]
    out = compile_rules(rules, LAYER)
    assert out is not None
    assert out.as_string() == '((t."id" = (1)::bigint) and (t."name" is null))'


def test_a_union_of_teams_may_exceed_one_rules_limits() -> None:
    """D-166: the limits are on each team's rule, not on the union."""
    full = {"all": [{"attr": "id", "op": "eq", "value": i} for i in range(LIMITS["conditions"])]}
    union = {"any": [full, {"attr": "id", "op": "eq", "value": 7}]}
    assert rule_problems(union, COLUMNS)  # more than one rule may hold
    assert text(union) == f'({text(full)} or (t."id" = (7)::bigint))'
    deep: dict[str, Any] = {"attr": "id", "op": "is_null"}
    for _ in range(LIMITS["depth"] - 1):
        deep = {"not": deep}
    assert text({"any": [deep, full]})


def test_a_union_still_checks_every_teams_rule() -> None:
    full = {"all": [{"attr": "id", "op": "eq", "value": i} for i in range(LIMITS["conditions"])]}
    over = {"all": [*full["all"], {"attr": "id", "op": "is_null"}]}
    with pytest.raises(RuleError, match="51 conditions"):
        compile_rule({"any": [full, over]}, LAYER)
    with pytest.raises(RuleError, match="secret"):
        compile_rule({"any": [full, {"attr": "secret", "op": "is_null"}]}, LAYER)
    with pytest.raises(RuleError, match="conditions"):
        compile_rule({"any": [full] * (MAX_UNION + 1)}, LAYER)
    with pytest.raises(RuleError, match="conditions"):
        compile_rule({"all": [full, full]}, LAYER)  # only a union is exempt


# --- The shared fixtures against PostgreSQL -------------------------------------------

_TYPES = {c["type"] for c in COLUMNS}
assert _TYPES <= {
    "integer",
    "bigint",
    "numeric",
    "double precision",
    "real",
    "text",
    "boolean",
    "date",
    "timestamp with time zone",
    "uuid",
}


@pytest.fixture(scope="module")
def fixture_table() -> Iterator[psycopg.Connection]:
    url = os.environ.get("KARTA_TEST_ADMIN_DATABASE_URL")
    if not url:
        pytest.skip("set KARTA_TEST_ADMIN_DATABASE_URL to run the row-rule fixtures")
    # The kartaCMS database (with PostGIS), as the other database tests use.
    params = conninfo_to_dict(url)
    base = os.environ.get("KARTA_WORKER_DATABASE_URL") or os.environ.get("KARTA_DATABASE_URL")
    params["dbname"] = conninfo_to_dict(base).get("dbname", "karta") if base else "karta"
    with psycopg.connect(make_conninfo(**params), autocommit=True) as conn:
        geom = DATA["table"]["geometry"]
        # Column types come from the fixture file, checked against the list above.
        definitions = [
            sql.SQL("{} {}").format(sql.Identifier(c["name"]), sql.SQL(c["type"])) for c in COLUMNS
        ]
        definitions.append(sql.SQL("{} geometry(Geometry, 4326)").format(sql.Identifier(geom)))
        conn.execute(
            sql.SQL("CREATE TEMP TABLE rules_fixture ({})").format(sql.SQL(", ").join(definitions))
        )
        names = [c["name"] for c in COLUMNS]
        values = [
            sql.SQL("({})::{}").format(sql.Placeholder(), sql.SQL(c["type"])) for c in COLUMNS
        ]
        values.append(sql.SQL("ST_GeomFromText({}, 4326)").format(sql.Placeholder()))
        insert = sql.SQL("INSERT INTO rules_fixture ({}) VALUES ({})").format(
            sql.SQL(", ").join(sql.Identifier(n) for n in [*names, geom]),
            sql.SQL(", ").join(values),
        )
        for row in DATA["table"]["rows"]:
            params = [None if row[n] is None else str(row[n]) for n in names]
            conn.execute(insert, [*params, row[geom]])
        yield conn


@pytest.mark.parametrize("case", DATA["cases"], ids=lambda c: c["name"])
def test_fixture_case(fixture_table: psycopg.Connection, case: dict[str, Any]) -> None:
    condition = compile_rule(case["rule"], LAYER)
    rows = fixture_table.execute(
        sql.SQL("SELECT t.id FROM rules_fixture t WHERE {} ORDER BY t.id").format(condition)
    ).fetchall()
    assert [r[0] for r in rows] == case["matches"]


def test_a_whole_number_outside_real_is_compared_as_numeric() -> None:
    # jsonb gives 1e39 back as digits, so it arrives as an int.
    for value in (10**39, 10**400):
        rule = {"attr": "share", "op": "lt", "value": value}
        assert "::numeric" in text(rule)
        assert "::real" not in text(rule)
