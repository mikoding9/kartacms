/**
 * What of a registered table can be changed through kartaCMS (D-192, D-193),
 * read from PostgreSQL's catalogs: the table itself is never touched. Karta
 * changes existing rows only, so this is about `UPDATE`: whether the table
 * allows it at all, which columns, and which triggers would run.
 *
 * It answers for the role that asks (karta_app), so a grant taken back shows
 * at once. A column that is read-only here is refused by the write path too.
 */
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { CachedLayer } from "../catalog/cache.js";
import type { EditableLayer } from "../data/editable.js";
import { featureIdInfo } from "../data/query.js";
import type { DbOrTx } from "../jobs/service.js";

/** What rules a table out as a whole. */
export type TableProblem =
  | "table_missing"
  | "not_a_table"
  | "inherited"
  | "has_rules"
  | "row_security"
  | "columns_changed"
  | "no_feature_id"
  | "no_grant"
  | "nothing_to_change";

/** Why one column stays as it is. */
export type ColumnReason =
  "missing" | "feature_id" | "primary_key" | "generated" | "identity" | "referenced" | "no_grant";

/** Why the shape stays as it is: a column's reasons, or what the map editor can't keep. */
export type ShapeReason = ColumnReason | "mixed_shapes" | "has_z" | "has_m" | "no_srid";

export interface TableTrigger {
  name: string;
  /** The table it is on: the layer's, or one of its partitions. */
  table: string;
  function: string;
  definition: string;
  /** Changes when the trigger or its function's text does. */
  key: string;
}

export interface TableCheck {
  /** `pg_class.oid`; null when the table is gone. */
  oid: number | null;
  problems: TableProblem[];
  /** The layer's fields, in its order. */
  fields: { name: string; type: string; reason: ColumnReason | null }[];
  shape: ShapeReason | null;
  /** Empty unless asked for. */
  triggers: TableTrigger[];
  /** `schema.table` of the table and its partitions, as PostgreSQL names them in an error. */
  tables: ReadonlySet<string>;
  /** The role owns the table, so that only Karta's own lock is in the way. */
  owns: boolean;
}

export const PROBLEM_MESSAGES: Record<TableProblem, string> = {
  table_missing: "The table can't be found, or Karta may not read it any more.",
  not_a_table:
    "Only tables can be changed, not views, materialized views or tables of another server.",
  inherited: "The table is part of an inheritance tree, where a feature id may not be unique.",
  has_rules: "The table has rewrite rules, which can turn a change into something else.",
  row_security:
    "The table has row-level security, which can hide or drop a change without saying so.",
  columns_changed:
    "Some of the layer's fields aren't in the table any more. Refresh the layer, then look again.",
  no_feature_id:
    "The layer needs a feature id: one column that is never empty and has a unique index of its own.",
  nothing_to_change:
    "None of the layer's fields can be changed, whatever the owner allows: PostgreSQL or other tables depend on them.",
  no_grant: "The database owner hasn't allowed Karta to change any of the layer's fields.",
};

const SIMPLE_SHAPES = /^(multi)?(point|linestring|polygon)$/;

type Row = {
  id: string;
  oid: string | number | null;
  kind: string | null;
  foreign_parts: boolean;
  inherited: boolean;
  rules: boolean;
  row_security: boolean;
  owns: boolean;
  unique_id: boolean;
  columns:
    | {
        name: string;
        generated: boolean;
        always_identity: boolean;
        primary_key: boolean;
        referenced: boolean;
        granted: boolean;
        shape: string | null;
        srid: number | null;
      }[]
    | null;
  triggers: { name: string; table: string; function: string; definition: string; text: string }[];
  tables: string[] | null;
};

