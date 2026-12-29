"""Which custom tools there are, in ``karta.tools`` (D-255, experimental).

The worker asks the tools of ``KARTA_TOOLS`` for their manifests at its start and every
five minutes, and writes down what it found. karta-app reads that and never calls a tool.
Every worker does it, so all of them need the same ``KARTA_TOOLS``.
"""

from __future__ import annotations

import json
import logging
import threading
import time
from collections.abc import Mapping

import psycopg

from karta_worker.db import Database
from karta_worker.tool_client import BadManifest, ToolError, read_tool, tools_from_env

__all__ = ["refresh", "start"]

log = logging.getLogger(__name__)

REFRESH_SECONDS = 300.0
AGAIN_SECONDS = 15.0
"""When PostgreSQL is away, or karta-app hasn't made the table yet."""

_FOUND_SQL = """
INSERT INTO karta.tools (name, manifest, manifest_hash, state, message, seen_at)
VALUES (%s, %s::jsonb, %s, 'ok', NULL, now())
ON CONFLICT (name) DO UPDATE SET manifest = excluded.manifest,
  manifest_hash = excluded.manifest_hash, state = 'ok', message = NULL, seen_at = now(),
  updated_at = now()
"""
# The last good manifest stays.
_NOT_FOUND_SQL = """
INSERT INTO karta.tools (name, state, message) VALUES (%s, %s, %s)
ON CONFLICT (name) DO UPDATE SET state = excluded.state, message = excluded.message,
  updated_at = now()
"""


def _look(db: Database, name: str, url: str) -> None:
    try:
        try:
            tool = read_tool(name, url)
        except ToolError as e:
            state = "invalid" if isinstance(e, BadManifest) else "unreachable"
            query, values = _NOT_FOUND_SQL, (name, state, str(e))
        else:
            manifest = json.dumps(tool.manifest, ensure_ascii=False)
            query, values = _FOUND_SQL, (name, manifest, tool.manifest_hash)
        with db.connect() as conn:
            conn.execute(query, values)
    except Exception:
        log.exception("could not write down the tool %s", name)


def refresh(db: Database, env: Mapping[str, str] | None = None) -> None:
    """Asks every tool at once and writes each down as it answers; half a minute at most."""
    tools = tools_from_env(env)
    with db.connect() as conn:
        conn.execute("DELETE FROM karta.tools WHERE name <> ALL(%s::text[])", (list(tools),))
    looks = [
        threading.Thread(target=_look, args=(db, name, url), daemon=True)
        for name, url in tools.items()
    ]
    for look in looks:
        look.start()
    for look in looks:
        look.join()


def _keep_fresh(db: Database) -> None:
    while True:
        pause = REFRESH_SECONDS
        try:
            refresh(db)
            if not tools_from_env():
                return
        except psycopg.Error as e:
            log.warning("could not look for custom tools, trying again: %s", e)
            pause = AGAIN_SECONDS
        time.sleep(pause)


def start() -> None:
    """Looks now and then every five minutes, beside the worker's own work."""
    db = Database.from_env()
    threading.Thread(target=_keep_fresh, args=(db,), name="tools", daemon=True).start()
