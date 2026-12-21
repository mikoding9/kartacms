"""The schedule reconcile at worker start (D-112), against a fake Hatchet."""

from __future__ import annotations

from datetime import UTC, datetime
from types import SimpleNamespace as NS
from typing import Any

from karta_worker.schedule import reconcile_schedules

NOW = datetime(2026, 12, 21, 12, 0, tzinfo=UTC)


class FakeHatchet:
    def __init__(self, crons: list[tuple[str, str, str]], workflows: dict[str, str]) -> None:
        self._crons = [
            NS(id=cid, workflow_name=wf, expression=expr) for cid, wf, expr in crons
        ]
        self._workflows = workflows
        self.deleted: list[str] = []
        self.cancelled: list[Any] = []
        self.crons = NS(list=self._list_crons, delete=self.deleted.append)
        self.workflows = NS(list=self._list_workflows)
        self.runs = NS(bulk_cancel=self.cancelled.append)

    def _list_crons(self, limit: int) -> NS:
        return NS(rows=self._crons)

    def _list_workflows(self, workflow_name: str) -> list[NS]:
        # Hatchet filters by substring, so include a near match.
        return [
            NS(name=name, metadata=NS(id=wid))
            for name, wid in self._workflows.items()
            if workflow_name in name
        ]


def test_off_deletes_the_cron_and_cancels_queued_and_running_runs() -> None:
    hatchet = FakeHatchet(
        crons=[("c1", "cleanup", "0 * * * *"), ("c2", "tile_cache_sweep", "*/15 * * * *")],
        workflows={"cleanup": "w-cleanup", "cleanup_old": "w-other", "tile_cache_sweep": "w-sweep"},
    )
    reconcile_schedules(hatchet, {"cleanup": [], "tile_cache_sweep": ["*/15 * * * *"]}, NOW)

    assert hatchet.deleted == ["c1"]
    assert len(hatchet.cancelled) == 1
    filters = hatchet.cancelled[0].filters
    assert filters.workflow_ids == ["w-cleanup"]  # not the near match
    assert set(filters.statuses) == {"QUEUED", "RUNNING"}
    assert filters.since < NOW


def test_a_changed_or_extra_cron_is_deleted_and_the_wanted_one_kept() -> None:
    hatchet = FakeHatchet(
        crons=[
            ("c1", "cleanup", "0 * * * *"),  # the old expression
            ("c2", "cleanup", "30 2 * * *"),  # the wanted one
            ("c3", "cleanup", "5 5 * * *"),  # made in Hatchet's dashboard
            ("c4", "someone_else", "0 0 * * *"),  # not ours: left alone
        ],
        workflows={"cleanup": "w-cleanup"},
    )
    reconcile_schedules(hatchet, {"cleanup": ["30 2 * * *"]}, NOW)

    assert hatchet.deleted == ["c1", "c3"]
    assert hatchet.cancelled == []


def test_an_unreachable_hatchet_is_logged_not_raised(caplog: Any) -> None:
    def fail(**_: Any) -> None:
        raise ConnectionError("refused")

    hatchet = FakeHatchet([], {})
    hatchet.crons = NS(list=fail, delete=hatchet.deleted.append)
    reconcile_schedules(hatchet, {"cleanup": []}, NOW)

    assert "HATCHET_CLIENT_SERVER_URL" in caplog.text
    assert hatchet.cancelled == []
