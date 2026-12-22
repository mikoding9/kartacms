"""grants: the editing grants to karta_app (D-127), against a fake connection."""

from __future__ import annotations

import logging
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import pytest
from psycopg import sql

from karta_worker import grants


class FakeCursor:
    def __init__(self, rows: list[Any]) -> None:
        self.rows = rows

    def fetchone(self) -> Any:
        return self.rows[0] if self.rows else None

    def fetchall(self) -> list[Any]:
        return self.rows


class FakeConn:
    """Answers the catalog queries from fixed rows and records every GRANT."""

    def __init__(
        self,
        *,
        role: bool = True,
        sequence: dict[str, str] | None = None,
        tables: list[str] | None = None,
        sequences: list[str] | None = None,
    ) -> None:
        self.role = role
        self.sequence = sequence
        self.tables = tables or []
        self.sequences = sequences or []
        self.grants: list[str] = []
        self.params: list[Any] = []

    def execute(self, query: Any, params: Any = None) -> FakeCursor:
        if isinstance(query, sql.Composable):
            text = query.as_string(None)
            assert text.startswith("GRANT ")
            self.grants.append(text)
            return FakeCursor([])
        self.params.append(params)
        if "pg_roles" in query:
            assert params == ("karta_app",)
            return FakeCursor([{"?column?": 1}] if self.role else [])
        if "pg_get_serial_sequence" in query:
            return FakeCursor([self.sequence] if self.sequence else [])
        if "pg_tables" in query:
            assert "tableowner = current_user" in query
            return FakeCursor([{"tablename": t} for t in self.tables])
        if "relkind = 'S'" in query:
            assert "current_user" in query
            return FakeCursor([{"relname": s} for s in self.sequences])
        raise AssertionError(f"unexpected query: {query}")


def test_app_role_exists() -> None:
    assert grants.app_role_exists(FakeConn(role=True))  # type: ignore[arg-type]
    assert not grants.app_role_exists(FakeConn(role=False))  # type: ignore[arg-type]


def test_new_table_gets_dml_and_its_sequence() -> None:
    conn = FakeConn(sequence={"schema": "karta_data", "name": "rivers_ab12_karta_fid_seq"})
    grants.grant_table_for_editing(conn, "karta_data", "rivers_ab12")  # type: ignore[arg-type]
    assert conn.grants == [
        'GRANT SELECT, INSERT, UPDATE, DELETE ON "karta_data"."rivers_ab12" TO "karta_app"',
        'GRANT USAGE ON SEQUENCE "karta_data"."rivers_ab12_karta_fid_seq" TO "karta_app"',
    ]
    assert conn.params[-1] == ("karta_data", "rivers_ab12", "karta_fid")


def test_new_table_without_a_sequence_gets_only_dml() -> None:
    conn = FakeConn(sequence=None)
    grants.grant_table_for_editing(conn, "karta_data", "t")  # type: ignore[arg-type]
    assert conn.grants == [
        'GRANT SELECT, INSERT, UPDATE, DELETE ON "karta_data"."t" TO "karta_app"',
    ]


def test_names_are_quoted_as_identifiers() -> None:
    conn = FakeConn(sequence={"schema": 'my "data"', "name": 'odd"; DROP TABLE x; --_seq'})
    grants.grant_table_for_editing(conn, 'my "data"', 'odd"; DROP TABLE x; --')  # type: ignore[arg-type]
    assert conn.grants == [
        'GRANT SELECT, INSERT, UPDATE, DELETE ON "my ""data"""."odd""; DROP TABLE x; --" '
        'TO "karta_app"',
        'GRANT USAGE ON SEQUENCE "my ""data"""."odd""; DROP TABLE x; --_seq" TO "karta_app"',
    ]


def test_sweep_grants_on_owned_tables_and_sequences() -> None:
    conn = FakeConn(tables=["a_1", "b_2"], sequences=["a_1_karta_fid_seq"])
    covered = grants.grant_owned_for_editing(conn, "karta_data")  # type: ignore[arg-type]
    assert covered == (2, 1)
    assert conn.grants == [
        'GRANT SELECT, INSERT, UPDATE, DELETE ON "karta_data"."a_1" TO "karta_app"',
        'GRANT SELECT, INSERT, UPDATE, DELETE ON "karta_data"."b_2" TO "karta_app"',
        'GRANT USAGE ON SEQUENCE "karta_data"."a_1_karta_fid_seq" TO "karta_app"',
    ]


def test_sweep_is_skipped_without_the_role() -> None:
    conn = FakeConn(role=False, tables=["a_1"])
    assert grants.grant_owned_for_editing(conn, "karta_data") is None  # type: ignore[arg-type]
    assert conn.grants == []


class FakeDb:
    data_schema = "karta_data"

    def __init__(self, conn: FakeConn | None = None, error: Exception | None = None) -> None:
        self.conn = conn
        self.error = error

    @contextmanager
    def transaction(self) -> Iterator[FakeConn]:
        if self.error:
            raise self.error
        assert self.conn is not None
        yield self.conn


def test_sweep_at_start_logs_the_count(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger="karta_worker.grants")
    conn = FakeConn(tables=["a_1", "b_2", "c_3"], sequences=["a_1_karta_fid_seq"])
    grants.sweep_at_start(FakeDb(conn))  # type: ignore[arg-type]
    assert len(conn.grants) == 4
    assert "on 3 tables and 1 sequences in karta_data" in caplog.text


def test_sweep_at_start_without_the_role_logs_and_skips(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger="karta_worker.grants")
    conn = FakeConn(role=False, tables=["a_1"])
    grants.sweep_at_start(FakeDb(conn))  # type: ignore[arg-type]
    assert conn.grants == []
    assert "does not exist" in caplog.text


def test_sweep_at_start_never_raises(caplog: pytest.LogCaptureFixture) -> None:
    grants.sweep_at_start(FakeDb(error=RuntimeError("connection refused")))  # type: ignore[arg-type]
    assert any(
        r.levelno == logging.WARNING and "connection refused" in r.getMessage()
        for r in caplog.records
    )


def test_sweep_at_start_without_database_settings_never_raises(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    def broken() -> Any:
        raise ValueError("KARTA_WORKER_DATABASE_URL is not set")

    monkeypatch.setattr(grants.Database, "from_env", broken)
    grants.sweep_at_start()
    assert any(r.levelno == logging.WARNING for r in caplog.records)
