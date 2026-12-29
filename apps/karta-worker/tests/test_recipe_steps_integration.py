"""Each step of a recipe against PostGIS, with results worked out by hand (D-253).

Needs KARTA_TEST_INGEST=true, KARTA_TEST_ADMIN_DATABASE_URL and KARTA_WORKER_DATABASE_URL,
as the other database tests of the worker. No GDAL, no storage, no Hatchet.
"""

from __future__ import annotations

import math
import random
import re
from collections.abc import Iterator
from datetime import UTC, date, datetime
from decimal import Decimal
from typing import Any

import pytest
from psycopg import sql
from recipe_env import Env, box, geodesic, needs_database

from karta_worker import recipes

pytestmark = needs_database

ODD = "Größe (m²); \"drop\" table 'x' %s {}"


@pytest.fixture(scope="module")
def env() -> Iterator[Env]:
    e = Env()
    try:
        yield e
    finally:
        e.cleanup()


def eq(attr: str, value: Any, op: str = "eq") -> dict[str, Any]:
    return {"attr": attr, "op": op, "value": value}


def vertices(wkt: str) -> list[tuple[float, float]]:
    return [(float(x), float(y)) for x, y in re.findall(r"(-?[\d.]+(?:e-?\d+)?) (-?[\d.]+)", wkt)]


def fids(rows: list[dict[str, Any]]) -> list[int]:
    return [r["karta_fid"] for r in rows]


# --- The source, and filter ----------------------------------------------------------------


def test_no_steps_copies_the_layer(env: Env) -> None:
    source = env.source([("POINT(1 2)", "a"), ("POINT(3 4)", None)], "Point", {"name": "text"})
    assert env.made(source) == [
        {"karta_fid": 1, "name": "a", "wkt": "POINT(1 2)"},
        {"karta_fid": 2, "name": None, "wkt": "POINT(3 4)"},
    ]


def test_filter(env: Env) -> None:
    rows = [("POINT(0 0)", 1, "x"), ("POINT(1 0)", 2, "y"), ("POINT(2 0)", None, "x")]
    source = env.source(rows, "Point", {"n": "integer", ODD: "text"})
    assert fids(env.made(source, {"tool": "filter", "where": eq("n", 2, "lt")})) == [1]
    assert fids(env.made(source, {"tool": "filter", "where": eq(ODD, "x")})) == [1, 3]
    area = {"type": "Polygon", "coordinates": [[[0.5, -1], [3, -1], [3, 1], [0.5, 1], [0.5, -1]]]}
    rule = {"all": [{"op": "intersects", "geometry": area}, {"not": eq("n", 9)}]}
    assert fids(env.made(source, {"tool": "filter", "where": rule})) == [2]
    assert env.made(source, {"tool": "filter", "where": eq(ODD, "'; DROP TABLE x; --")}) == []


def test_null_and_empty_shapes_are_left_out(env: Env) -> None:
    source = env.source([None, "POLYGON EMPTY", box(0, 0, 1, 1)])
    result = env.make(source, [{"tool": "buffer", "distance": 1}])
    assert result["step_counts"] == [1, 1]
    assert fids(env.features(result["layer_ids"][0])) == [3]
    # On the other side they match nothing.
    here = env.source(["POINT(0.5 0.5)", "POINT(9 9)"], "Point")
    step = {"tool": "join", "layer": source, "relation": "intersects"}
    rows = env.made(here, {**step, "stats": [{"op": "count", "as": "n"}]})
    assert [r["n"] for r in rows] == [1, 0]


def test_invalid_shapes_are_repaired_and_counted(env: Env) -> None:
    bow_tie = "POLYGON((0 0,2 2,2 0,0 2,0 0))"
    # Two parts that overlap: both areas stay, the overlap is no hole.
    overlap = "MULTIPOLYGON(((10 0,12 0,12 2,10 2,10 0)),((11 0,13 0,13 2,11 2,11 0)))"
    spike = "POLYGON((20 0,21 0,21 1,21 5,21 1,20 1,20 0))"
    flat = "POLYGON((30 0,31 0,30 0,30 0))"  # nothing is left of it
    source = env.source([bow_tie, overlap, spike, flat, box(40, 0, 41, 1)], "Geometry")
    # A mixed layer, so the family is each feature's own.
    result = env.make(source, [])
    assert (result["repaired"], result["step_counts"]) == (3, [4])
    layer = result["layer_ids"][0]
    areas = dict(zip(fids(env.features(layer)), env.measure(layer, "ST_Area(geom)"), strict=True))
    assert areas[1] == pytest.approx(2)
    assert areas[2] == pytest.approx(6)
    assert areas[3] == pytest.approx(1)
    assert areas[5] == 1
    assert all(env.measure(layer, "ST_IsValid(geom)"))
    # In the other layer of a step they are repaired and counted too.
    points = env.source(["POINT(11.5 1)", "POINT(1 0.2)"], "Point")
    result = env.make(points, [{"tool": "clip", "layer": source}])
    assert (result["repaired"], result["step_counts"]) == (3, [2, 1])


