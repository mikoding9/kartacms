"""Unit tests for vector_tile_build and cleanup: no database, storage or tools."""

from __future__ import annotations

import struct
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import timedelta
from pathlib import Path

import pytest

from karta_job_types import VectorTileBuildJob
from karta_worker import pmtiles
from karta_worker.schedule import crons_from_env
from karta_worker.tasks import cleanup
from karta_worker.tasks import vector_tile_build as build
from karta_worker.tasks.cleanup import CleanupSettings, SettingsError

FIXTURES = Path(__file__).parent / "fixtures"

# --- Grace period and the start-up check ----------------------------------------------


@pytest.mark.parametrize(
    ("text", "seconds"),
    [
        ("30s", 30),
        ("15m", 900),
        ("24h", 86400),
        ("7d", 604800),
        ("3600", 3600),
        (" 2H ", 7200),
    ],
)
def test_parse_duration(text: str, seconds: int) -> None:
    assert cleanup.parse_duration(text) == timedelta(seconds=seconds)


@pytest.mark.parametrize("text", ["", "h", "1.5h", "-1h", "1w", "24 hours", "1h30m"])
def test_parse_duration_refuses(text: str) -> None:
    with pytest.raises(SettingsError):
        cleanup.parse_duration(text)


def test_settings_defaults() -> None:
    s = CleanupSettings.from_env({})
    assert s.grace == timedelta(hours=24)
    assert (s.catalog_ttl, s.signed_url_ttl) == (60, 300)


def test_grace_must_outlive_signed_urls_and_the_catalog() -> None:
    with pytest.raises(SettingsError, match="KARTA_BUILD_GRACE_PERIOD"):
        CleanupSettings.from_env({"KARTA_BUILD_GRACE_PERIOD": "299"})
    assert CleanupSettings.from_env({"KARTA_BUILD_GRACE_PERIOD": "5m"}).grace.total_seconds() == 300
    with pytest.raises(SettingsError, match="KARTA_CATALOG_TTL_SECONDS=600s"):
        CleanupSettings.from_env(
            {"KARTA_BUILD_GRACE_PERIOD": "5m", "KARTA_CATALOG_TTL_SECONDS": "600"}
        )
    with pytest.raises(SettingsError, match="signed-URL"):
        CleanupSettings.from_env(
            {"KARTA_BUILD_GRACE_PERIOD": "10m", "KARTA_SIGNED_URL_TTL_SECONDS": "3600"}
        )


@pytest.mark.parametrize(
    "env",
    [
        {"KARTA_BUILD_GRACE_PERIOD": "soon"},
        {"KARTA_SIGNED_URL_TTL_SECONDS": "30"},
        {"KARTA_SIGNED_URL_TTL_SECONDS": "7200"},
        {"KARTA_SIGNED_URL_TTL_SECONDS": "5m"},
        {"KARTA_CATALOG_TTL_SECONDS": "0"},
        {"KARTA_CLEANUP_CRON": "hourly"},
    ],
)
def test_check_settings_refuses(env: dict[str, str]) -> None:
    with pytest.raises(SettingsError):
        cleanup.check_settings(env)


def test_app_refuses_to_start_with_a_short_grace(monkeypatch: pytest.MonkeyPatch) -> None:
    from karta_worker import app

    monkeypatch.setenv("KARTA_BUILD_GRACE_PERIOD", "1m")
    monkeypatch.delenv("KARTA_SIGNED_URL_TTL_SECONDS", raising=False)
    with pytest.raises(SystemExit, match="KARTA_BUILD_GRACE_PERIOD"):
        app.main([])


# --- Cron -------------------------------------------------------------------------------


def test_cleanup_cron_default_off_and_custom() -> None:
    assert cleanup.cleanup_crons({}) == ["0 * * * *"]
    assert cleanup.cleanup_crons({"KARTA_CLEANUP_CRON": "  "}) == ["0 * * * *"]
    assert cleanup.cleanup_crons({"KARTA_CLEANUP_CRON": "OFF"}) == []
    assert cleanup.cleanup_crons({"KARTA_CLEANUP_CRON": "30  2 * * *"}) == ["30 2 * * *"]
    with pytest.raises(ValueError, match="KARTA_CLEANUP_CRON"):
        cleanup.cleanup_crons({"KARTA_CLEANUP_CRON": "* * *"})


def test_crons_from_env_is_shared() -> None:
    assert crons_from_env("X", "*/5 * * * *", {}) == ["*/5 * * * *"]


def test_build_timeout() -> None:
    assert build.build_timeout_seconds({}) == 7200
    assert build.build_timeout_seconds({"KARTA_BUILD_TIMEOUT_SECONDS": "600"}) == 600
    for bad in ("10", "2h"):
        with pytest.raises(ValueError, match="KARTA_BUILD_TIMEOUT_SECONDS"):
            build.build_timeout_seconds({"KARTA_BUILD_TIMEOUT_SECONDS": bad})


