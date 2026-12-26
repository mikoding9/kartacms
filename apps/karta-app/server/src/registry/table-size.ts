/**
 * How large a layer's table is, as PostgreSQL's planner last counted it: the
 * rows and pages that ANALYZE and autovacuum write to `pg_class`. Reading them
 * is one look at the catalogs for any number of layers: no `count(*)`, no lock
 * on the table, and never on the tile path (D-044). The panel uses it to say
 * that a large live layer is slow when seen whole, and to offer publishing.
 */
import { sql } from "drizzle-orm";
import type { CachedLayer } from "../catalog/cache.js";
import type { DbOrTx } from "../jobs/service.js";

/** A table's size by the planner's figures: estimates, as old as its last ANALYZE. */
export interface TableSize {
  /** Rows, so features. */
  features: number;
  /** The rows' bytes on disk, with the large values kept beside them (TOAST), without indexes. */
  bytes: number;
}

type Sized = Pick<CachedLayer, "id" | "kind" | "sourceType" | "sourceSchema" | "sourceTable">;

/** Vector layers of a table or an upload: the ones whose tiles are read from a table. */
export const hasSizedTable = (l: Sized): boolean =>
  l.kind === "vector" &&
  (l.sourceType === "postgis_table" || l.sourceType === "upload") &&
  l.sourceSchema !== null &&
  l.sourceTable !== null;

/**
 * The sizes of these layers' tables, by layer id. A layer is left out when its
 * table is gone, is a view or a foreign table, or was never analysed: nothing
 * is known of it then.
 */
export async function tableSizes(
  db: DbOrTx,
  layers: readonly Sized[],
): Promise<Map<string, TableSize>> {
  const asked = layers
    .filter(hasSizedTable)
    .map((l) => ({ id: l.id, schema: l.sourceSchema, tbl: l.sourceTable }));
  const sizes = new Map<string, TableSize>();
  if (asked.length === 0) return sizes;
  const { rows } = await db.execute<{ id: string; features: number; bytes: number }>(sql`
    select s.id, f.features::float8 as features, f.bytes::float8 as bytes
    from jsonb_to_recordset(${JSON.stringify(asked)}::jsonb) as s(id uuid, schema text, tbl text)
    join pg_namespace n on n.nspname = s.schema
    join pg_class c on c.relnamespace = n.oid and c.relname = s.tbl
      and c.relkind in ('r', 'm', 'p')
    cross join lateral (
      -- The table and, of a partitioned one, its partitions, which hold the rows.
      -- Not pg_partition_tree(), which locks each partition to read it.
      with recursive tree(oid) as (
        select c.oid
        union all
        select i.inhrelid from tree join pg_inherits i on i.inhparent = tree.oid
        where c.relkind = 'p'
      )
      select
        -- -1: never analysed. Such a partition counts as empty beside ones that were.
        sum(greatest(p.reltuples, 0)) as features,
        sum(p.relpages::bigint + coalesce(t.relpages, 0)) * current_setting('block_size')::bigint
          as bytes,
        bool_or(p.reltuples >= 0) as known
      from tree
      join pg_class p on p.oid = tree.oid and p.relkind in ('r', 'm')
      left join pg_class t on t.oid = p.reltoastrelid
    ) f
    where f.known
  `);
  for (const row of rows) {
    sizes.set(row.id, { features: Math.round(row.features), bytes: Math.round(row.bytes) });
  }
  return sizes;
}
