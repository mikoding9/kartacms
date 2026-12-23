/**
 * Sorting of the item API (D-164): which columns can be sorted now, and the
 * casts a cursor's values are bound with. The statement is in query.ts.
 *
 * A column can be sorted when its type has an order, the layer has a feature
 * id to break ties, and either a B-tree index in the column's own order starts
 * with it or the table is small enough to read whole.
 */
import { attributeKind } from "@karta/job-types/row-rule";
import { type SQL, sql } from "drizzle-orm";
import type { CachedLayer } from "../catalog/cache.js";
import type { LayerAttribute } from "../db/schema.js";
import { ParamError, type ParamLayer } from "./params.js";

export interface Sort {
  attr: string;
  desc: boolean;
}

/** What the item API says about sorting, in its answer. */
export interface Sorting {
  /** What can be sorted now, in attribute order. */
  columns: string[];
  /** Why columns that have an order are missing; null when none is. */
  limited: "no_feature_id" | "too_large" | null;
}

/** What the database says of a table. */
export interface SortFacts {
  /** Columns that start a usable index. */
  indexed: ReadonlySet<string>;
  /** The table is small enough for any column. */
  small: boolean;
}

const OWN_CAST: Record<string, SQL> = {
  smallint: sql.raw("::smallint"),
  integer: sql.raw("::integer"),
  bigint: sql.raw("::bigint"),
  real: sql.raw("::real"),
  "double precision": sql.raw("::double precision"),
  text: sql.raw("::text"),
  citext: sql.raw("::citext"),
  name: sql.raw("::name"),
};

/**
 * The cast to a column's own type, without its length or precision, so a value
 * read from the column compares with it exactly as the column's order does.
 * Fixed text only, never the stored type. Undefined: the type has no order here.
 */
export function ownCast(type: string): SQL | undefined {
  const t = type.trim().toLowerCase();
  if (Object.hasOwn(OWN_CAST, t)) return OWN_CAST[t];
  switch (attributeKind(t)) {
    case "number":
      return sql.raw("::numeric");
    case "text":
      // `character` alone would be character(1); bpchar has no length.
      return sql.raw(t.startsWith("character varying") ? "::text" : "::bpchar");
    case "boolean":
      return sql.raw("::boolean");
    case "date":
      return sql.raw("::date");
    case "timestamp":
      return sql.raw("::timestamp");
    case "timestamptz":
      return sql.raw("::timestamptz");
    case "uuid":
      return sql.raw("::uuid");
    case "other":
      return undefined;
  }
}

/** The attributes whose type has an order, in attribute order. */
function orderable(layer: Pick<ParamLayer, "attributes" | "geometryColumn">): LayerAttribute[] {
  return layer.attributes.filter(
    (a) => a.name !== layer.geometryColumn && ownCast(a.type) !== undefined,
  );
}

/** `name` or `-name` (descending) as a sort. Throws `ParamError` for an unknown attribute. */
export function parseSort(layer: ParamLayer, text: string): Sort {
  const known = (name: string) =>
    name !== layer.geometryColumn && layer.attributes.some((a) => a.name === name);
  if (text.startsWith("-") && known(text.slice(1))) return { attr: text.slice(1), desc: true };
  // Also a column whose own name starts with a minus.
  if (known(text)) return { attr: text, desc: false };
  throw new ParamError(`sort: “${text.replace(/^-/, "")}” is not an attribute of this layer.`);
}

/** The sort as its parameter has it: what a cursor of this sort carries. */
export function sortText(sort: Sort): string {
  return `${sort.desc ? "-" : ""}${sort.attr}`;
}

export function sortingOf(
  layer: Pick<ParamLayer, "attributes" | "geometryColumn">,
  hasFeatureId: boolean,
  facts: SortFacts,
): Sorting {
  const all = orderable(layer);
  if (all.length === 0) return { columns: [], limited: null };
  if (!hasFeatureId) return { columns: [], limited: "no_feature_id" };
  const columns = all.filter((a) => facts.small || facts.indexed.has(a.name)).map((a) => a.name);
  return { columns, limited: columns.length < all.length ? "too_large" : null };
}

/** Throws `sort_not_available` unless the layer can be sorted this way now. */
export function assertSortable(
  layer: Pick<ParamLayer, "attributes" | "geometryColumn">,
  sort: Sort,
  sorting: Sorting,
): void {
  if (sorting.columns.includes(sort.attr)) return;
  const why = !orderable(layer).some((a) => a.name === sort.attr)
    ? `“${sort.attr}” cannot be sorted: its type has no order.`
    : sorting.limited === "no_feature_id"
      ? "This layer cannot be sorted: it has no feature id."
      : `“${sort.attr}” cannot be sorted: it has no index, and the table is too large to sort without one.`;
  throw new ParamError(why, "sort_not_available");
}

/**
 * The columns that start an index an `order by` can use: a valid B-tree over
 * every row, on the plain column, with its type's default operator class and
 * the column's own collation. `varchar` has none of its own and uses text's.
 * An index on a parent of inherited tables does not cover its children; one on
 * a partitioned table does.
 */
export function indexedColumnsSql(table: SQL): SQL {
  return sql`
    select distinct a.attname::text as name
    from pg_index i
    join pg_class c on c.oid = i.indrelid
    join pg_class ic on ic.oid = i.indexrelid
    join pg_am am on am.oid = ic.relam and am.amname = 'btree'
    join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
    join pg_opclass own on own.opcmethod = am.oid and own.opcdefault
      and own.opcintype = case when a.atttypid = 'pg_catalog.varchar'::regtype
        then 'pg_catalog.text'::regtype else a.atttypid end
    join pg_opclass used on used.oid = i.indclass[0]
      and used.opcfamily = own.opcfamily and used.opcintype = own.opcintype
    where i.indrelid = ${table}
      and i.indisvalid and i.indisready and i.indislive and i.indpred is null
      and i.indcollation[0] = a.attcollation
      and not (c.relkind = 'r' and c.relhassubclass)
  `;
}

/** Remembers each table's facts for a while, so a page needs no extra round trip. */
export function sortFactsCache(
  read: (layer: CachedLayer) => Promise<SortFacts>,
  ttlMs: number,
  now: () => number,
): (layer: CachedLayer) => Promise<SortFacts> {
  const cache = new Map<string, { facts: Promise<SortFacts>; expires: number }>();
  return (layer) => {
    const key = JSON.stringify([layer.id, layer.sourceSchema, layer.sourceTable]);
    const cached = cache.get(key);
    if (cached && cached.expires > now()) return cached.facts;
    const facts = read(layer);
    const entry = { facts, expires: now() + ttlMs };
    cache.set(key, entry);
    // A failure is not remembered; the caller sees it.
    facts.catch(() => {
      if (cache.get(key) === entry) cache.delete(key);
    });
    return facts;
  };
}
