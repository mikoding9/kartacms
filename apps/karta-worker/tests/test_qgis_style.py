"""QGIS styles as Karta's (D-282): the shared fixture, and files that mean no good.

packages/schemas/rules/fixtures/qgis_styles.json is run by the panel's tests too, which
check that the form reads each style and writes the same layers.
"""

from __future__ import annotations

import json
import logging
import time
from pathlib import Path
from typing import Any

import pytest

from karta_worker.qgis_style import MAX_QML, NOTES, translate
from karta_worker.vector_files import style_columns_of, styles_args, styles_by_layer

FIXTURES = Path(__file__).resolve().parents[3] / "packages/schemas/rules/fixtures/qgis_styles.json"
if not FIXTURES.is_file():
    pytest.skip("the shared fixtures are not mounted here", allow_module_level=True)
CASES: list[dict[str, Any]] = json.loads(FIXTURES.read_text(encoding="utf-8"))

TEXT = [{"name": "kind", "type": "character varying", "source": "Kind"}]
WHOLE = [{"name": "kind", "type": "integer"}]
DECIMAL = [{"name": "kind", "type": "double precision"}]


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_shared_fixture(case: dict[str, Any]) -> None:
    spec, notes = translate(case["qml"], case["family"], case["columns"])
    assert notes == case["notes"]
    assert spec == case["spec"]
    assert set(notes) <= set(NOTES)


def options(**values: Any) -> str:
    found = "".join(f'<Option name="{k}" value="{v}"/>' for k, v in values.items())
    return f'<Option type="Map">{found}</Option>'


def symbol(kind: str, *layers: str, name: int | str = 0, alpha: Any = 1) -> str:
    return f'<symbol name="{name}" type="{kind}" alpha="{alpha}">{"".join(layers)}</symbol>'


def fill(color: str = "1,2,3,255", **values: Any) -> str:
    body = options(**{"color": color, "outline_color": "0,0,0,255", "outline_width": 1} | values)
    return f'<layer class="SimpleFill">{body}</layer>'


def line(color: str = "1,2,3,255", **values: Any) -> str:
    body = options(**{"line_color": color, "line_width": 1} | values)
    return f'<layer class="SimpleLine">{body}</layer>'


def qml(*symbols: str, kind: str = "singleSymbol", parts: str = "", attr: str = "Kind") -> str:
    return (
        f'<qgis><renderer-v2 type="{kind}" attr="{attr}">{parts}'
        f"<symbols>{''.join(symbols)}</symbols></renderer-v2></qgis>"
    )


def categories(
    values: list[Any],
    symbols: list[str],
    columns: list[dict[str, Any]] = TEXT,
    family: str = "line",
) -> tuple[dict[str, Any] | None, list[str]]:
    parts = "".join(f'<category symbol="{at}" value="{v}"/>' for at, v in enumerate(values))
    text = qml(*symbols, kind="categorizedSymbol", parts=f"<categories>{parts}</categories>")
    return translate(text, family, columns)


def classes(
    ranges: list[tuple[Any, Any]], columns: list[dict[str, Any]]
) -> tuple[dict[str, Any] | None, list[str]]:
    parts = "".join(
        f'<range symbol="{at}" lower="{low}" upper="{high}"/>'
        for at, (low, high) in enumerate(ranges)
    )
    symbols = [symbol("fill", fill(f"{at},0,0,255"), name=at) for at in range(len(ranges))]
    text = qml(*symbols, kind="graduatedSymbol", parts=f"<ranges>{parts}</ranges>")
    return translate(text, "polygon", columns)


def drawings(spec: dict[str, Any] | None) -> list[dict[str, Any]]:
    assert spec is not None
    return spec["metadata"]["karta:editor"]["drawings"]


# --- What the fixture leaves out --------------------------------------------------------


def test_many_categories_that_differ_take_the_common_look() -> None:
    symbols = [
        symbol("line", line(f"{at},0,0,255", line_width=2 if at == 3 else 1), name=at)
        for at in range(12)
    ]
    spec, notes = categories([f"v{at}" for at in range(12)], symbols)
    (drawing,) = drawings(spec)
    assert notes == ["differences"]
    assert drawing["lineWidth"] == 3.78
    assert len(drawing["categorized"]["categories"]) == 12


def test_outlines_alone_keep_their_colours_in_a_light_fill() -> None:
    symbols = [symbol("fill", line(f"{at},0,0,255"), name=at) for at in range(9)]
    spec, notes = categories([f"v{at}" for at in range(9)], symbols, family="polygon")
    (drawing,) = drawings(spec)
    assert notes == ["differences"]
    assert drawing["opacity"] == 0.25
    assert drawing["categorized"]["categories"][8] == {"value": "v8", "color": "#080000"}


