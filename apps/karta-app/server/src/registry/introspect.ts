import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import type { LayerAttribute } from "../db/schema.js";

export type RelationKind =
  "table" | "partitioned_table" | "view" | "materialized_view" | "foreign_table";

export interface GeometryColumn {
  name: string;
  /** From the type modifier: Point, MultiPolygon, ... or Geometry when unconstrained. */
  type: string;
  /** 0 when the column has no SRID in its type. */
  srid: number;
}

export interface SourceTable {
  schema: string;
  table: string;
  kind: RelationKind;
  geometryColumns: GeometryColumn[];
  /** Columns of the primary key, in order; empty when there is none (always for views). */
  primaryKey: string[];
  /** Non-geometry columns that can become feature properties. */
  attributes: LayerAttribute[];
  /** Planner estimate; -1 when the table has never been analysed. */
  estimatedRows: number;
}

const KINDS: Record<string, RelationKind> = {
  r: "table",
  p: "partitioned_table",
  v: "view",
  m: "materialized_view",
  f: "foreign_table",
};

// Column types that cannot be tile properties: other spatial types, and binary data.
const SKIPPED_TYPES = new Set(["geometry", "geography", "raster", "bytea"]);

type Row = {
  schema: string;
  table: string;
  relkind: string;
  estimated_rows: number;
  primary_key: string[] | null;
  columns: { name: string; type: string; base: string; typmod: number }[];
  geometry: { name: string; type: string; srid: number }[];
};

/**
 * Lists the tables, views and materialized views with a geometry column that
 * the connected role can read (D-047): what the database owner has granted.
 * Skips kartaCMS's own schemas and the system ones. Reads the system catalogs
 * only; never touches the tables themselves (rule 1).
 */
export async function listSourceTables(
  db: Db,
  options: { dataSchema: string; schema?: string; table?: string },
): Promise<SourceTable[]> {
  const result = await db.execute<Row>(sql`
    with geom_type as (
      select t.oid from pg_type t
      join pg_extension e on e.extname = 'postgis' and t.typnamespace = e.extnamespace
      where t.typname = 'geometry'
    )
    select
      n.nspname as schema,
      c.relname as table,
      c.relkind as relkind,
      c.reltuples::bigint as estimated_rows,
      (
        select array_agg(pa.attname::text order by k.ord)
        from pg_index i
        cross join lateral unnest(i.indkey) with ordinality as k(attnum, ord)
        join pg_attribute pa on pa.attrelid = i.indrelid and pa.attnum = k.attnum
        where i.indrelid = c.oid and i.indisprimary
      ) as primary_key,
      (
        select json_agg(json_build_object(
          'name', a.attname,
          'type', format_type(a.atttypid, a.atttypmod),
          'base', t.typname
        ) order by a.attnum)
        from pg_attribute a
        join pg_type t on t.oid = a.atttypid
        where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
      ) as columns,
      (
        select json_agg(json_build_object(
          'name', a.attname,
          'type', postgis_typmod_type(a.atttypmod),
          'srid', postgis_typmod_srid(a.atttypmod)
        ) order by a.attnum)
        from pg_attribute a
        where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
          and a.atttypid = (select oid from geom_type)
      ) as geometry
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p', 'v', 'm', 'f')
      and not c.relispartition
      and n.nspname not in ('karta', ${options.dataSchema}, 'information_schema', 'topology', 'tiger', 'tiger_data')
      and n.nspname not like 'pg\\_%'
      and has_schema_privilege(n.oid, 'USAGE')
      and has_table_privilege(c.oid, 'SELECT')
      and exists (
        select 1 from pg_attribute a
        where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
          and a.atttypid = (select oid from geom_type)
      )
      and (${options.schema ?? null}::text is null or n.nspname = ${options.schema ?? null})
      and (${options.table ?? null}::text is null or c.relname = ${options.table ?? null})
    order by n.nspname, c.relname
  `);
  return result.rows.map((r) => ({
    schema: r.schema,
    table: r.table,
    kind: KINDS[r.relkind] ?? "table",
    geometryColumns: r.geometry.map((g) => ({ name: g.name, type: g.type, srid: Number(g.srid) })),
    primaryKey: r.primary_key ?? [],
    attributes: r.columns
      .filter((col) => !SKIPPED_TYPES.has(col.base))
      .map((col) => ({ name: col.name, type: col.type })),
    estimatedRows: Number(r.estimated_rows),
  }));
}
