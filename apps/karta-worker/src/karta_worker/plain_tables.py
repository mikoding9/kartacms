"""Whether a table in the data schema is a plain one (D-223).

karta_app reads and changes the tables that the worker makes, with its own
rights. A view, a trigger or a default can run code whenever somebody does, so
only a table without any of that becomes a layer. karta-app asks the same
before it uses one: ``apps/karta-app/server/src/data/plain-tables.ts``. Change
both; ``tests/test_plain_tables_text.py`` compares them.
"""

from __future__ import annotations

from typing import Any, LiteralString

import psycopg

# The alias `c` is the table's row in pg_class.
NOT_PLAIN: LiteralString = """
  CASE
    WHEN c.relkind <> 'r' THEN 'is not a table'
    WHEN c.relrowsecurity OR EXISTS (SELECT FROM pg_policy p WHERE p.polrelid = c.oid)
      THEN 'has row-level security'
    WHEN EXISTS (SELECT FROM pg_rewrite r WHERE r.ev_class = c.oid) THEN 'has a rule'
    WHEN EXISTS (SELECT FROM pg_trigger g WHERE g.tgrelid = c.oid AND NOT g.tgisinternal)
      THEN 'has a trigger'
    WHEN EXISTS (SELECT FROM pg_inherits i WHERE c.oid IN (i.inhrelid, i.inhparent))
      THEN 'inherits, or is inherited from'
    WHEN EXISTS (
      SELECT FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype IN ('c', 'x')
    ) THEN 'has a check'
    -- PostgreSQL's own functions that can't run SQL: those that only compute, now() and
    -- the counter of an id.
    WHEN EXISTS (
      SELECT FROM pg_attrdef d
      CROSS JOIN LATERAL regexp_matches(d.adbin::text, 'funcid ([0-9]+)', 'g') AS m
      LEFT JOIN pg_proc f ON f.oid = m[1]::oid
      WHERE d.adrelid = c.oid AND (
        f.pronamespace = 'pg_catalog'::regnamespace
        AND (f.provolatile = 'i' OR f.proname IN ('nextval', 'now'))
      ) IS NOT TRUE
    ) THEN 'has a default that runs a function'
    WHEN EXISTS (
      SELECT FROM pg_index i WHERE i.indrelid = c.oid AND (
        i.indexprs IS NOT NULL OR i.indpred IS NOT NULL OR EXISTS (
          SELECT FROM unnest(i.indclass::oid[]) AS u(oid) JOIN pg_opclass o ON o.oid = u.oid
          WHERE o.opcnamespace <> 'pg_catalog'::regnamespace AND NOT EXISTS (
            SELECT FROM pg_depend e WHERE e.classid = 'pg_opclass'::regclass
              AND e.objid = o.oid AND e.deptype = 'e'
          )
        )
      )
    ) THEN 'has an index that runs a function'
    WHEN EXISTS (
      SELECT FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
      WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        AND t.typnamespace <> 'pg_catalog'::regnamespace AND NOT EXISTS (
          SELECT FROM pg_depend e WHERE e.classid = 'pg_type'::regclass
            AND e.objid = t.oid AND e.deptype = 'e'
        )
    ) THEN 'has a type that is not PostgreSQL''s or an extension''s'
  END
"""


def why_not_plain(conn: psycopg.Connection[Any], schema: str, table: str) -> str | None:
    """What the table has that a plain one has not, for the log; None for a plain one."""
    query: LiteralString = (
        "SELECT " + NOT_PLAIN + " AS reason FROM pg_class c "  # noqa: S608 (constant text)
        "JOIN pg_namespace n ON n.oid = c.relnamespace "
        "WHERE n.nspname = %s AND c.relname = %s"
    )
    row = conn.execute(query, (schema, table)).fetchone()
    if row is None:
        return "is not there"
    return row["reason"] if isinstance(row, dict) else row[0]
