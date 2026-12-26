"""Re-ingest helpers (D-117, D-118): plan choice, fit checks, style scan, messages, queue."""

from __future__ import annotations

import uuid
from contextlib import contextmanager
from typing import Any

import pytest

from karta_worker.queue import NOT_STARTED, JobQueue, short_reason
from karta_worker.tasks import vector_ingest as vi
from karta_worker.tasks.vector_ingest import IngestError, LayerPlan


def plan(name: str) -> LayerPlan:
    return LayerPlan(
        source="/vsis3/b/k",
        source_layer=name,
        driver="GPKG",
        name=name,
        geometry_type="Point",
        feature_count=1,
    )


ATTRS = [
    {"name": "karta_fid", "type": "bigint"},
    {"name": "name", "type": "character varying"},
    {"name": "population", "type": "integer"},
]


# --- Plan choice ------------------------------------------------------------------------


def test_choose_plan_by_exact_name_first() -> None:
    plans = [plan("Parks"), plan("parks"), plan("rivers")]
    assert vi.choose_plan(plans, "parks") is plans[1]
    assert vi.choose_plan(plans, "Parks") is plans[0]


def test_choose_plan_ignoring_case() -> None:
    plans = [plan("Parks Area"), plan("rivers")]
    assert vi.choose_plan(plans, "parks area") is plans[0]
    assert vi.choose_plan(plans, "RIVERS") is plans[1]


def test_choose_plan_the_only_one() -> None:
    plans = [plan("landmarks")]
    assert vi.choose_plan(plans, None) is plans[0]


def test_choose_plan_several_without_a_name() -> None:
    with pytest.raises(IngestError) as e:
        vi.choose_plan([plan("a"), plan("b"), plan("c")], None)
    assert str(e.value) == "The file holds several tables (a, b, c). Choose the one to load."


def test_choose_plan_unknown_name() -> None:
    with pytest.raises(IngestError) as e:
        vi.choose_plan([plan("a"), plan("b")], "x")
    assert str(e.value) == 'The file has no table named "x". It holds: a, b.'
    # A name is checked even when the file holds one table.
    with pytest.raises(IngestError, match='no table named "x"'):
        vi.choose_plan([plan("a")], "x")


def test_choose_plan_ambiguous_case() -> None:
    with pytest.raises(IngestError, match="no table named"):
        vi.choose_plan([plan("Parks"), plan("PARKS")], "parks")


# --- Geometry family -----------------------------------------------------------------------


def test_family_mismatch_message() -> None:
    assert vi.family_mismatch_message("line", "point") == (
        "The new data has line geometries; this layer draws points. Upload a file with "
        "point geometries, or add the file as a new layer."
    )
    assert "this layer draws polygons" in vi.family_mismatch_message("point", "polygon")
    assert "mixed geometries" in vi.family_mismatch_message("geometry", "line")


# --- Fit checks -------------------------------------------------------------------------------


def perm(rule: Any, action: str = "read") -> dict[str, Any]:
    return {"id": uuid.uuid4(), "team_id": uuid.uuid4(), "action": action, "row_filter": rule}


def test_rule_attributes_walks_groups() -> None:
    rule = {
        "all": [
            {"attr": "a", "op": "eq", "value": 1},
            {"any": [{"not": {"attr": "b", "op": "is_null"}}, {"attr": "c", "op": "in"}]},
            {"op": "intersects", "geometry": {"type": "Polygon", "coordinates": []}},
        ]
    }
    assert vi.rule_attributes(rule) == {"a", "b", "c"}


def test_check_fit_all_good() -> None:
    layer = {"feature_id_column": "karta_fid", "time_attribute": None}
    perms = [perm({"attr": "population", "op": "gt", "value": 10}), perm(None)]
    misfit = vi.check_fit(layer, perms, ATTRS)
    assert not misfit
    assert misfit.missing == [] and misfit.reset == []


def test_check_fit_removed_column_in_a_rule() -> None:
    bad = perm({"all": [{"attr": "district", "op": "eq", "value": "x"}]}, "export")
    ok = perm({"attr": "name", "op": "eq", "value": "x"})
    misfit = vi.check_fit({}, [bad, ok], ATTRS)
    assert misfit
    assert misfit.permissions == [
        {"id": str(bad["id"]), "team_id": str(bad["team_id"]), "action": "export"}
    ]
    assert misfit.missing == ["district"]
    assert misfit.reset == []


def test_check_fit_changed_type_counts_without_a_missing_column() -> None:
    # "name" is text now: "gt" is not an operator for text.
    rule = {"attr": "name", "op": "gt", "value": 3}
    misfit = vi.check_fit({}, [perm(rule)], ATTRS)
    assert len(misfit.permissions) == 1 and misfit.missing == []


def test_check_fit_feature_id_and_time() -> None:
    layer = {"feature_id_column": "code", "time_attribute": "observed"}
    misfit = vi.check_fit(layer, [], ATTRS)
    assert misfit
    assert (misfit.feature_id_column, misfit.time_attribute) == ("code", "observed")
    assert misfit.missing == ["code", "observed"]
    assert misfit.reset == ["feature_id_column", "time_attribute"]
    # karta_fid always exists in an uploaded table.
    assert not vi.check_fit({"feature_id_column": "karta_fid"}, [], [])


