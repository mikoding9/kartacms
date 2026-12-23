"""cleanup's last step: old webhook deliveries (D-177).

The statement runs as karta_worker over PostgreSQL in karta-app's
``src/webhooks/triggers.integration.test.ts``, beside its grant.
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

from karta_worker.tasks.cleanup import DELETE_DELIVERIES_SQL, delete_old_deliveries


def test_deletes_deliveries_older_than_30_days_but_none_that_wait() -> None:
    calls: list[tuple[str, Any]] = []

    def execute(query: str, params: Any) -> SimpleNamespace:
        calls.append((query, params))
        return SimpleNamespace(rowcount=3)

    assert delete_old_deliveries(SimpleNamespace(execute=execute)) == 3
    assert calls == [(DELETE_DELIVERIES_SQL, (30,))]
    assert "status <> 'pending'" in DELETE_DELIVERIES_SQL
