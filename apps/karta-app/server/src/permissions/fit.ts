/**
 * Whether stored row rules still fit their layers' tables (D-132). Read from
 * the system catalogs, not from the layer's stored columns, so a column the
 * owner dropped shows before anyone refreshes. Admin panel only: the tile path
 * never introspects (D-044).
 */
import { type RuleAttribute, validateRowRule } from "@karta/job-types/row-rule";
import { sql } from "drizzle-orm";
import type { DbOrTx } from "../jobs/service.js";

/**
 * The live columns of each layer's table, by layer id; null when Karta can no
 * longer read it (dropped, or the grant revoked). Spatial and binary columns
 * are left out, as karta.describe_source does.
 */
export async function liveAttributes(
  db: DbOrTx,
  layerIds: readonly string[],
): Promise<Map<string, RuleAttribute[] | null>> {
  const out = new Map<string, RuleAttribute[] | null>();
  if (layerIds.length === 0) return out;
  const ids = [...new Set(layerIds)];
  const result = await db.execute<{ id: string; attributes: RuleAttribute[] | null }>(sql`
    select l.id,
      case when c.oid is null then null else coalesce((
        select jsonb_agg(jsonb_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod))
          order by a.attnum)
        from pg_attribute a
        join pg_type t on t.oid = a.atttypid
        where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
          and t.typname not in ('geometry', 'geography', 'raster', 'bytea')
      ), '[]'::jsonb) end as attributes
    from karta.layers l
    left join pg_namespace n on n.nspname = l.source_schema
    left join pg_class c on c.relnamespace = n.oid and c.relname = l.source_table
      and has_table_privilege(c.oid, 'SELECT')
    where l.id in (${sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})
  `);
  for (const row of result.rows) out.set(row.id, row.attributes);
  return out;
}

/** Whether a stored rule validates against the live columns; true without a rule. */
export function ruleFits(
  rule: unknown,
  attributes: readonly RuleAttribute[] | null | undefined,
): boolean {
  if (rule === null || rule === undefined) return true;
  if (!attributes) return false;
  return validateRowRule(rule, attributes).ok;
}

/** Live columns for the layers of the rows that have a rule; no query when none has. */
export async function liveAttributesFor(
  db: DbOrTx,
  rows: readonly { layerId: string; rowFilter: unknown }[],
): Promise<Map<string, RuleAttribute[] | null>> {
  return liveAttributes(
    db,
    rows.filter((r) => r.rowFilter !== null && r.rowFilter !== undefined).map((r) => r.layerId),
  );
}