def test_misfit_message() -> None:
    misfit = vi.Misfit(
        permissions=[{"id": "1", "team_id": "r", "action": "read"}] * 2,
        missing=["district", "zone"],
        time_attribute="zone",
    )
    assert vi.misfit_message(misfit) == (
        'The new data lacks the columns "district", "zone", which this layer uses. '
        '2 row rules no longer fit. The time attribute "zone" is gone. '
        "To go ahead, replace again and allow removing what no longer fits."
    )
    one = vi.Misfit(permissions=[{"id": "1", "team_id": "r", "action": "read"}], missing=["a"])
    text = vi.misfit_message(one)
    assert 'lacks the column "a"' in text and "1 row rule no longer fits." in text
    fid = vi.misfit_message(vi.Misfit(missing=["code"], feature_id_column="code"))
    assert 'The feature-id column "code" is gone.' in fid
    assert fid.endswith(vi.REPLACE_HINT)


# --- Styles -------------------------------------------------------------------------------------


def test_style_columns_expressions_and_editor() -> None:
    spec = {
        "layers": [
            {
                "type": "circle",
                "filter": ["all", ["has", "kind"], ["==", ["get", "status"], "open"]],
                "paint": {
                    "circle-color": [
                        "match",
                        ["get", "category"],
                        "a",
                        "#f00",
                        "#000",
                    ],
                    "circle-radius": ["interpolate", ["linear"], ["get", "size"], 0, 1, 10, 5],
                },
                "layout": {"text-field": ["to-string", ["get", "label", ["properties"]]]},
            }
        ],
        "metadata": {
            "karta:editor": {
                "version": 1,
                "categorized": {"attribute": "landuse", "categories": []},
                "graduated": None,
                "label": {"attribute": "title", "font": "Noto Sans Regular"},
            },
            "other": {"attribute": "not-scanned"},
        },
    }
    # ["get", name, ["properties"]] reads the feature, as ["get", name] does.
    fields = {"kind", "status", "category", "size", "label", "landuse", "title"}
    assert vi.style_columns(spec) == fields
    # ["get", name, object] reads another object: not a column.
    other = {"layers": [{"layout": {"text-field": ["get", "x", ["literal", {"x": "a"}]]}}]}
    assert vi.style_columns(other) == set()
    assert vi.style_columns({}) == set()
    # Nested expressions are walked too.
    layer = {"id": "a", "type": "line", "paint": {"line-width": ["+", 1, ["get", "deep"]]}}
    assert vi.style_columns({"layers": [layer]}) == {"deep"}
    assert vi.style_columns(None) == set()


def test_style_warnings() -> None:
    styles = [
        {"id": uuid.UUID(int=1), "name": "Default", "spec": {"layers": [{"type": "fill"}]}},
        {
            "id": uuid.UUID(int=2),
            "name": "By district",
            "spec": {"layers": [{"paint": {"fill-color": ["get", "district"]}}]},
        },
        {
            "id": uuid.UUID(int=3),
            "name": "Labels",
            "spec": {"metadata": {"karta:editor": {"label": {"attribute": "name"}}}},
        },
    ]
    assert vi.style_warnings(styles, ATTRS) == [
        {"style_id": str(uuid.UUID(int=2)), "style_name": "By district", "columns": ["district"]}
    ]


def test_column_changes() -> None:
    old = [{"name": "karta_fid"}, {"name": "name"}, {"name": "district"}]
    added, removed = vi.column_changes(old, ATTRS)
    assert (added, removed) == (["population"], ["district"])
    assert vi.column_changes(ATTRS, ATTRS) == ([], [])


# --- Queue ---------------------------------------------------------------------------------------


class FakeConn:
    def __init__(self, log: list[tuple[str, Any]]) -> None:
        self.log = log

    def execute(self, query: str, params: Any = None) -> Any:
        self.log.append((" ".join(query.split()), params))

        class Cursor:
            rowcount = 1

            def fetchone(self) -> None:
                return None

        return Cursor()


def fake_connect(log: list[tuple[str, Any]]) -> Any:
    @contextmanager
    def connect() -> Any:
        yield FakeConn(log)

    return connect


JOB = {"id": "j1", "type": "vector_tile_build", "payload": {"job_id": "j1", "layer_id": "l"}}


def test_queue_stores_the_run_id() -> None:
    log: list[tuple[str, Any]] = []
    calls: list[tuple[str, Any]] = []

    def run_task(task: str, payload: Any) -> str:
        calls.append((task, payload))
        return "run-1"

    assert JobQueue(fake_connect(log), run_task).enqueue(JOB) == "run-1"
    assert calls == [("vector_tile_build", JOB["payload"])]
    ((query, params),) = log
    assert "SET hatchet_run_id = coalesce(hatchet_run_id, %s::text)" in query
    assert params == ("run-1", "j1")


def test_queue_failure_marks_the_job_failed_while_queued(
    caplog: pytest.LogCaptureFixture,
) -> None:
    log: list[tuple[str, Any]] = []

    def run_task(task: str, payload: Any) -> str:
        raise ConnectionError("hatchet  is\ndown")

    assert JobQueue(fake_connect(log), run_task).enqueue(JOB) is None
    ((query, params),) = log
    assert "status = 'failed'" in query and "status = 'queued'" in query
    # The reason is the operator's: it goes to the log only.
    assert params == (NOT_STARTED, "j1")
    assert "hatchet is down" in caplog.text


def test_queue_without_a_runner_records_the_failure() -> None:
    log: list[tuple[str, Any]] = []
    assert JobQueue(fake_connect(log), None).enqueue(JOB) is None
    assert log[0][1] == (NOT_STARTED, "j1")


def test_short_reason() -> None:
    assert short_reason("") == "unknown error"
    assert short_reason("x" * 400) == "x" * 299 + "…"