def test_more_symbol_layers_than_drawings() -> None:
    symbols = [
        symbol("line", line(line_width=at + 3), line(f"{at},0,0,255"), name=at) for at in range(6)
    ]
    spec, notes = categories([f"v{at}" for at in range(6)], symbols)
    assert notes == ["symbol_layers"]
    (drawing,) = drawings(spec)
    assert drawing["lineWidth"] == 3.78


def test_more_categories_than_the_form_has() -> None:
    symbols = [symbol("line", line(f"{at},0,0,255"), name=at) for at in range(60)]
    spec, notes = categories([f"v{at}" for at in range(60)], symbols)
    assert notes == ["too_many"]
    assert len(drawings(spec)[0]["categorized"]["categories"]) == 50


def test_a_hidden_category_of_dates_is_drawn_and_said() -> None:
    parts = (
        '<categories><category symbol="0" value="2024-01-01"/>'
        '<category symbol="1" value="2024-01-02" render="false"/></categories>'
    )
    text = qml(
        symbol("line", line()),
        symbol("line", line(), name=1),
        kind="categorizedSymbol",
        parts=parts,
    )
    spec, notes = translate(text, "line", [{"name": "kind", "type": "date"}])
    assert notes == ["hidden_values"]
    assert drawings(spec)[0]["filter"] is None


def test_values_a_column_cannot_have_are_left_out() -> None:
    symbols = [symbol("line", line(f"{at},0,0,255"), name=at) for at in range(4)]
    spec, _notes = categories(["1", "two", "3.5", "NaN"], symbols, WHOLE)
    assert drawings(spec)[0]["categorized"]["categories"] == [{"value": 1, "color": "#000000"}]


def test_edges_of_whole_numbers_belong_to_the_class_below() -> None:
    ranges = [(0, 1), (1, 2), (2, 9)]
    spec, notes = classes(ranges, WHOLE)
    assert notes == []
    assert drawings(spec)[0]["graduated"]["breaks"] == [2, 3]
    spec, _notes = classes(ranges, DECIMAL)
    assert drawings(spec)[0]["graduated"]["breaks"] == [1, 2]


def test_more_classes_than_the_form_has() -> None:
    spec, notes = classes([(at, at + 1) for at in range(25)], DECIMAL)
    assert notes == ["too_many"]
    graduated = drawings(spec)[0]["graduated"]
    assert (graduated["classes"], len(graduated["breaks"]), len(graduated["colors"])) == (10, 9, 10)
    assert graduated["breaks"] == sorted(set(graduated["breaks"]))


@pytest.mark.parametrize(
    ("kind", "note"),
    [("nullSymbol", "renderer"), ("heatmapRenderer", "renderer"), ("RuleRenderer", "rules")],
)
def test_other_renderers(kind: str, note: str) -> None:
    assert translate(qml(symbol("line", line()), kind=kind), "line", []) == (None, [note])


def test_scales_become_zooms() -> None:
    text = qml(symbol("line", line())).replace(
        "<qgis>", '<qgis hasScaleBasedVisibilityFlag="1" minScale="500" maxScale="0">'
    )
    spec, _notes = translate(text, "line", [])
    (drawing,) = drawings(spec)
    assert drawing["minZoom"] == 19.1
    assert "maxZoom" not in drawing


# --- Files that mean no good --------------------------------------------------------------

LAUGHS = '<!DOCTYPE qgis [<!ENTITY a "ha"><!ENTITY b "&a;&a;&a;">]>'
OUTSIDE = '<!DOCTYPE qgis [<!ENTITY a SYSTEM "file:///etc/passwd">]>'
PARAMETER = '<!DOCTYPE qgis [<!ENTITY % a SYSTEM "http://localhost/x"> %a;]>'


@pytest.mark.parametrize(
    "text",
    [
        "",
        "not xml",
        "<qgis>",
        "<other/>",
        "<qgis/>",
        "<qgis><renderer-v2 type='singleSymbol'/></qgis>",
        *(doctype + qml(symbol("line", line())) for doctype in (LAUGHS, OUTSIDE, PARAMETER)),
        "<qgis><renderer-v2>" + "<a>" * 5000 + "</a>" * 5000 + "</renderer-v2></qgis>",
        "<qgis><renderer-v2>" + "<a/>" * 300_000 + "</renderer-v2></qgis>",
        qml(symbol("line", line("\x00"))),
        qml(symbol("line", line("&#0;"))),
        qml(symbol("line", line("\udcff"))),
        "x" * (MAX_QML + 1),
    ],
    ids=lambda text: repr(text[:30]),
)
def test_unreadable_styles(text: str) -> None:
    started = time.monotonic()
    assert translate(text, "line", []) == (None, ["unreadable"])
    assert time.monotonic() - started < 5


