"""One person's loads leave room for those of others (D-223)."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import pytest

from karta_worker import loads
from karta_worker.tasks import raster_build, vector_ingest


class FakeHatchet:
    def __init__(self) -> None:
        self.options: dict[str, Any] = {}

    def task(self, **options: Any) -> Callable[..., Any]:
        self.options = options
        return lambda fn: fn


def limits(module: Any) -> dict[str, tuple[int, str]]:
    hatchet = FakeHatchet()
    module.register(hatchet)
    found = hatchet.options["concurrency"]
    found = found if isinstance(found, list) else [found]
    return {c.expression: (c.max_runs, c.strategy) for c in found}


@pytest.mark.parametrize("module", [vector_ingest, raster_build])
def test_each_person_has_a_few_places(module: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(loads.ENV, raising=False)
    (person,) = [e for e in limits(module) if "additional_metadata.person" in e]
    assert limits(module)[person] == (4, "GROUP_ROUND_ROBIN")
    monkeypatch.setenv(loads.ENV, "2")
    assert limits(module)[person][0] == 2


def test_an_upload_still_has_one_raster_build_at_a_time() -> None:
    assert limits(raster_build)["input.upload_id"] == (1, "GROUP_ROUND_ROBIN")


@pytest.mark.parametrize("value", ["0", "-1", "two", "1.5", "٣"])
def test_a_wrong_setting_stops_the_worker(value: str) -> None:
    with pytest.raises(ValueError, match=loads.ENV):
        loads.at_once_from_env({loads.ENV: value})
    assert loads.at_once_from_env({loads.ENV: " "}) == 4
