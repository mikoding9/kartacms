/**
 * Whether a table in the data schema is a plain one (D-223). The worker makes
 * those tables, and karta-app reads and changes them with its own rights. A
 * view, a trigger or a default can run code whenever somebody does, so a layer
 * whose table has any of that isn't served or changed.
 *
 * The worker asks the same before a table becomes a layer:
 * `apps/karta-worker/src/karta_worker/plain_tables.py`. Change both.
 */
import { sql } from "drizzle-orm";
import type { DbOrTx } from "../jobs/service.js";

/** What the table has that a plain one has not. The alias `c` is its row in pg_class. */
const NOT_PLAIN = sql.raw(`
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
`);

/** The layers whose table in the data schema isn't a plain one, with the reason, for the log. */
export async function layersNotPlain(
  db: DbOrTx,
  dataSchema: string,
  layerId?: string,
): Promise<Map<string, string>> {
  const { rows } = await db.execute<{ id: string; reason: string }>(sql`
    -- The tables first, so that nothing is asked of the other tables of the database.
    with c as materialized (
      select l.id, t.oid, t.relkind, t.relrowsecurity from karta.layers l
      join pg_namespace n on n.nspname = l.source_schema
      join pg_class t on t.relnamespace = n.oid and t.relname = l.source_table
      where l.source_schema = ${dataSchema}
        ${layerId === undefined ? sql`` : sql`and l.id = ${layerId}`}
    ), asked as materialized (select c.id, ${NOT_PLAIN} as reason from c)
    select id, reason from asked where reason is not null
  `);
  return new Map(rows.map((r) => [r.id, r.reason]));
}

/**
 * Whether the layer's table is a plain one, or none of the data schema's; if not,
 * it says so in the log. For what reads the layer from the database: the catalog
 * cache leaves such layers out. With `lock`, nobody makes the table something else
 * until the transaction ends: for a change of its rows.
 */
export async function hasPlainTable(
  db: DbOrTx,
  layer: { id: string; sourceSchema: string | null; sourceTable: string | null },
  dataSchema: string,
  { lock = false, log = (m: string) => console.warn(`[karta-app] ${m}`) } = {},
): Promise<boolean> {
  if (layer.sourceSchema !== dataSchema || layer.sourceTable === null) return true;
  if (lock) {
    // The lock that a change of a row takes anyway. It runs nothing of the table's.
    const table = sql`${sql.identifier(layer.sourceSchema)}.${sql.identifier(layer.sourceTable)}`;
    await db.execute(sql`lock table ${table} in row exclusive mode`);
  }
  const reason = (await layersNotPlain(db, dataSchema, layer.id)).get(layer.id);
  if (reason === undefined) return true;
  log(notPlainMessage(layer.id, reason));
  return false;
}

/** For who uses the layer; the reason is in the log. */
export const NOT_PLAIN_MESSAGE =
  "This layer's data can't be used safely: something changed its table. Whoever runs this server finds the reason in the log.";

/** For whoever runs the server. */
export const notPlainMessage = (layerId: string, reason: string): string =>
  `The table of layer ${layerId} ${reason}. Something changed it: the layer is not served.`;
