/**
 * The SQL of the data service (D-087): one statement per page, built like the
 * live tile SQL (src/tiles/live.ts).
 *
 * - Identifiers go through `sql.identifier`; every value is a bound
 *   parameter. Filters, the datetime test and the row rule are one rule,
 *   compiled by `compileRowRule` (D-084).
 * - The bbox test is in geometry-sql.ts, as are the filters' geometries.
 * - The page's JSON is built in PostgreSQL: GeoJSON geometry by
 *   `ST_AsGeoJSON`, properties by `json_build_object` (PostgreSQL's own JSON
 *   conversion: numeric and bigint are numbers, dates ISO 8601, jsonb nested,
 *   arrays arrays).
 * - Keyset paging on the feature id (D-089); offset paging, capped, for
 *   layers without one. One row past the limit says whether there is more.
 * - A sorted page (D-164) is keyset on (value, feature id), forward only.
 */
import { attributeKind, type RowRule } from "@karta/job-types/row-rule";
import { type SQL, sql } from "drizzle-orm";
import type { CachedLayer } from "../catalog/cache.js";
import type { LayerAttribute } from "../db/schema.js";
import { compileFilter } from "../filters/compile.js";
import type { FilterNode } from "../filters/types.js";
import { compileRowRule, type RuleLayer } from "../permissions/compile.js";
import type { ParsedCrs } from "./crs.js";
import { type Cursor, MAX_KEY_LENGTH, type SortCursor } from "./cursor.js";
import { breaksRuleSql } from "./form-rules.js";
import { bboxSql } from "./geometry-sql.js";
import { ParamError } from "./params.js";
import { ownCast, type Sort, sortText } from "./sort.js";

/** Which rows a caller may edit (D-166): all, none, or those a rule allows. */
export type EditScope = boolean | RowRule;

export interface FeatureQuery {
  /** A vector layer with sourceSchema, sourceTable, geometryColumn and srid. */
  layer: CachedLayer;
  /** From `layerAccess`. */
  rowFilter: RowRule | null;
  /** The request's own filters (src/data/params.ts, src/filters), each ANDed with the row rule. */
  filters: FilterNode[];
  /** 2D; a 6-number bbox is reduced by the route. */
  bbox?: { box: [number, number, number, number]; crs: ParsedCrs };
  /** Item API only: just the rows that break a rule of their fields (D-180). */
  broken?: boolean;
  /** Already clamped. */
  limit: number;
  cursor?: Cursor;
  /** Item API only; the service has checked that it is available (D-164). */
  sort?: Sort;
  /** Item API only: which rows say `editable`; none by default. */
  editable?: EditScope;
  /** Output CRS. */
  crs: ParsedCrs;
}