def test_other_coordinate_systems(env: Env) -> None:
    # EPSG:3857 of 10 E is 1113194.9079; the latitude of y = 6446275.841 is 50 N.
    mercator = env.source(["POINT Z (1113194.90793 6446275.84102 7)"], "PointZ", srid=3857)
    (row,) = env.made(mercator)
    ((x, y),) = vertices(row["wkt"])
    assert (x, y) == (pytest.approx(10, abs=1e-8), pytest.approx(50, abs=1e-8))
    # UTM 32N: its central meridian is 9 E, its false easting 500 km.
    zone = env.source([box(400000, 0, 600000, 100000)], srid=25832)
    points = env.source(["POINT(9 0.5)", "POINT(12 0.5)"], "Point")
    step = {"tool": "select", "layer": zone, "relation": "within", "keep": "matching"}
    assert fids(env.made(points, step)) == [1]
    step = {"tool": "select", "layer": points, "relation": "contains", "keep": "matching"}
    assert fids(env.made(zone, step)) == [1]


# --- Buffer --------------------------------------------------------------------------------


@pytest.mark.parametrize("lat", [0.0, 60.0, -75.0])
@pytest.mark.parametrize("distance", [10, 2500.5, 300_000])
def test_buffer_of_a_point_is_a_circle_on_the_spheroid(
    env: Env, lat: float, distance: float
) -> None:
    source = env.source([f"POINT(10 {lat})"], "Point")
    result = env.make(source, [{"tool": "buffer", "distance": distance}])
    layer = result["layer_ids"][0]
    (row,) = env.features(layer)
    corners = vertices(row["wkt"])
    assert len(corners) == 33
    for corner in corners:
        assert geodesic((10, lat), corner) == pytest.approx(distance, rel=1e-4, abs=1e-3)
    assert env.layer(layer)["geometry_type"] == "MultiPolygon"


def test_known_geodesic_lengths() -> None:
    # A degree of longitude on the equator, and of latitude from 60 N (GeographicLib).
    assert geodesic((0, 0), (1, 0)) == pytest.approx(111319.4908, abs=1e-3)
    assert geodesic((0, 60), (0, 61)) == pytest.approx(111421.6, abs=1)
    assert geodesic((0, 60), (1, 60)) == pytest.approx(55799.5, abs=1)


@pytest.mark.parametrize("lat", [0.0, 60.0])
@pytest.mark.parametrize("width", [0.5, 20.0])
@pytest.mark.parametrize("distance", [1000, 80_000])
def test_buffer_of_a_line_reaches_as_far_to_both_sides(
    env: Env, lat: float, width: float, distance: int
) -> None:
    """Also of a wide one: PostGIS's own buffer uses World Mercator there."""
    source = env.source([f"LINESTRING(0 {lat},{width} {lat})"], "LineString")
    layer = env.make(source, [{"tool": "buffer", "distance": distance}])["layer_ids"][0]
    middle = width / 2
    cut = (
        f"ST_Intersection(geom, ST_SetSRID('LINESTRING({middle} -10,{middle} 70)'::geometry,4326))"
    )
    (south, north) = env.measure(layer, f"ST_YMin({cut})") + env.measure(layer, f"ST_YMax({cut})")
    for edge in (south, north):
        # The nearest point of a parallel is not quite the one on the same meridian.
        assert geodesic((middle, lat), (middle, edge)) == pytest.approx(distance, rel=0.012)
    (west,) = env.measure(layer, "ST_XMin(geom)")
    assert geodesic((0, lat), (west, lat)) == pytest.approx(distance, rel=0.005)


def test_buffer_of_an_area_keeps_it_and_shrinks_its_holes(env: Env) -> None:
    ring = box(0, 0, 0.4, 0.4)[:-1] + ",(0.1 0.1,0.3 0.1,0.3 0.3,0.1 0.3,0.1 0.1))"
    small = env.source([ring, "POLYGON((0 0,3 0,3 3,0 3,0 0),(1 1,2 1,2 2,1 2,1 1))"])
    metres = geodesic((0, 0), (0.01, 0))
    layer = env.make(small, [{"tool": "buffer", "distance": metres}])["layer_ids"][0]
    sizes = env.measure(layer, "ST_XMax(geom)")
    assert sizes == [pytest.approx(0.41, abs=2e-5), pytest.approx(3.01, abs=2e-5)]
    holes = env.measure(layer, "ST_Area(ST_MakePolygon(ST_InteriorRingN(ST_GeometryN(geom,1),1)))")
    assert holes == [pytest.approx(0.18**2, rel=2e-3), pytest.approx(0.98**2, rel=2e-3)]