# --- Keys -------------------------------------------------------------------------------


def test_build_key_round_trip() -> None:
    layer, b = uuid.uuid4(), uuid.uuid4()
    key = build.build_key(layer, b)
    assert key == f"builds/{layer}/{b}.pmtiles"
    assert cleanup.parse_build_key(key) == (layer, b)


@pytest.mark.parametrize(
    "key",
    [
        "builds/readme.txt",
        "builds/not-a-uuid/also-not.pmtiles",
        f"builds/{uuid.uuid4()}/{uuid.uuid4()}.mbtiles",
        f"builds/{uuid.uuid4()}/x/{uuid.uuid4()}.pmtiles",
        f"other/{uuid.uuid4()}/{uuid.uuid4()}.pmtiles",
    ],
)
def test_parse_build_key_ignores_others(key: str) -> None:
    assert cleanup.parse_build_key(key) is None


# --- PMTiles header -----------------------------------------------------------------------


def test_header_of_a_tiny_archive() -> None:
    header = pmtiles.read(FIXTURES / "tiny.pmtiles")
    assert (header.min_zoom, header.max_zoom) == (1, 5)
    assert header.bounds == pytest.approx((10.0, 20.0, 11.0, 21.0))
    assert header.tile_compression == "gzip"
    assert header.tile_type == "mvt"


def _header(**over: int) -> bytes:
    f = {"version": 3, "comp": 2, "type": 1, "minz": 0, "maxz": 14}
    f.update(over)
    return struct.pack(
        "<7sB11QBBBBBB4iB2i",
        b"PMTiles",
        f["version"],
        *([0] * 11),
        1,
        2,
        f["comp"],
        f["type"],
        f["minz"],
        f["maxz"],
        -1800000000,
        -850511287,
        1800000000,
        850511287,
        0,
        0,
        0,
    )


def test_header_layout() -> None:
    header = pmtiles.PMTilesHeader.parse(_header(minz=2, maxz=12, comp=1))
    assert (header.min_zoom, header.max_zoom, header.tile_compression) == (2, 12, "none")
    assert header.bounds == pytest.approx((-180.0, -85.0511287, 180.0, 85.0511287))


@pytest.mark.parametrize(
    "data",
    [b"PMTiles", b"NotPMTl" + _header()[7:], _header(version=2), _header(minz=5, maxz=4)],
)
def test_header_refuses(data: bytes) -> None:
    with pytest.raises(pmtiles.PMTilesError):
        pmtiles.PMTilesHeader.parse(data)


# --- The export statement -----------------------------------------------------------------


def _layer(**over: object) -> dict[str, object]:
    layer: dict[str, object] = {
        "source_schema": "public",
        "source_table": "roads",
        "geometry_column": "geom",
        "primary_key": "id",
        "attributes": [
            {"name": "id", "type": "integer"},
            {"name": "name", "type": "character varying(80)"},
            {"name": "width", "type": "double precision"},
            {"name": "price", "type": "numeric(10,2)"},
            {"name": "opened", "type": "timestamp with time zone"},
            {"name": "tags", "type": "jsonb"},
            {"name": "ok", "type": "boolean"},
        ],
    }
    layer.update(over)
    return layer


def test_export_sql_shape() -> None:
    text = build.export_sql(_layer()).as_string()
    assert text == (
        'SELECT t."id" AS "__karta_fid", t."name", t."width", t."price"::text AS "price", '
        't."opened"::text AS "opened", t."tags"::text AS "tags", t."ok", '
        'ST_Force2D(ST_Transform(t."geom", 4326)) AS "__karta_geom" '
        'FROM "public"."roads" t WHERE t."geom" IS NOT NULL AND NOT ST_IsEmpty(t."geom")'
    )


def test_export_sql_quotes_identifiers() -> None:
    layer = _layer(
        source_schema='my "schema"',
        source_table="odd table; DROP TABLE x",
        geometry_column='the "geom"',
        primary_key="key col",
        attributes=[
            {"name": "key col", "type": "bigint"},
            {"name": 'na"me', "type": "text"},
            {"name": "when it was", "type": "date"},
        ],
    )
    text = build.export_sql(layer).as_string()
    assert '"my ""schema"""."odd table; DROP TABLE x"' in text
    assert 't."key col" AS "__karta_fid"' in text
    assert 't."na""me"' in text
    assert 't."when it was"::text AS "when it was"' in text
    assert 'ST_Transform(t."the ""geom""", 4326)' in text


def test_feature_id_only_for_integer_keys() -> None:
    assert build.feature_id_column(_layer()) == "id"
    uuid_key = _layer(attributes=[{"name": "id", "type": "uuid"}])
    assert build.feature_id_column(uuid_key) is None
    assert build.feature_id_column(_layer(primary_key=None)) is None
    # A non-integer key stays a property, as text (as live tiles have it).
    assert build.export_sql(uuid_key).as_string().startswith('SELECT t."id"::text AS "id", ')