@pytest.mark.parametrize(
    "color",
    ["", "red", "1,2", "1,2,3,999", "-1,2,3", "1,2,x", "url(x)", "#12", "nan,1,1", "9" * 5000],
)
def test_colours_with_junk(color: str) -> None:
    spec, notes = translate(qml(symbol("fill", fill(color))), "polygon", [])
    assert (spec, "unreadable" in notes or "symbol_type" in notes) == (None, True)


@pytest.mark.parametrize("value", ["NaN", "inf", "-1e400", "1e308", "-5", "", "ten"])
def test_odd_numbers_stay_finite(value: str) -> None:
    text = qml(
        symbol(
            "line",
            line(line_width=value, offset=value, use_custom_dash=1, customdash=f"{value};{value}"),
            alpha=value,
        )
    )
    spec, _notes = translate(text, "line", [])
    if spec is not None:
        json.dumps(spec, allow_nan=False)
        assert 0 < spec["layers"][0]["paint"]["line-width"] <= 100


def test_odd_class_limits() -> None:
    spec, notes = classes([("nan", 1), (0, "inf"), (5, 1), ("", "")], DECIMAL)
    assert (spec, notes) == (None, ["unreadable"])


def test_many_categories_of_one_large_symbol() -> None:
    many = "".join(line() for _ in range(5000))
    parts = "".join(f'<category symbol="0" value="{at}"/>' for at in range(20_000))
    started = time.monotonic()
    text = qml(
        symbol("line", many), kind="categorizedSymbol", parts=f"<categories>{parts}</categories>"
    )
    spec, notes = translate(text, "line", TEXT)
    assert time.monotonic() - started < 5
    assert spec is not None
    assert "too_many" in notes


def test_a_style_that_is_too_large_for_the_form() -> None:
    values = [f"{at}" + "é" * 999 for at in range(50)]
    symbols = [symbol("line", line(f"{at},0,0,255"), name=at) for at in range(50)]
    assert categories(values, symbols) == (None, ["too_many"])


def test_mixed_geometry_keeps_the_starting_style() -> None:
    assert translate(qml(symbol("line", line())), "geometry", []) == (None, ["symbol_type"])
    assert translate(qml(symbol("line", line())), "point", []) == (None, ["symbol_type"])


def test_names_and_values_are_data() -> None:
    evil = "'); DROP TABLE x; --"
    columns = [{"name": 'a"b', "type": "text", "source": 'A"B'}]
    parts = f'<categories><category symbol="0" value="{evil}" label="&lt;script&gt;"/></categories>'
    text = qml(
        symbol("line", line()),
        kind="categorizedSymbol",
        parts=parts,
        attr="&quot;A&quot;&quot;B&quot;",
    )
    spec, _notes = translate(text, "line", columns)
    categorized = drawings(spec)[0]["categorized"]
    assert categorized["attribute"] == 'a"b'
    assert categorized["categories"][0]["value"] == evil


def test_nothing_is_logged(caplog: pytest.LogCaptureFixture) -> None:
    with caplog.at_level(logging.DEBUG):
        translate("<qgis>secret", "line", [])
    assert caplog.text == ""


# --- The table in the file -----------------------------------------------------------------


def report(*layers: dict[str, Any]) -> dict[str, Any]:
    return {"layers": list(layers)}


def test_the_table_of_styles_is_found() -> None:
    fields = [{"name": "f_table_name"}, {"name": "styleQML"}, {"name": "update_time"}]
    table = {"name": "layer_styles", "geometryFields": [], "fields": fields}
    assert style_columns_of(report(table)) == ["f_table_name", "styleQML", "update_time"]
    assert style_columns_of(report({**table, "fields": fields[:1]})) == []
    assert style_columns_of(report({**table, "geometryFields": [{"name": "geom"}]})) == []
    assert style_columns_of(report({**table, "name": "roads"})) == []
    assert style_columns_of({}) == []


def test_only_known_columns_are_asked_for() -> None:
    args = styles_args("/vsis3/b/k", ["f_table_name", "styleQML", 'x"; DROP', "update_time"], {})
    query = args[args.index("-sql") + 1]
    assert "DROP" not in query
    assert 'ORDER BY "update_time" DESC LIMIT' in query
    assert args[args.index("-if") + 1] == "GPKG"


def test_the_first_row_of_a_layer_is_taken() -> None:
    rows = [("a", "one"), ("a", "two"), ("b", None), (None, "x"), ("c", 5)]
    answer = report({"features": [{"properties": {"layer": n, "qml": q}} for n, q in rows]})
    assert styles_by_layer(answer) == {"a": "one", "b": "", "c": ""}
    assert styles_by_layer({}) == {}