def test_buffer_across_the_180th_meridian_and_a_pole(env: Env) -> None:
    source = env.source(["POINT(179.99 -17)", "POINT(0 89.9)", "POINT(30 -90)"], "Point")
    layer = env.make(source, [{"tool": "buffer", "distance": 50_000}])["layer_ids"][0]
    # Its area is a circle's of 32 corners, not a band around the world.
    circle = 0.5 * 32 * math.sin(2 * math.pi / 32) * 50_000**2
    for area in env.measure(layer, "ST_Area(geom::geography)"):
        assert area == pytest.approx(circle, rel=2e-3)
    west, east = "ST_Point(-179.9, -17, 4326)", "ST_Point(179.9, -17, 4326)"
    far = "ST_Point(0, -17, 4326)"
    for place, inside in ((west, True), (east, True), (far, False)):
        assert env.measure(layer, f"ST_Intersects(geom, {place})")[0] is inside
    pole = "ST_Point(100, 89.95, 4326)"
    assert env.measure(layer, f"ST_Intersects(geom, {pole})") == [False, True, False]
    assert all(env.measure(layer, "ST_IsValid(geom)"))


def test_buffer_of_mixed_and_multi_types(env: Env) -> None:
    source = env.source(
        [
            "MULTIPOINT(0 0,40 0)",
            "GEOMETRYCOLLECTION(POINT(0 10),LINESTRING(0 11,0.1 11))",
            "LINESTRING(5 5,5.1 5)",
        ],
        "Geometry",
    )
    result = env.make(source, [{"tool": "buffer", "distance": 1000}])
    layer = result["layer_ids"][0]
    assert env.layer(layer)["geometry_type"] == "MultiPolygon"
    assert env.measure(layer, "ST_NumGeometries(geom)") == [2, 2, 1]


# --- Clip and erase ------------------------------------------------------------------------


def cut(tool: str, layer: str, **more: Any) -> dict[str, Any]:
    return {"tool": tool, "layer": layer, **more}


def test_clip_and_erase_areas(env: Env) -> None:
    # Overlapping masks count once; the last only touches; the fourth feature is inside.
    mask = env.source([box(1, 0, 3, 1), box(1, 0, 3, 0.5), box(2, 0.5, 4, 2), box(-1, 0, 0, 2)])
    source = env.source(
        [(box(0, 0, 2, 2), "a"), (box(8, 8, 9, 9), "b"), (box(1.2, 0.2, 1.4, 0.4), "c")],
        "Polygon",
        {"name": "text"},
    )
    clipped = env.make(source, [cut("clip", mask)])["layer_ids"][0]
    assert [(r["karta_fid"], r["name"]) for r in env.features(clipped)] == [(1, "a"), (3, "c")]
    assert env.measure(clipped, "ST_Area(geom)") == [pytest.approx(1), pytest.approx(0.04)]
    erased = env.make(source, [cut("erase", mask)])["layer_ids"][0]
    assert fids(env.features(erased)) == [1, 2]
    assert env.measure(erased, "ST_Area(geom)") == [pytest.approx(3), pytest.approx(1)]
    assert env.layer(erased)["geometry_type"] == "MultiPolygon"


def test_clip_keeps_no_lower_dimension(env: Env) -> None:
    mask = env.source([box(0, 0, 1, 1)])
    areas = env.source([box(1, 0, 2, 1), box(1, 1, 2, 2)])  # an edge and a corner
    assert env.made(areas, cut("clip", mask)) == []
    assert fids(env.made(areas, cut("erase", mask))) == [1, 2]
    lines = env.source(
        ["LINESTRING(-1 0.5,2 0.5)", "LINESTRING(1 1,2 2)", "LINESTRING(0 1,1 1)"], "LineString"
    )
    assert [(r["karta_fid"], r["wkt"]) for r in env.made(lines, cut("clip", mask))] == [
        (1, "MULTILINESTRING((0 0.5,1 0.5))"),
        (3, "MULTILINESTRING((0 1,1 1))"),
    ]
    assert [(r["karta_fid"], r["wkt"]) for r in env.made(lines, cut("erase", mask))] == [
        (1, "MULTILINESTRING((-1 0.5,0 0.5),(1 0.5,2 0.5))"),
        (2, "MULTILINESTRING((1 1,2 2))"),
    ]


def test_clip_and_erase_points_on_the_border(env: Env) -> None:
    mask = env.source([box(0, 0, 1, 1)])
    points = env.source(["POINT(0.5 0.5)", "POINT(1 0.5)", "POINT(2 2)"], "Point")
    assert fids(env.made(points, cut("clip", mask))) == [1, 2]
    assert fids(env.made(points, cut("erase", mask))) == [3]
    many = env.source(["MULTIPOINT(0.5 0.5,2 2,3 3)"], "MultiPoint")
    assert env.made(many, cut("clip", mask))[0]["wkt"] in (
        "POINT(0.5 0.5)",
        "MULTIPOINT((0.5 0.5))",
    )
    assert "0.5" not in env.made(many, cut("erase", mask))[0]["wkt"]


