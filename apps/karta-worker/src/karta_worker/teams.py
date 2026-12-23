"""What a team gets on the layers made from its upload (D-169).

The worker inserts permission rows only here: for layers it has just created,
in the transaction that creates them.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

import psycopg

VECTOR_ACTIONS = ("read", "export", "write", "manage")
RASTER_ACTIONS = ("read", "export", "manage")
"""Nobody edits a raster's features, so there is no ``write``."""

_GIVE_SQL = """
INSERT INTO karta.permissions (team_id, layer_id, action)
SELECT t.id, l.id, a.action::karta.permission_action
FROM karta.teams t
CROSS JOIN unnest(%(layers)s::uuid[]) AS l(id)
CROSS JOIN unnest(%(actions)s::text[]) AS a(action)
WHERE t.id = %(team)s
"""


def give_new_layers(
    conn: psycopg.Connection[Any],
    team_id: Any,
    layer_ids: Sequence[str],
    actions: Sequence[str],
) -> bool:
    """Give the team whole-layer access to layers this transaction created.

    False when the team is gone: the layers are then for admins only. Call it
    before the transaction changes the upload's row. Deleting a team clears
    ``uploads.team_id``, so the other order could deadlock with it.
    """
    params = {"team": str(team_id), "layers": list(layer_ids), "actions": list(actions)}
    try:
        with conn.transaction():  # a savepoint: the layers stay if the team is deleted now
            return conn.execute(_GIVE_SQL, params).rowcount > 0
    except psycopg.errors.ForeignKeyViolation:
        return False
