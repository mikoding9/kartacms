"""Retention of the edit history in the cleanup task (D-181)."""

from __future__ import annotations

from datetime import timedelta
from typing import Any
from unittest.mock import MagicMock

import pytest

from karta_worker.tasks import cleanup
from karta_worker.tasks.cleanup import DELETE_EDITS_SQL, CleanupSettings, SettingsError


def test_edit_history_defaults_to_a_year_and_zero_keeps_forever() -> None:
    assert CleanupSettings.from_env({}).edit_history_days == 365
    assert CleanupSettings.from_env({"KARTA_EDIT_HISTORY_DAYS": ""}).edit_history_days == 365
    assert CleanupSettings.from_env({"KARTA_EDIT_HISTORY_DAYS": "30"}).edit_history_days == 30
    assert CleanupSettings.from_env({"KARTA_EDIT_HISTORY_DAYS": "0"}).edit_history_days is None


@pytest.mark.parametrize("value", ["-1", "a year", "36501", "1.5"])
def test_edit_history_refuses_nonsense(value: str) -> None:
    with pytest.raises(SettingsError, match="KARTA_EDIT_HISTORY_DAYS"):
        CleanupSettings.from_env({"KARTA_EDIT_HISTORY_DAYS": value})


def _run(**options: Any) -> tuple[dict[str, Any], list[tuple[Any, ...]]]:
    """A cleanup of nothing; returns its counts and the deletions of old edits."""
    db, storage = MagicMock(), MagicMock()
    storage.list.return_value = []
    conn = db.connect.return_value.__enter__.return_value
    conn.execute.return_value.fetchall.return_value = []
    conn.execute.return_value.rowcount = 3
    result = cleanup.cleanup(db, storage, grace=timedelta(days=1), **options)
    calls = [c.args for c in conn.execute.call_args_list if c.args[0] == DELETE_EDITS_SQL]
    return result, calls


def test_cleanup_deletes_edits_past_the_retention_only_in_a_whole_run() -> None:
    result, calls = _run(edit_history_days=90)
    assert result["deleted_feature_edits"] == 3
    assert calls == [(DELETE_EDITS_SQL, (90,))]
    assert _run(edit_history_days=None)[1] == []
    assert _run(edit_history_days=90, only_layers=[])[1] == []