def test_clip_with_a_mask_of_many_corners(env: Env) -> None:
    """It is cut into pieces first; the result is the same as with the whole."""
    n = 5000
    corners = [(math.cos(2 * math.pi * i / n), math.sin(2 * math.pi * i / n)) for i in range(n)]
    ring = ",".join(f"{x!r} {y!r}" for x, y in [*corners, corners[0]])
    mask = env.source([f"POLYGON(({ring}))"])
    source = env.source([box(-2, -2, 0, 2), box(-0.1, -0.1, 0.1, 0.1), box(-2, -2, 2, 2)])
    disc = 0.5 * n * math.sin(2 * math.pi / n)
    clipped = env.make(source, [cut("clip", mask)])["layer_ids"][0]
    assert env.measure(clipped, "ST_Area(geom)") == [
        pytest.approx(disc / 2, rel=1e-9),
        pytest.approx(0.04),
        pytest.approx(disc, rel=1e-9),
    ]
    assert env.measure(clipped, "ST_NumGeometries(geom)") == [1, 1, 1]
    erased = env.make(source, [cut("erase", mask)])["layer_ids"][0]
    assert env.measure(erased, "ST_Area(geom)") == [
        pytest.approx(8 - disc / 2),
        pytest.approx(16 - disc),
    ]
    line = env.source(["LINESTRING(-2 0.1,2 0.1)"], "LineString")
    clipped = env.make(line, [cut("clip", mask)])["layer_ids"][0]
    assert env.measure(clipped, "ST_NumGeometries(geom)") == [1]
    half = math.sqrt(1 - 0.01)
    assert env.measure(clipped, "ST_Length(geom)") == [pytest.approx(2 * half, rel=1e-6)]


def test_clip_a_mixed_layer_and_with_a_condition(env: Env) -> None:
    mask = env.source(
        [(box(0, 0, 1, 1), 1), (box(5, 0, 6, 1), 2), ("POINT(9 9)", 1), (None, 1)],
        "Geometry",
        {"zone": "smallint"},
    )
    source = env.source(
        [
            "POINT(0.5 0.5)",
            "LINESTRING(0.5 0.5,3 0.5)",
            box(0.5, 0, 9, 1),
            "POINT(9 9)",
            "GEOMETRYCOLLECTION(POINT(0.2 0.2),POINT(8 8),LINESTRING(0.9 0.9,2 0.9))",
        ],
        "Geometry",
    )
    rows = env.made(source, cut("clip", mask, where=eq("zone", 1)))
    assert [(r["karta_fid"], r["wkt"].split("(")[0]) for r in rows] == [
        (1, "POINT"),
        (2, "LINESTRING"),
        (3, "POLYGON"),
        (5, "GEOMETRYCOLLECTION"),
    ]
    assert rows[1]["wkt"] == "LINESTRING(0.5 0.5,1 0.5)"


def test_a_mask_with_nothing_in_it(env: Env) -> None:
    source = env.source([box(0, 0, 1, 1)], "Polygon")
    nothing = env.source([], "Polygon", {"n": "integer"})
    assert env.made(source, cut("clip", nothing)) == []
    assert len(env.made(source, cut("erase", nothing))) == 1


# --- Select --------------------------------------------------------------------------------


def select(layer: str, relation: str, keep: str = "matching", **more: Any) -> dict[str, Any]:
    return {"tool": "select", "layer": layer, "relation": relation, "keep": keep, **more}


def test_select_by_relation(env: Env) -> None:
    zones = env.source([box(0, 0, 2, 2), box(1, 1, 3, 3)])
    shapes = env.source(
        [
            box(0.5, 0.5, 0.8, 0.8),  # inside one
            box(2, 0, 3, 1),  # touches both
            box(-1, -1, 5, 5),  # around both
            box(8, 8, 9, 9),  # away
            box(0.5, 0.5, 2.5, 2.5),  # in both together, in neither alone
        ]
    )
    assert fids(env.made(shapes, select(zones, "intersects"))) == [1, 2, 3, 5]
    assert fids(env.made(shapes, select(zones, "intersects", "others"))) == [4]
    assert fids(env.made(shapes, select(zones, "within"))) == [1]
    assert fids(env.made(shapes, select(zones, "within", "others"))) == [2, 3, 4, 5]
    assert fids(env.made(shapes, select(zones, "contains"))) == [3]


def test_select_points_on_a_border(env: Env) -> None:
    zone = env.source([box(0, 0, 1, 1)])
    points = env.source(["POINT(1 0.5)", "POINT(0.5 0.5)"], "Point")
    assert fids(env.made(points, select(zone, "intersects"))) == [1, 2]
    assert fids(env.made(points, select(zone, "within"))) == [2]