/** The triggers that an update of the table `parts` stands for would run. */
const TRIGGERS = sql`coalesce((
        select json_agg(json_build_object(
          'name', g.tgname,
          'table', format('%I.%I', gn.nspname, gc.relname),
          'function', g.tgfoid::regproc::text,
          'definition', pg_get_triggerdef(g.oid),
          'text', encode(sha256(convert_to(pg_get_triggerdef(g.oid) || p.prosrc, 'UTF8')), 'hex')
        ) order by gn.nspname, gc.relname, g.tgname)
        from pg_trigger g
        join pg_class gc on gc.oid = g.tgrelid
        join pg_namespace gn on gn.oid = gc.relnamespace
        join pg_proc p on p.oid = g.tgfoid
        where g.tgrelid = any(parts.oids) and not g.tgisinternal
          -- The copies that a partitioned table's trigger has on its partitions.
          and g.tgparentid = 0
          -- Fires for a session like Karta's, on UPDATE (bit 4 of the type).
          and g.tgenabled in ('O', 'A') and (g.tgtype::integer & 16) <> 0
      ), '[]'::json)`;

/**
 * Checks the tables of these registered layers, by layer id. It waits for no
 * lock on them, whatever another program does, except with `triggers`:
 * PostgreSQL opens the table to write out a trigger's condition.
 */
export async function checkTables(
  tx: DbOrTx,
  layers: readonly (EditableLayer & Pick<CachedLayer, "id">)[],
  { triggers = false }: { triggers?: boolean } = {},
): Promise<Map<string, TableCheck>> {
  const checks = new Map<string, TableCheck>();
  if (layers.length === 0) return checks;
  const asked = layers.map((l) => ({
    id: l.id,
    schema: l.sourceSchema,
    tbl: l.sourceTable,
    fid: featureIdInfo(l)?.column ?? null,
  }));
  const { rows } = await tx.execute<Row>(sql`
    select s.id, c.oid::bigint as oid, c.relkind::text as kind,
      -- The table and, of a partitioned one, every partition: an index, a foreign
      -- key or a trigger may be on one of them only.
      coalesce(parts.foreign_parts, false) as foreign_parts,
      coalesce(c.relkind <> 'p' and exists (
        select 1 from pg_inherits i where i.inhparent = c.oid or i.inhrelid = c.oid
      ), false) as inherited,
      coalesce(exists (
        select 1 from pg_rewrite r where r.ev_class = any(parts.oids) and c.relkind in ('r', 'p')
      ), false) as rules,
      coalesce(c.relrowsecurity, false) as row_security,
      coalesce(pg_has_role(c.relowner, 'USAGE'), false) as owns,
      coalesce(exists (
        select 1 from pg_index i
        join pg_attribute a on a.attrelid = c.oid and a.attnum = i.indkey[0]
        where i.indrelid = c.oid and i.indisunique and i.indisvalid and i.indimmediate
          and i.indnkeyatts = 1 and i.indpred is null and i.indexprs is null
          and a.attname = s.fid and a.attnotnull
      ), false) as unique_id,
      (
        select json_agg(json_build_object(
          'name', a.attname,
          'generated', a.attgenerated <> '',
          'always_identity', a.attidentity = 'a',
          'primary_key', exists (
            select 1 from pg_index i
            where i.indrelid = c.oid and i.indisprimary and a.attnum = any(i.indkey)
          ),
          -- By name: a partition may count its columns differently.
          'referenced', exists (
            select 1 from pg_constraint f
            join pg_attribute r on r.attrelid = f.confrelid and r.attnum = any(f.confkey)
            where f.contype = 'f' and f.confrelid = any(parts.oids) and r.attname = a.attname
          ),
          'granted', has_column_privilege(c.oid, a.attnum, 'UPDATE'),
          'shape', case when t.typname = 'geometry' then format_type(a.atttypid, a.atttypmod) end,
          'srid', case when t.typname = 'geometry' then postgis_typmod_srid(a.atttypmod) end
        ))
        from pg_attribute a join pg_type t on t.oid = a.atttypid
        where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
      ) as columns,
      parts.names as tables,
      ${triggers ? TRIGGERS : sql`'[]'::json`} as triggers
    from jsonb_to_recordset(${JSON.stringify(asked)}::jsonb)
      as s(id uuid, schema text, tbl text, fid text)
    left join pg_namespace n on n.nspname = s.schema
    left join pg_class c on c.relnamespace = n.oid and c.relname = s.tbl
      and has_schema_privilege(n.oid, 'USAGE') and has_table_privilege(c.oid, 'SELECT')
    left join lateral (
      -- Not pg_partition_tree(), which locks each partition to read it.
      with recursive tree(oid) as (
        select c.oid
        union all
        select i.inhrelid from tree join pg_inherits i on i.inhparent = tree.oid
        where c.relkind = 'p'
      )
      select array_agg(m.oid) as oids, bool_or(m.relkind = 'f') as foreign_parts,
        json_agg(mn.nspname || '.' || m.relname) as names
      from tree join pg_class m on m.oid = tree.oid
      join pg_namespace mn on mn.oid = m.relnamespace
    ) parts on true
  `);
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const layer of layers) {
    const row = byId.get(layer.id);
    if (row) checks.set(layer.id, judge(layer, row));
  }
  return checks;
}

