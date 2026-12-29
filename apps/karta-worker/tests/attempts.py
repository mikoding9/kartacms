"""Two attempts of one run, the first of which wakes up last (D-246)."""

from __future__ import annotations

import threading
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import pytest

LONG = 60.0


def overtaken(
    monkeypatch: pytest.MonkeyPatch,
    cls: type,
    method: str,
    attempt: Callable[[], Any],
    *,
    ended: bool,
) -> tuple[Any, Any]:
    """What the two attempts returned. The first stands still before ``method``, as on a
    machine that was asleep, until the second has ended (``ended``) or is as far. In the
    second case the first then goes on to its end before the second does.
    """
    original = getattr(cls, method)
    first_there, go_on, first_ended = threading.Event(), threading.Event(), threading.Event()

    def slow(self: Any, *args: Any, **kw: Any) -> Any:
        if self.job.attempt == 1:
            first_there.set()
            assert go_on.wait(LONG)
        elif not ended:
            go_on.set()
            assert first_ended.wait(LONG)
        return original(self, *args, **kw)

    monkeypatch.setattr(cls, method, slow)
    with ThreadPoolExecutor(2) as pool:
        first = pool.submit(attempt)
        assert first_there.wait(LONG)
        second = pool.submit(attempt)
        try:
            if ended:
                second.result(LONG)
                go_on.set()
            first.result(LONG)
        finally:
            go_on.set()
            first_ended.set()
        return first.result(), second.result(LONG)