@pytest.mark.parametrize("lat", [0.0, 60.0])
def test_select_near_on_the_spheroid(env: Env, lat: float) -> None:
    here = env.source([f"POINT(10 {lat})"], "Point")
    points = env.source([f"POINT(11 {lat})", f"POINT(10 {lat + 1})", f"POINT(-170 {lat})"], "Point")
    east = geodesic((10, lat), (11, lat))
    north = geodesic((10, lat), (10, lat + 1))
    found = {
        d: fids(env.made(points, select(here, "near", distance=d)))
        for d in (east - 0.5, east + 0.5, north - 0.5, north + 0.5)
    }
    assert 1 not in found[east - 0.5]
    assert 1 in found[east + 0.5]
    assert 2 not in found[north - 0.5]
    assert 2 in found[north + 0.5]
    assert fids(env.made(points, select(here, "near", "others", distance=north + east))) == [3]


def test_select_near_across_the_180th_meridian(env: Env) -> None:
    here = env.source(["POINT(179.999 0)"], "Point")
    there = env.source(["POINT(-179.999 0)"], "Point")
    assert fids(env.made(there, select(here, "near", distance=230))) == [1]


def ring(corners: list[tuple[float, float]]) -> str:
    return "(" + ",".join(f"{x!r} {y!r}" for x, y in [*corners, corners[0]]) + ")"


def around(x: float, y: float, size: float, n: int) -> list[tuple[float, float]]:
    turns = [2 * math.pi * i / n for i in range(n)]
    return [(x + size * math.cos(t), y + size * math.sin(t)) for t in turns]


def large_shapes() -> dict[str, list[str]]:
    """With more corners than are measured to at once. Those with long edges at 60 north are
    where the map's straight line and the spheroid's are far apart: 100 m to 10 km."""
    coast = around(10, 60, 2, 1000)
    long_edges = [*coast[:501], (4, 57), (16, 57)]
    zigzag = [(8 + i / 100, 60 + (i % 2) / 50) for i in range(300)]
    return {
        "area": [f"POLYGON({ring(coast)})"],
        "with a hole": [f"POLYGON({ring(coast)},{ring(around(10, 60, 1.5, 700))})"],
        "long edges": [f"POLYGON({ring(long_edges)})"],
        "in degrees": [
            f"POLYGON({ring([*[(8 + i, 58) for i in range(5)], *around(10, 60, 0.4, 400)[:201]])})"
        ],
        "line": ["LINESTRING(" + ",".join(f"{x!r} {y!r}" for x, y in zigzag) + ",14 58)"],
        "points": ["MULTIPOINT(" + ",".join(f"{x!r} {y!r}" for x, y in coast) + ")"],
        "several": [
            f"MULTIPOLYGON(({ring(coast)}),({ring(around(14, 60, 0.3, 129))}))",
            f"POLYGON({ring(around(12.4, 60, 0.5, 64))})",
            f"GEOMETRYCOLLECTION(POLYGON({ring(around(7, 58.5, 0.2, 200))}),POINT(6.5 61.5))",
        ],
    }