function judge(layer: EditableLayer, row: Row): TableCheck {
  const id = featureIdInfo(layer)?.column;
  const columns = new Map((row.columns ?? []).map((c) => [c.name, c]));
  const reasonOf = (name: string): ColumnReason | null => {
    const c = columns.get(name);
    if (!c) return "missing";
    if (name === id) return "feature_id";
    if (c.primary_key) return "primary_key";
    if (c.generated) return "generated";
    if (c.always_identity) return "identity";
    if (c.referenced) return "referenced";
    return c.granted ? null : "no_grant";
  };
  const fields = layer.attributes
    .filter((a) => a.name !== layer.geometryColumn)
    .map((a) => ({ name: a.name, type: a.type, reason: reasonOf(a.name) }));
  const shape = shapeReason(columns.get(layer.geometryColumn ?? "")) ?? null;

  const problems: TableProblem[] = [];
  if (row.oid === null) problems.push("table_missing");
  else if ((row.kind !== "r" && row.kind !== "p") || row.foreign_parts) {
    problems.push("not_a_table");
  } else {
    if (row.inherited) problems.push("inherited");
    if (row.rules) problems.push("has_rules");
    if (row.row_security) problems.push("row_security");
    if ([shape, ...fields.map((f) => f.reason)].includes("missing")) {
      problems.push("columns_changed");
    }
    if (id === undefined || !row.unique_id) problems.push("no_feature_id");
    // Whether anything is left to change, as far as the owner's grant goes.
    const reasons = [shape, ...fields.map((f) => f.reason)];
    if (!reasons.includes(null)) {
      problems.push(reasons.includes("no_grant") ? "no_grant" : "nothing_to_change");
    }
  }
  return {
    oid: row.oid === null ? null : Number(row.oid),
    problems,
    fields,
    shape,
    triggers: row.triggers.map(({ text, ...t }) => ({
      ...t,
      key: createHash("sha256")
        .update(JSON.stringify([t.table, t.name, text]))
        .digest("base64url"),
    })),
    tables: new Set(row.tables),
    owns: row.owns,
  };

  function shapeReason(c: NonNullable<Row["columns"]>[number] | undefined): ShapeReason | null {
    if (!c?.shape) return "missing";
    if (c.primary_key) return "primary_key";
    if (c.generated) return "generated";
    if (c.referenced) return "referenced";
    // geometry(MultiPolygonZ,4326) → multipolygonz; a bare geometry takes any shape.
    const type = /^(?:.*\.)?geometry\((\w+)/i.exec(c.shape)?.[1]?.toLowerCase() ?? "geometry";
    const base = type.replace(/(zm|z|m)$/, "");
    if (!SIMPLE_SHAPES.test(base)) return "mixed_shapes";
    if (type.endsWith("m")) return "has_m";
    if (type.endsWith("z")) return "has_z";
    if (!c.srid) return "no_srid";
    return c.granted ? null : "no_grant";
  }
}

/** Whether the table is the one an admin unlocked, and still allows changes. */
export function tableEditBlock(
  unlock: { tableOid: number },
  check: TableCheck | undefined,
): "locked" | "paused" | null {
  if (!check) return "paused";
  // Another table under the same name isn't what the admin decided on.
  if (check.oid !== null && check.oid !== unlock.tableOid) return "locked";
  return check.problems.length > 0 ? "paused" : null;
}
