"""Audit retention in the cleanup task (D-145)."""

from __future__ import annotations

from typing import Any

import pytest

from karta_worker.tasks.cleanup import (
    DELETE_AUDIT_SQL,
    CleanupSettings,
    SettingsError,
    delete_old_audit_events,
)


def test_audit_retention_defaults_to_a_year_and_zero_keeps_forever() -> None:
    assert CleanupSettings.from_env({}).audit_retention_days == 365
    assert (
        CleanupSettings.from_env({"KARTA_AUDIT_RETENTION_DAYS": " 30 "}).audit_retention_days == 30
    )
    assert (
        CleanupSettings.from_env({"KARTA_AUDIT_RETENTION_DAYS": "0"}).audit_retention_days is None
    )


@pytest.mark.parametrize("value", ["-1", "a year", "36501", "1.5"])
def test_audit_retention_refuses_nonsense(value: str) -> None:
    with pytest.raises(SettingsError, match="KARTA_AUDIT_RETENTION_DAYS"):
        CleanupSettings.from_env({"KARTA_AUDIT_RETENTION_DAYS": value})


class _Conn:
    def __init__(self, rowcount: int) -> None:
        self.calls: list[tuple[str, Any]] = []
        self._rowcount = rowcount

    def execute(self, query: str, params: Any) -> _Conn:
        self.calls.append((query, params))
        return self

    @property
    def rowcount(self) -> int:
        return self._rowcount


def test_delete_old_audit_events_passes_the_days_as_a_parameter() -> None:
    conn = _Conn(rowcount=4)
    assert delete_old_audit_events(conn, 90) == 4
    assert conn.calls == [(DELETE_AUDIT_SQL, (90,))]