@pytest.mark.parametrize("name", list(large_shapes()))
def test_near_a_large_shape_is_measured_to_all_of_it(
    env: Env, monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    """The same features as when each is measured to the whole shape."""
    pick = random.Random(5)  # noqa: S311
    spots = [(pick.uniform(5, 15), pick.uniform(56.5, 63)) for _ in range(1500)]
    here = [f"POINT({x!r} {y!r})" for x, y in spots]
    here += [f"LINESTRING({x!r} {y!r},{x + 0.7!r} {y + 0.1!r})" for x, y in spots[:200]]
    here += [box(x, y, x + 0.4, y + 0.2) for x, y in spots[:200]]
    here += [box(5, 56, 15, 64)]  # around everything
    source = env.source(here, "Geometry")
    points = env.source(here[:1500], "Point")
    other = env.source(large_shapes()[name], "Geometry")
    valid = sql.SQL("SELECT bool_and(ST_IsValid(geom)) AS v FROM {}").format(env.table(other))
    assert env.one(valid)["v"], "or it is repaired first"
    whole = sql.SQL(
        "SELECT f.karta_fid AS fid, count(o.*) AS n, min(o.karta_fid) AS first FROM {} f "
        "LEFT JOIN {} o ON ST_DWithin(f.geom::geography, o.geom::geography, %s) "
        "GROUP BY 1 ORDER BY 1"
    )
    for distance in (3, 400, 30_000):
        for layer in (source, points):
            right = env.q(whole.format(env.table(layer), env.table(other)), distance)
            near = [r["fid"] for r in right if r["n"]]
            assert fids(env.made(layer, select(other, "near", distance=distance))) == near
            stats = [{"op": "count", "as": "n"}]
            rows = env.made(layer, join(other, "near", distance=distance, stats=stats))
            assert [r["n"] for r in rows] == [r["n"] for r in right]
    assert len(near) > 20
    # The nearest of several, as when nothing is taken apart.
    take = [{"field": "id", "as": "id"}]
    numbered = env.source(
        [(shape, i) for i, shape in enumerate([*large_shapes()[name], box(8, 57, 9, 57.5)])],
        "Geometry",
        {"id": "integer"},
    )
    step = join(numbered, "near", distance=50_000, take=take)
    quick = env.made(points, step)
    monkeypatch.setattr(recipes, "NEAR_CORNERS", 10**9)
    assert env.made(points, step) == quick


# --- Join ----------------------------------------------------------------------------------


def join(layer: str, relation: str, **more: Any) -> dict[str, Any]:
    return {"tool": "join", "layer": layer, "relation": relation, **more}


ALL_STATS = [
    {"op": "count", "as": "n"},
    {"op": "sum", "field": "size", "as": "total"},
    {"op": "avg", "field": "size", "as": "mean"},
    {"op": "min", "field": "size", "as": "least"},
    {"op": "max", "field": "size", "as": "most"},
]


def test_join_none_one_and_several(env: Env) -> None:
    zones = env.source(
        [
            (box(0, 0, 2, 2), "A", 1),
            (box(1, 0, 3, 2), "B", 4),
            (box(1, 0, 3, 2), "C", None),
        ],
        "Polygon",
        {"code": "varchar(5)", "size": "integer"},
    )
    points = env.source(
        [("POINT(0.5 1)", "p"), ("POINT(1.5 1)", "q"), ("POINT(9 9)", "r")], "Point", {"id": "text"}
    )
    step = join(zones, "within", take=[{"field": "code", "as": "zone code"}], stats=ALL_STATS)
    rows = env.made(points, step)
    names = ("karta_fid", "id", "zone code", "n", "total", "mean", "least", "most")
    assert [tuple(r[k] for k in names) for r in rows] == [
        (1, "p", "A", 1, 1, 1.0, 1, 1),
        (2, "q", "A", 3, 5, 2.5, 1, 4),  # all at no distance: the lowest number
        (3, "r", None, 0, None, None, None, None),
    ]


def test_join_takes_the_largest_overlap(env: Env) -> None:
    parcel = env.source([box(0, 0, 10, 1), box(20, 0, 22, 1)])
    zones = env.source(
        [
            (box(0, 0, 4, 1), "small", 1),
            (box(4, 0, 10, 1), "large", 2),
            (box(20, 0, 21, 1), "left", 3),
            (box(21, 0, 22, 1), "right", 4),
            (box(-1, 0, 0, 1), "touches", 5),
        ],
        "Polygon",
        {"name": "text", "fid": "integer"},
    )
    take = [{"field": "name", "as": "zone"}, {"field": "fid", "as": "zone id"}]
    rows = env.made(parcel, join(zones, "intersects", take=take))
    # The two halves are the same size, so the lower number wins.
    assert [(r["zone"], r["zone id"]) for r in rows] == [("large", 2), ("left", 3)]


def test_join_takes_the_nearest(env: Env) -> None:
    stops = env.source(
        [("POINT(10.02 60)", "far"), ("POINT(10 60.012)", "close"), ("POINT(10 60.5)", "away")],
        "Point",
        {"name": "text"},
    )
    # 0.02 degrees east is 1116 m at 60 N, 0.012 north 1337 m: degrees would say the other.
    near = geodesic((10, 60), (10.02, 60))
    assert near < geodesic((10, 60), (10, 60.012))
    house = env.source(["POINT(10 60)"], "Point")
    step = join(
        stops,
        "near",
        distance=2000,
        take=[{"field": "name", "as": "stop"}],
        stats=[{"op": "count", "as": "n"}],
    )
    assert [(r["stop"], r["n"]) for r in env.made(house, step)] == [("far", 2)]


def test_join_ties_go_to_the_lowest_id(env: Env) -> None:
    ids = [7, 3, 5]
    stops = env.source(
        [(f"POINT({x} 0)", i) for x, i in zip((-0.001, 0.001, 0.001), ids, strict=True)],
        "Point",
        {"number": "integer"},
        ids=ids,
    )
    house = env.source(["POINT(0 0)"], "Point")
    take = [{"field": "number", "as": "stop"}]
    rows = env.made(house, join(stops, "near", distance=500, take=take))
    assert rows[0]["stop"] == 3


def test_join_types_and_conditions(env: Env) -> None:
    when = datetime(2026, 3, 1, 12, 30, tzinfo=UTC)
    fields = {
        "price": "numeric(12,3)",
        "day": "date",
        "at": "timestamptz",
        "big": "bigint",
        "ratio": "real",
        ODD: "text",
    }
    visits = env.source(
        [
            ("POINT(0 0)", Decimal("0.1"), date(2026, 1, 2), when, 2**40, 0.1, "b"),
            ("POINT(0 0)", Decimal("0.2"), date(2025, 1, 2), None, 1, 0.2, "a"),
            ("POINT(0 0)", Decimal("99"), None, None, 5, 9.0, "skip"),
        ],
        "Point",
        fields,
    )
    here = env.source(["POINT(0 0)"], "Point")
    stats = [
        {"op": op, "field": f, "as": f"{op} {f[:5]}"}
        for op, f in (
            ("sum", "price"),
            ("sum", "ratio"),
            ("sum", "big"),
            ("min", "day"),
            ("max", "at"),
            ("max", ODD),
            ("min", "price"),
        )
    ]
    step = join(visits, "intersects", where=eq(ODD, "skip", "ne"), stats=stats)
    result = env.make(here, [step])
    (row,) = env.features(result["layer_ids"][0])
    assert row["sum price"] == 0.3
    assert row["sum ratio"] == 0.3
    assert row["sum big"] == 2**40 + 1
    assert row["min day"] == date(2025, 1, 2)
    assert row["max at"] == when
    assert row[f"max {ODD[:5]}"] == "b"
    assert row["min price"] == Decimal("0.1")
    types = {a["name"]: a["type"] for a in env.layer(result["layer_ids"][0])["attributes"]}
    assert types == {
        "karta_fid": "bigint",
        "sum price": "double precision",
        "sum ratio": "double precision",
        "sum big": "double precision",
        "min day": "date",
        "max at": "timestamp with time zone",
        f"max {ODD[:5]}": "text",
        "min price": "numeric(12,3)",
    }


def test_join_with_an_empty_layer(env: Env) -> None:
    nothing = env.source([], "Point", {"size": "integer"})
    here = env.source(["POINT(0 0)"], "Point")
    take = [{"field": "size", "as": "size"}]
    (row,) = env.made(here, join(nothing, "near", distance=5, take=take, stats=ALL_STATS))
    assert (row["size"], row["n"], row["total"]) == (None, 0, None)


# --- Dissolve ------------------------------------------------------------------------------


def test_dissolve_by_fields(env: Env) -> None:
    source = env.source(
        [
            (box(0, 0, 1, 1), "x", 1, 5),
            (box(1, 0, 2, 1), "x", 1, 7),
            (box(5, 0, 6, 1), "x", 2, 1),
            (box(0, 5, 1, 6), None, 1, 1),
            (box(3, 5, 4, 6), None, 1, 2),
        ],
        "Polygon",
        {"kind": "text", "part": "integer", "size": "integer"},
    )
    step = {"tool": "dissolve", "by": ["part", "kind"], "stats": ALL_STATS}
    layer = env.make(source, [step])["layer_ids"][0]
    rows = env.features(layer)
    assert [
        (r["karta_fid"], r["part"], r["kind"], r["n"], r["total"], r["mean"]) for r in rows
    ] == [
        (1, 1, "x", 2, 12, 6.0),
        (3, 2, "x", 1, 1, 1.0),
        (4, 1, None, 2, 3, 1.5),
    ]
    assert list(rows[0]) == [
        "karta_fid",
        "part",
        "kind",
        "n",
        "total",
        "mean",
        "least",
        "most",
        "wkt",
    ]
    assert env.measure(layer, "ST_Area(geom)") == [2, 1, 2]
    assert env.measure(layer, "ST_NumGeometries(geom)") == [1, 1, 2]


def test_dissolve_everything(env: Env) -> None:
    side = 40  # more than are merged at once
    grid = env.source([box(x, y, x + 1, y + 1) for x in range(side) for y in range(side)])
    layer = env.make(grid, [{"tool": "dissolve", "by": []}])["layer_ids"][0]
    assert env.measure(layer, "ST_Area(geom)") == [side * side]
    assert env.measure(layer, "ST_NumGeometries(geom)") == [1]
    assert env.measure(layer, "ST_Perimeter(geom)") == [4 * side]
    lines = env.source(["LINESTRING(0 0,1 0)", "LINESTRING(2 0,1 0)"], "LineString")
    (row,) = env.made(lines, {"tool": "dissolve", "by": []})
    assert row["wkt"] in ("MULTILINESTRING((0 0,1 0,2 0))", "MULTILINESTRING((2 0,1 0,0 0))")
    points = env.source(["POINT(0 0)", "POINT(0 0)", "POINT(1 1)"], "Point")
    (row,) = env.made(points, {"tool": "dissolve", "by": []})
    assert sorted(vertices(row["wkt"])) == [(0, 0), (1, 1)]


# --- Fields, names and layers of other kinds -------------------------------------------------


def test_odd_names_through_every_step(env: Env) -> None:
    other = "a\"b'c; --%"
    zones = env.source([(box(0, 0, 2, 2), "z", "k")], "Polygon", {other: "text", "c1": "text"})
    source = env.source([("POINT(1 1)", "v", "w")], "Point", {ODD: "text", "c1": "text"})
    new = 'O\'Neill; "x"'
    rows = env.made(
        source,
        {"tool": "filter", "where": eq(ODD, "v")},
        select(zones, "intersects", where=eq(other, "z")),
        cut("clip", zones, where=eq(other, "z")),
        join(zones, "within", take=[{"field": other, "as": new}]),
        {"tool": "buffer", "distance": 10},
        {"tool": "dissolve", "by": [ODD, "c1", new], "stats": [{"op": "count", "as": "o1"}]},
    )
    del rows[0]["wkt"]
    assert rows == [{"karta_fid": 1, ODD: "v", "c1": "w", new: "z", "o1": 1}]


def test_a_registered_table_with_its_own_key_and_types(env: Env) -> None:
    schema = sql.Identifier(env.registered)
    env.q(sql.SQL("CREATE TYPE {}.mood AS ENUM ('sad', 'glad')").format(schema))
    env.q(sql.SQL("GRANT USAGE ON TYPE {}.mood TO karta_worker").format(schema))
    source = env.source(
        [("POINT(0 0)", "glad", [1, 2]), ("POINT(1 0)", "sad", None)],
        "Point",
        {"mood": f"{env.registered}.mood", "list": "integer[]"},
        registered=True,
        key="code",
        key_type="text",
        ids=["b", "a"],
    )
    result = env.make(source, [])
    layer = result["layer_ids"][0]
    # Numbered in the order of its key, which stays a field.
    assert env.features(layer) == [
        {"karta_fid": 1, "code": "a", "mood": "sad", "list": None, "wkt": "POINT(1 0)"},
        {"karta_fid": 2, "code": "b", "mood": "glad", "list": [1, 2], "wkt": "POINT(0 0)"},
    ]
    types = {a["name"]: a["type"] for a in env.layer(layer)["attributes"]}
    assert types == {"karta_fid": "bigint", "code": "text", "mood": "text", "list": "integer[]"}


def test_a_field_called_fid_is_the_persons(env: Env) -> None:
    """As in many files from QGIS. Only karta_fid is Karta's, also as a table's own key."""
    source = env.source(
        [("POINT(0 0)", 41, "a"), ("POINT(1 0)", 42, "b")],
        "Point",
        {"fid": "integer", "name": "text"},
        ids=[5, 9],
    )
    rows = env.made(source, {"tool": "filter", "where": eq("fid", 42)})
    assert rows == [{"karta_fid": 9, "fid": 42, "name": "b", "wkt": "POINT(1 0)"}]
    table = env.source(["POINT(0 0)"], "Point", registered=True, key="fid", ids=[7])
    assert env.made(table) == [{"karta_fid": 7, "fid": 7, "wkt": "POINT(0 0)"}]
    table = env.source(["POINT(0 0)"], "Point", registered=True, ids=[7])
    assert env.made(table) == [{"karta_fid": 7, "wkt": "POINT(0 0)"}]


def test_a_view_as_a_source(env: Env) -> None:
    schema = env.registered
    env.q(
        sql.SQL(
            "CREATE VIEW {v} AS SELECT 9 - n AS id, ST_SetSRID(ST_Point(n, 0), 4326)"
            "::geometry(Point, 4326) AS geom FROM generate_series(1, 3) n"
        ).format(v=sql.Identifier(schema, "some_view"))
    )
    env.q(sql.SQL("GRANT SELECT ON {} TO karta_worker").format(sql.Identifier(schema, "some_view")))
    rows = env.made(env.register(schema, "some_view", key="id"))
    assert [(r["karta_fid"], r["id"]) for r in rows] == [(1, 6), (2, 7), (3, 8)]


def test_a_layer_made_from_a_made_layer(env: Env) -> None:
    source = env.source([("POINT(0 0)", 5), ("POINT(1 0)", 6)], "Point", {"n": "integer"})
    first = env.make(source, [{"tool": "filter", "where": eq("n", 6)}])["layer_ids"][0]
    rows = env.made(first, {"tool": "buffer", "distance": 5})
    assert [(r["karta_fid"], r["n"]) for r in rows] == [(2, 6)]


def test_no_features_go_through_every_step(env: Env) -> None:
    zones = env.source([(box(0, 0, 2, 2), 1)], "Polygon", {"size": "integer"})
    source = env.source([], "LineString", {"kind": "text"})
    steps = [
        {"tool": "filter", "where": eq("kind", "x")},
        cut("clip", zones),
        cut("erase", zones),
        select(zones, "near", distance=5),
        join(zones, "intersects", take=[{"field": "size", "as": "size"}], stats=ALL_STATS),
        {"tool": "buffer", "distance": 5},
        {"tool": "dissolve", "by": ["kind"], "stats": [{"op": "count", "as": "n"}]},
        {"tool": "dissolve", "by": []},
    ]
    result = env.make(source, steps)
    assert result["step_counts"] == [0] * 9
    layer = env.layer(result["layer_ids"][0])
    assert (layer["geometry_type"], layer["extent"]) == ("MultiPolygon", None)