/** Deepest offset a layer without a feature id pages to (D-089). */
export const MAX_OFFSET = 100_000;
/** Pairs per json_build_object call: 100 arguments at most. */
const PAIRS_PER_OBJECT = 50;
const INTEGER_TYPES = new Set(["smallint", "integer", "bigint"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INT64 = /^-?\d{1,19}$/;

export type FeatureIdKind = "integer" | "text" | "uuid";

/** What a feature id can be: an integer type, text or uuid (D-089). */
export function featureIdKind(attr: LayerAttribute): FeatureIdKind | undefined {
  if (INTEGER_TYPES.has(attr.type.trim().toLowerCase())) return "integer";
  const kind = attributeKind(attr.type);
  if (kind === "text" || kind === "uuid") return kind;
  return undefined;
}

export type IdLayer = Pick<
  CachedLayer,
  "featureIdColumn" | "primaryKey" | "attributes" | "geometryColumn"
>;

/** The feature id column and its kind, or undefined: the layer pages by offset. */
export function featureIdInfo(layer: IdLayer): { column: string; kind: FeatureIdKind } | undefined {
  const name = layer.featureIdColumn ?? layer.primaryKey;
  if (!name || name === layer.geometryColumn) return undefined;
  const attr = layer.attributes.find((a) => a.name === name);
  const kind = attr ? featureIdKind(attr) : undefined;
  return kind ? { column: name, kind } : undefined;
}

/**
 * The layer's feature id column (D-089): the chosen column, else the primary
 * key, kept only if it is a registered integer, text or uuid attribute.
 */
export function featureIdOf(layer: IdLayer): string | undefined {
  return featureIdInfo(layer)?.column;
}

/** A key value as the id column's type; undefined when it cannot be one. */
export function parseKey(kind: FeatureIdKind, value: string | number): string | undefined {
  const text = String(value);
  switch (kind) {
    case "integer": {
      if (!INT64.test(text)) return undefined;
      const n = BigInt(text);
      return n >= -(2n ** 63n) && n < 2n ** 63n ? text : undefined;
    }
    case "uuid":
      return UUID.test(text) ? text : undefined;
    case "text":
      // PostgreSQL has no text with a NUL.
      return text.includes("\0") ? undefined : text;
  }
}

/** A parsed key as PostgreSQL writes it as text: how the edit log and attachments keep it. */
export function keyText(kind: FeatureIdKind, key: string): string {
  if (kind === "integer") return BigInt(key).toString();
  return kind === "uuid" ? key.toLowerCase() : key;
}

/** A bound key, cast to the id column's family so its index serves the comparison. */
export function keyParam(kind: FeatureIdKind, value: string): SQL {
  switch (kind) {
    case "integer":
      return sql`${value}::bigint`;
    case "uuid":
      return sql`${value}::uuid`;
    case "text":
      return sql`${value}::text`;
  }
}

/** The layer's table and geometry column, as SQL on the alias `t`. */
export interface Source {
  table: SQL;
  geom: SQL;
  srid: number;
  geometryColumn: string;
}

export function source(
  layer: Pick<CachedLayer, "slug" | "sourceSchema" | "sourceTable" | "geometryColumn" | "srid">,
): Source {
  const { sourceSchema, sourceTable, geometryColumn, srid } = layer;
  if (!sourceSchema || !sourceTable || !geometryColumn || !srid) {
    throw new Error(`Layer ${layer.slug} has no source table to read features from.`);
  }
  return {
    table: sql`${sql.identifier(sourceSchema)}.${sql.identifier(sourceTable)}`,
    geom: sql`t.${sql.identifier(geometryColumn)}`,
    srid,
    geometryColumn,
  };
}

/**
 * The registered attributes as one JSON object, in their order. Above 50,
 * objects of 50 are joined as text, which keeps the order (jsonb would not).
 */
export function propertiesSql(layer: Pick<RuleLayer, "attributes" | "geometryColumn">): SQL {
  const attrs = layer.attributes.filter((a) => a.name !== layer.geometryColumn);
  if (attrs.length === 0) return sql`'{}'::json`;
  const objects: SQL[] = [];
  for (let i = 0; i < attrs.length; i += PAIRS_PER_OBJECT) {
    const pairs = attrs
      .slice(i, i + PAIRS_PER_OBJECT)
      .map((a) => sql`${a.name}::text, t.${sql.identifier(a.name)}`);
    objects.push(sql`json_build_object(${sql.join(pairs, sql`, `)})`);
  }
  if (objects.length === 1) return objects[0] as SQL;
  // Each object's text is "{…}" and never empty: strip the braces, join, wrap.
  const inner = objects.map((o) => sql`left(substr(${o}::text, 2), -1)`);
  return sql`('{' || concat_ws(', ', ${sql.join(inner, sql`, `)}) || '}')::json`;
}

/** Whether output in this CRS is in degrees: 7 decimals, else 3 (D-087). */
function isGeographicOutput(crs: ParsedCrs): boolean {
  return crs.srid === 4326 || crs.latLon;
}

/** GeoJSON of the geometry in the output CRS; null for a null geometry. */
export function geometrySql(src: Source, crs: ParsedCrs): SQL {
  let g = crs.srid === src.srid ? src.geom : sql`ST_Transform(${src.geom}, ${crs.srid}::integer)`;
  if (crs.latLon) g = sql`ST_FlipCoordinates(${g})`;
  const digits = isGeographicOutput(crs) ? 7 : 3;
  // Options 0: no "crs" member; the response's Content-Crs says it.
  return sql`ST_AsGeoJSON(${g}, ${digits}::integer, 0)::json`;
}

/** The row rule, filters and bbox; a cursor is the caller's to add. */
export function conditions(
  q: Pick<FeatureQuery, "layer" | "rowFilter" | "filters" | "bbox" | "broken">,
  src: Source,
): SQL[] {
  const where: SQL[] = [];
  if (q.rowFilter) where.push(compileRowRule(q.rowFilter, q.layer));
  for (const filter of q.filters) where.push(compileFilter(filter, q.layer));
  if (q.bbox) where.push(bboxSql(src, q.bbox));
  if (q.broken) where.push(breaksRuleSql(q.layer, featureIdOf(q.layer)));
  return where;
}

export function whereSql(where: SQL[]): SQL {
  return where.length ? sql`where ${sql.join(where, sql` and `)}` : sql``;
}

/** One GeoJSON Feature, with `id` when the layer has a feature id. */
function featureJson(q: Pick<FeatureQuery, "layer" | "crs">, src: Source): SQL {
  const id = featureIdInfo(q.layer);
  return sql`json_build_object('type', 'Feature'${
    id ? sql`, 'id', t.${sql.identifier(id.column)}` : sql``
  }, 'geometry', ${geometrySql(src, q.crs)}, 'properties', ${propertiesSql(q.layer)})`;
}

/**
 * A row's etag (D-125): the hash of the whole row as text, so it changes when
 * any column does. No column is added to the table. `t.*`, as `t` alone would be
 * a column of that name where the table has one.
 */
export const ROW_ETAG = sql`md5((t.*)::text)`;

/** Whether the caller may edit the row `t`, as a boolean; a rule that answers null says no. */
export function editableSql(scope: EditScope, layer: RuleLayer): SQL {
  if (typeof scope === "boolean") return scope ? sql`true` : sql`false`;
  return sql`coalesce(${compileRowRule(scope, layer)}, false)`;
}

/** One row of the panel's table (D-090): no full geometry, a WGS84 box, the etag. */
function itemJson(q: Pick<FeatureQuery, "layer" | "editable">, src: Source): SQL {
  const id = featureIdInfo(q.layer);
  const g = src.geom;
  const box =
    src.srid === 4326 ? sql`ST_Envelope(${g})` : sql`ST_Transform(ST_Envelope(${g}), 4326)`;
  return sql`json_build_object(
    'id', ${id ? sql`t.${sql.identifier(id.column)}` : sql`null`},
    'properties', ${propertiesSql(q.layer)},
    'geometryType', case when ${g} is null then null else replace(ST_GeometryType(${g}), 'ST_', '') end,
    'bbox', case when ${g} is null or ST_IsEmpty(${g}) then null
      else (select json_build_array(ST_XMin(b), ST_YMin(b), ST_XMax(b), ST_YMax(b)) from (select ${box} as b) as e) end,
    'etag', ${ROW_ETAG},
    'editable', ${editableSql(q.editable ?? false, q.layer)})`;
}

/** Columns of a page statement. */
export type PageRow = {
  /** JSON text: the array of rows. */
  features: string;
  n: number;
  /** The first and last feature id of the page, as text; null with offset paging or no rows. */
  first_key: string | null;
  last_key: string | null;
  has_more: boolean;
  /** Sorted pages only: the last row's value, null when it is null or too long for a cursor. */
  last_value?: string | null;
  /** Sorted pages only: the last row's value is null. */
  last_is_null?: boolean | null;
};

const badCursor = () =>
  new ParamError("The cursor does not fit this collection.", "invalid_cursor");

/**
 * One sorted page (D-164): the value, then the feature id in the same
 * direction, nulls last. Rows with a value and rows without are two parts,
 * because one condition for both cannot use an index on the column. The
 * second part runs only when the first did not fill the page: its count is a
 * one-time filter.
 */
function sortedPageSql(q: FeatureQuery, sort: Sort, row: (src: Source) => SQL): SQL {
  const src = source(q.layer);
  const id = featureIdInfo(q.layer);
  const typeOf = (name: string) => q.layer.attributes.find((a) => a.name === name)?.type ?? "";
  const valueCast = sort.attr === q.layer.geometryColumn ? undefined : ownCast(typeOf(sort.attr));
  const idCast = id && ownCast(typeOf(id.column));
  if (!id || !valueCast || !idCast) {
    throw new ParamError(`“${sort.attr}” cannot be sorted.`, "sort_not_available");
  }
  const value = sql`t.${sql.identifier(sort.attr)}`;
  const key = sql`t.${sql.identifier(id.column)}`;
  const order = sql.raw(sort.desc ? "desc" : "asc");
  const after = sql.raw(sort.desc ? "<" : ">");
  const rows = sql`${q.limit + 1}::integer`;
  const limit = sql`${q.limit}::integer`;

  const { cursor } = q;
  if (cursor && (!("s" in cursor) || cursor.s !== sortText(sort))) {
    throw new ParamError("The cursor does not belong to this sort.", "invalid_cursor");
  }
  const start = cursor as SortCursor | undefined;
  const startKey = start && parseKey(id.kind, start.k);
  if (start && startKey === undefined) throw badCursor();

  const where = conditions(q, src);
  const valued = [...where, sql`${value} is not null`];
  const empty = [...where, sql`${value} is null`, sql`(select count(*) from valued) < ${rows}`];
  if (start && start.v === null) {
    // The rows with a value are all behind.
    valued.push(sql`false`);
    empty.push(sql`${key} ${after} ${startKey}${idCast}`);
  } else if (start) {
    valued.push(sql`(${value}, ${key}) ${after} (${start.v}${valueCast}, ${startKey}${idCast})`);
  }
  return sql`
    with valued as materialized (
      select ${value} as v, ${key} as k, ${row(src)} as f
      from ${src.table} t
      ${whereSql(valued)}
      order by ${value} ${order}, ${key} ${order}
      limit ${rows}
    ),
    empty as materialized (
      select ${key} as k, ${row(src)} as f
      from ${src.table} t
      ${whereSql(empty)}
      order by ${key} ${order}
      limit ${rows}
    ),
    parts as (
      select false as is_null, v::text as v, k::text as k, f,
        row_number() over (order by v ${order}, k ${order}) as n
      from valued
      union all
      select true, null, k::text, f, row_number() over (order by k ${order}) from empty
    ),
    ranked as (select *, row_number() over (order by is_null, n) as rn from parts),
    page as (select * from ranked where rn <= ${limit}),
    last as (select * from page order by rn desc limit 1)
    select coalesce((select json_agg(f order by rn) from page), '[]'::json)::text as features,
      (select count(*) from page)::integer as n,
      null::text as first_key,
      (select k from last) as last_key,
      (select v from last where length(v) <= ${MAX_KEY_LENGTH}::integer) as last_value,
      (select is_null from last) as last_is_null,
      (select count(*) from ranked) > ${limit} as has_more
  `;
}

/**
 * One page as a single statement. Keyset: `id > $key order by id limit n + 1`
 * (prev: `<` and descending, put back in ascending order). Offset: by the
 * primary key when there is one, so pages stay stable.
 * With `maxBytes` a page ends before its rows come to more (D-223).
 */
function pageSql(q: FeatureQuery, row: (src: Source) => SQL, maxBytes?: number): SQL {
  if (q.sort) return sortedPageSql(q, q.sort, row);
  const src = source(q.layer);
  const where = conditions(q, src);
  const limit = q.limit;
  // The first row always, then as many as fit. The rest is the next page.
  const bytes = maxBytes === undefined ? sql`0` : sql`sum(octet_length(f::text)) over w`;
  const kept =
    maxBytes === undefined
      ? sql`rn <= ${limit}::integer`
      : sql`rn <= ${limit}::integer and (rn = 1 or bytes <= ${maxBytes}::bigint)`;
  const id = featureIdInfo(q.layer);

  if (id) {
    const ref = sql`t.${sql.identifier(id.column)}`;
    let direction: "next" | "prev" = "next";
    if (q.cursor) {
      if (!("d" in q.cursor)) throw badCursor();
      const key = parseKey(id.kind, q.cursor.k);
      if (key === undefined) throw badCursor();
      direction = q.cursor.d;
      where.push(
        sql`${ref} ${sql.raw(direction === "next" ? ">" : "<")} ${keyParam(id.kind, key)}`,
      );
    }
    const order = sql.raw(direction === "next" ? "asc" : "desc");
    return sql`
      with page as (
        select ${ref} as k, ${row(src)} as f
        from ${src.table} t
        ${whereSql(where)}
        order by ${ref} ${order}
        limit ${limit + 1}::integer
      ),
      ranked as (select k, f, row_number() over w as rn, ${bytes} as bytes
        from page window w as (order by k ${order} rows unbounded preceding))
      select coalesce(json_agg(f order by k) filter (where ${kept}), '[]'::json)::text as features,
        (count(*) filter (where ${kept}))::integer as n,
        (array_agg(k::text order by k asc) filter (where ${kept}))[1] as first_key,
        (array_agg(k::text order by k desc) filter (where ${kept}))[1] as last_key,
        count(*) > count(*) filter (where ${kept}) as has_more
      from ranked
    `;
  }

  if (q.cursor && !("o" in q.cursor)) throw badCursor();
  const offset = q.cursor?.o ?? 0;
  if (offset > MAX_OFFSET) {
    throw new ParamError(
      `Paging stops at ${MAX_OFFSET} rows for a collection without a feature id; narrow the request with filters or a bbox.`,
      "offset_too_large",
    );
  }
  // ctid is never used (D-089). A primary key that cannot be a feature id
  // still gives a stable order; without one the order is the table's.
  const pk = q.layer.primaryKey;
  const orderBy =
    pk && q.layer.attributes.some((a) => a.name === pk)
      ? sql`order by t.${sql.identifier(pk)}`
      : sql``;
  return sql`
    with page as (
      select ${row(src)} as f
      from ${src.table} t
      ${whereSql(where)}
      ${orderBy}
      offset ${offset}::integer
      limit ${limit + 1}::integer
    ),
    ranked as (select f, row_number() over w as rn, ${bytes} as bytes
        from page window w as (rows unbounded preceding))
    select coalesce(json_agg(f order by rn) filter (where ${kept}), '[]'::json)::text as features,
      (count(*) filter (where ${kept}))::integer as n,
      null::text as first_key,
      null::text as last_key,
      count(*) > count(*) filter (where ${kept}) as has_more
    from ranked
  `;
}

/** A page of GeoJSON Features: at most `limit`, and fewer where they come to more than `maxBytes`. */
export function featuresSql(q: FeatureQuery, maxBytes?: number): SQL {
  return pageSql(q, (src) => featureJson(q, src), maxBytes);
}

/** A page of the panel's rows. */
export function itemsSql(q: FeatureQuery): SQL {
  return pageSql(q, (src) => itemJson(q, src));
}

/** Every row of the layer's table, for the planner's estimate (`explain`). */
export function tableSql(layer: CachedLayer): SQL {
  return sql`select 1 from ${source(layer).table} t`;
}

/** The rows a query matches, for the planner's estimate (`explain`); nothing is read. */
export function matchSql(q: FeatureQuery): SQL {
  const src = source(q.layer);
  return sql`select 1 from ${src.table} t ${whereSql(conditions(q, src))}`;
}

/** The exact count under the same rule, filters and bbox; the cursor is ignored. */
export function countSql(q: FeatureQuery): SQL {
  const src = source(q.layer);
  return sql`select count(*)::bigint as count from ${src.table} t ${whereSql(conditions(q, src))}`;
}

/**
 * One Feature by id; undefined when the layer has no feature id or the id
 * cannot be one of its type (both answer 404).
 */
export function featureSql(
  layer: CachedLayer,
  rowFilter: RowRule | null,
  id: string,
  crs: ParsedCrs,
): SQL | undefined {
  const info = featureIdInfo(layer);
  if (!info) return undefined;
  const key = parseKey(info.kind, id);
  if (key === undefined) return undefined;
  const q: FeatureQuery = { layer, rowFilter, filters: [], limit: 1, crs };
  const src = source(layer);
  const where = conditions(q, src);
  where.push(sql`t.${sql.identifier(info.column)} = ${keyParam(info.kind, key)}`);
  return sql`select ${featureJson(q, src)}::text as feature from ${src.table} t ${whereSql(where)} limit 1`;
}