def test_export_needs_a_source_table() -> None:
    with pytest.raises(build.BuildError):
        build.export_sql(_layer(source_table=None))


# --- tippecanoe --------------------------------------------------------------------------


def test_tippecanoe_args() -> None:
    args = build.tippecanoe_args(
        source=Path("/t/in.geojsonl"),
        out=Path("/t/out.pmtiles"),
        tmp=Path("/t"),
        slug="-roads",
        min_zoom=2,
        max_zoom=14,
        fid=True,
    )
    assert args[0] == "tippecanoe"
    assert "--layer=-roads" in args
    assert "--minimum-zoom=2" in args and "--maximum-zoom=14" in args
    assert "--drop-rate=1" in args
    assert "--drop-densest-as-needed" in args
    assert "--extend-zooms-if-still-dropping" in args
    assert "--use-attribute-for-id=__karta_fid" in args
    assert args[-1] == "/t/in.geojsonl"
    no_fid = build.tippecanoe_args(
        source=Path("a"), out=Path("b"), tmp=Path("c"), slug="s", min_zoom=0, max_zoom=1, fid=False
    )
    assert not any(a.startswith("--use-attribute-for-id") for a in no_fid)


def test_tippecanoe_progress() -> None:
    p = build.TippecanoeProgress()
    assert p.feed('For layer 0, using name "x"\n') is None
    assert p.feed('{"progress":34.3}\n{"prog') == pytest.approx(0.343)
    assert p.feed('ress":98.2}\n') == pytest.approx(0.982)
    assert p.feed("{not json}\n") == pytest.approx(0.982)


def test_tippecanoe_message() -> None:
    stderr = '{"progress":1}\n  99.9%  1/2/3  \rDid not read any valid geometries\n'
    assert build.tippecanoe_message(stderr) == "Did not read any valid geometries"


# --- Row rules (D-086) -------------------------------------------------------------------


class _Result:
    rowcount = 1

    def __init__(self, row: object) -> None:
        self._row = row

    def fetchone(self) -> object:
        return self._row


class _Conn:
    """Answers the layer lock and the row-rule check; records every statement."""

    def __init__(self, *, rule: bool) -> None:
        self.rule = rule
        self.statements: list[str] = []

    def execute(self, query: str, params: object = None) -> _Result:
        self.statements.append(query)
        if "FOR UPDATE" in query:
            return _Result(
                {"id": "l", "kind": "vector", "source_type": "upload", "current_build_id": None}
            )
        if query == build.ROW_RULES_SQL:
            return _Result({"?column?": 1} if self.rule else None)
        return _Result(None)


class _Db:
    def __init__(self, conn: _Conn) -> None:
        self.conn = conn

    @contextmanager
    def transaction(self) -> Iterator[_Conn]:
        yield self.conn


def test_row_rules_sql_and_message() -> None:
    assert build.ROW_RULES_SQL == (
        "SELECT 1 FROM karta.permissions WHERE layer_id = %s AND row_filter IS NOT NULL LIMIT 1"
    )
    assert build.ROW_RULES_MESSAGE == (
        "The layer has row rules, which apply in live mode only. Remove them, then publish again."
    )
    with pytest.raises(build.BuildError, match=r"^The layer has row rules"):
        build.check_row_rules(_Conn(rule=True), "l")  # type: ignore[arg-type]
    build.check_row_rules(_Conn(rule=False), "l")  # type: ignore[arg-type]


def _complete(conn: _Conn) -> None:
    payload = VectorTileBuildJob.model_validate(
        {"job_id": str(uuid.uuid4()), "layer_id": str(uuid.uuid4()), "max_zoom": 6}
    )
    deps = build.BuildDeps(db=_Db(conn), storage=None)  # type: ignore[arg-type]
    task = build._Build(payload, deps, lambda: False)
    header = pmtiles.read(FIXTURES / "tiny.pmtiles")
    task._complete(header, 1, "trees_1", {})


def test_complete_fails_on_a_row_rule_after_the_lock() -> None:
    conn = _Conn(rule=True)
    with pytest.raises(build.BuildError, match=r"^The layer has row rules"):
        _complete(conn)
    lock = next(i for i, q in enumerate(conn.statements) if "FOR UPDATE" in q)
    assert conn.statements.index(build.ROW_RULES_SQL) > lock
    assert not any("INSERT" in q or "UPDATE karta" in q for q in conn.statements)


def test_complete_locks_and_checks_before_pointing_the_layer() -> None:
    conn = _Conn(rule=False)
    _complete(conn)
    lock = next(i for i, q in enumerate(conn.statements) if "FOR UPDATE" in q)
    check = conn.statements.index(build.ROW_RULES_SQL)
    point = next(i for i, q in enumerate(conn.statements) if "SET current_build_id" in q)
    insert = next(i for i, q in enumerate(conn.statements) if "INSERT INTO karta.builds" in q)
    assert lock < check < insert < point
