"""What the worker writes in karta.tools (D-260). PostgreSQL only."""

from __future__ import annotations

import threading
import time
from collections.abc import Callable, Iterator
from typing import Any

import pytest
from recipe_env import needs_database
from test_tool_client import MANIFEST, PROCESS, Liar, hang, liar, nothing, says

from karta_worker import tool_client, tool_registry
from karta_worker.db import Database

__all__ = ["liar"]  # the fixture

pytestmark = needs_database


@pytest.fixture
def db(monkeypatch: pytest.MonkeyPatch) -> Iterator[Database]:
    monkeypatch.setattr(tool_client, "MANIFEST_SECONDS", 0.5)
    monkeypatch.setattr(tool_client, "WATCH_SECONDS", 0.05)
    db = Database.from_env()
    tool_registry.refresh(db, {})
    yield db
    tool_registry.refresh(db, {})


def rows(db: Database) -> dict[str, dict[str, Any]]:
    with db.connect() as conn:
        found = conn.execute("SELECT * FROM karta.tools").fetchall()
    return {row["name"]: row for row in found}


def setting(**tools: Liar) -> dict[str, str]:
    return {"KARTA_TOOLS": ",".join(f"{name}={one.tool.url}" for name, one in tools.items())}


def test_found_unreachable_wrong_and_gone(db: Database, liar: Callable[..., Liar]) -> None:
    good = liar(process=[says(200, PROCESS), nothing, nothing, nothing, says(200, {})])
    env = setting(echo=good, away=liar(process=nothing))
    tool_registry.refresh(db, env)
    found = rows(db)
    first = found["echo"]
    assert (first["state"], first["message"], first["manifest"]) == ("ok", None, MANIFEST)
    assert first["seen_at"] is not None
    assert first["manifest_hash"] == tool_client.read_tool("echo", liar().tool.url).manifest_hash
    away = found["away"]
    assert (away["state"], away["manifest"], away["seen_at"]) == ("unreachable", None, None)
    assert "doesn't answer" in away["message"]
    assert "127.0.0.1" not in away["message"]

    for state in ("unreachable", "invalid"):
        tool_registry.refresh(db, env)
        now = rows(db)["echo"]
        assert (now["state"], now["manifest"]) == (state, MANIFEST)
        assert (now["manifest_hash"], now["seen_at"]) == (first["manifest_hash"], first["seen_at"])
        assert now["message"]

    good.lies["process"] = [says(200, {**PROCESS, "title": "It's \0 new"})]
    tool_registry.refresh(db, setting(echo=good))
    assert list(rows(db)) == ["echo"]
    assert rows(db)["echo"]["manifest"]["title"] == "It's  new"
    assert rows(db)["echo"]["message"] is None
    tool_registry.refresh(db, {})
    assert rows(db) == {}


def test_a_tool_that_hangs_holds_up_nobody(
    db: Database, liar: Callable[..., Liar], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(tool_client, "MANIFEST_SECONDS", 4.0)
    env = setting(slow=liar(process=hang), echo=liar())
    monkeypatch.setenv("KARTA_TOOLS", env["KARTA_TOOLS"])
    began = time.monotonic()
    tool_registry.start()
    assert time.monotonic() - began < 0.5
    while "echo" not in rows(db):
        assert time.monotonic() - began < 3
        time.sleep(0.05)
    assert "slow" not in rows(db)
    while "slow" not in rows(db):
        assert time.monotonic() - began < 20
        time.sleep(0.1)


def test_several_workers_at_once(db: Database, liar: Callable[..., Liar]) -> None:
    env = setting(echo=liar(), away=liar(process=nothing))
    workers = [threading.Thread(target=tool_registry.refresh, args=(db, env)) for _ in range(6)]
    for worker in workers:
        worker.start()
    for worker in workers:
        worker.join()
    assert {name: row["state"] for name, row in rows(db).items()} == {
        "echo": "ok",
        "away": "unreachable",
    }
