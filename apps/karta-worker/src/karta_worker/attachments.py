"""Which attachments are a layer's own (D-186), in one place.

An attachment **belongs** to a feature only while its table and id column are still
the layer's: every load has a table of its own, and a feature's number means something
only in it. A **live** one belongs, is not deleted and was not refused.

The server's rule is the same; its id column is ``featureIdInfo`` in ``data/query.ts``.
"""

from __future__ import annotations

from typing import Any

import psycopg

# For `karta.attachments a` and `karta.layers l` of the same layer. Null is no.
BELONGS_SQL = (
    "a.source_table = l.source_table AND a.id_column = coalesce(l.feature_id_column, l.primary_key)"
)
LIVE_SQL = f"{BELONGS_SQL} AND a.deleted_at IS NULL AND a.status <> 'failed'"
_COUNT_LIVE_SQL = f"""
SELECT count(*) AS n FROM karta.attachments a JOIN karta.layers l ON l.id = a.layer_id
WHERE l.id = %s AND {LIVE_SQL}
"""  # noqa: S608 (fixed text, no input)


def count_live(conn: psycopg.Connection[Any], layer_id: str) -> int:
    """How many live attachments the layer has. Lock the layer first: adding one does too."""
    row = conn.execute(
        _COUNT_LIVE_SQL,
        (layer_id,),
    ).fetchone()
    return int(row["n"])


def delete_with_data(conn: psycopg.Connection[Any], layer_id: str, job_id: str) -> None:
    """The layer's data goes, and its attachments with it: hidden now, cleaned up later."""
    conn.execute(
        """
        UPDATE karta.attachments SET deleted_at = now(), updated_at = now(),
          deleted_by = (SELECT created_by FROM karta.jobs WHERE id = %s)
        WHERE layer_id = %s AND deleted_at IS NULL
        """,
        (job_id, layer_id),
    )


__all__ = ["BELONGS_SQL", "LIVE_SQL", "count_live", "delete_with_data"]
