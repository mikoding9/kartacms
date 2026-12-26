/**
 * The read-only data service (D-087): OGC API Features and the item API are
 * two URL shapes over it. Access is decided by the caller (`layerAccess`); the
 * row rule it returns comes in as `rowFilter` and is compiled into the query.
 */
import type { RowRule } from "@karta/job-types/row-rule";
import { attributeKind } from "@karta/job-types/row-rule";
import { type SQL, sql } from "drizzle-orm";
import type { CachedLayer } from "../catalog/cache.js";
import type { Db } from "../db/client.js";
import { pgError } from "../db/errors.js";
import { ApiError } from "../errors.js";
import { filterQueryError } from "../filters/errors.js";
import { isGeographic, type ParsedCrs, resolveCrs } from "./crs.js";
import { type Cursor, encodeCursor, MAX_KEY_LENGTH } from "./cursor.js";
import { ParamError } from "./params.js";
import {
  countSql,
  type FeatureQuery,
  featureIdInfo,
  featureIdKind,
  featureSql,
  featuresSql,
  itemsSql,
  matchSql,
  type PageRow,
  tableSql,
} from "./query.js";
import {
  assertSortable,
  indexedColumnsSql,
  type Sorting,
  sortFactsCache,
  sortingOf,
  sortText,
} from "./sort.js";

export interface FeaturesPage {
  /** JSON text: the array of GeoJSON Features. */
  featuresJson: string;
  numberReturned: number;
  /** Encoded cursors. */
  next?: string;
  prev?: string;
}

/** One row of the panel's data table (D-090). */
export interface ItemRow {
  id: string | number | null;
  properties: Record<string, unknown>;
  geometryType: string | null;
  /** [west, south, east, north] in WGS84. */
  bbox: [number, number, number, number] | null;
  /** The row's hash, for `If-Match` on an edit (D-125). */
  etag: string;
  /** The caller may edit the row: it is within what their write teams allow (D-166). */
  editable: boolean;
}

export interface ItemsPage {
  rows: ItemRow[];
  next?: string;
  prev?: string;
}

export interface DataService {
  features(q: FeatureQuery): Promise<FeaturesPage>;
  /** A Feature as JSON text; undefined when absent, unreadable, or the layer has no feature id. */
  feature(
    layer: CachedLayer,
    rowFilter: RowRule | null,
    id: string,
    crs: ParsedCrs,
  ): Promise<string | undefined>;
  /** With `sort`, refused as `sort_not_available` unless `sorting` lists the column. */
  items(q: FeatureQuery): Promise<ItemsPage>;
  /** Which columns `items` can sort by now (D-164); remembered for a minute. */
  sorting(layer: CachedLayer): Promise<Sorting>;
  /** PostgreSQL's estimate of every row, so never for a caller under a row rule (D-113); null when the table was never analysed. */
  estimateCount(layer: CachedLayer): Promise<number | null>;
  /**
   * The planner's estimate of the rows under the rule, filters and bbox
   * (`explain`, which reads no rows); null when there is no plan. It comes from
   * statistics of every row, so never for a caller under a row rule (D-223).
   */
  estimateRows(q: FeatureQuery): Promise<number | null>;
  /** Exact, under the same rule, filters and bbox. */
  count(q: FeatureQuery): Promise<number>;
  /** [start, end] as ISO strings, from the time attribute; cached for a few minutes. */
  temporalExtent(layer: CachedLayer): Promise<[string, string] | null>;
  /** Attributes that can be the feature id (D-089), in attribute order. */
  featureIdCandidates(layer: CachedLayer): Promise<string[]>;
  /** Attributes that can be the time attribute (D-088), in attribute order. */
  timeCandidates(layer: CachedLayer): Promise<string[]>;
  /**
   * Looks up whether these SRIDs are geographic, once per process, so that
   * `parseCrs` knows their axis order before a request's bbox is checked.
   */
  knowCrs(srids: readonly number[]): Promise<void>;
}

export interface DataServiceOptions {
  /** Lifetime of a cached temporal extent. Default 5 minutes. */
  temporalTtlMs?: number;
  /** KARTA_SORT_MAX_ROWS (D-164): the largest table sorted without an index; 0 for none. */
  sortMaxRows?: number;
  /** Lifetime of what is remembered about a table's indexes and size. Default 1 minute. */
  sortTtlMs?: number;
  /** A page of GeoJSON ends before its features come to more. Default 10 MiB (D-223). */
  maxPageBytes?: number;
  now?: () => number;
}

/** SQLSTATEs of text a type cannot read: out of range, or not of its form. */
const BAD_VALUE = new Set(["22003", "22007", "22008", "22P02"]);

/** Finding the rows that break a rule reads the whole table: say so when that takes too long. */
function tooSlow(e: unknown, q: FeatureQuery): void {
  if (q.broken && pgError(e)?.code === "57014") {
    throw new ApiError(
      503,
      "query_timed_out",
      "Finding the rows that break a rule took too long. Add a filter to look at fewer rows.",
    );
  }
}

/** The SQL of a qualified name, `schema.table`, quoted for to_regclass; built in SQL from bound values. */
function regclass(layer: CachedLayer) {
  return sql`to_regclass(quote_ident(${layer.sourceSchema ?? ""}::text) || '.' || quote_ident(${
    layer.sourceTable ?? ""
  }::text))`;
}

export function createDataService(db: Db, options: DataServiceOptions = {}): DataService {
  const temporalTtlMs = options.temporalTtlMs ?? 5 * 60_000;
  const now = options.now ?? Date.now;
  const temporal = new Map<string, { value: [string, string] | null; expires: number }>();

  const maxPageBytes = options.maxPageBytes ?? 10 * 1024 ** 2;
  const sortMaxRows = options.sortMaxRows ?? 500_000;

  async function plannedRows(statement: SQL): Promise<number | null> {
    const result = await db.execute<{ "QUERY PLAN": unknown }>(
      sql`explain (format json) ${statement}`,
    );
    const raw = result.rows[0]?.["QUERY PLAN"];
    const plan = (typeof raw === "string" ? JSON.parse(raw) : raw) as
      | { Plan?: { "Plan Rows"?: number } }[]
      | undefined;
    const rows = plan?.[0]?.Plan?.["Plan Rows"];
    return typeof rows === "number" && Number.isFinite(rows) ? Math.round(rows) : null;
  }

  const sortFacts = sortFactsCache(
    async (layer) => {
      const [indexes, rows] = await Promise.all([
        db.execute<{ name: string }>(indexedColumnsSql(regclass(layer))),
        // Not reltuples: it is -1 for a table that was never analysed.
        sortMaxRows > 0 ? plannedRows(tableSql(layer)) : null,
      ]);
      return {
        indexed: new Set(indexes.rows.map((r) => r.name)),
        small: rows !== null && rows <= sortMaxRows,
      };
    },
    options.sortTtlMs ?? 60_000,
    now,
  );

  async function sorting(layer: CachedLayer): Promise<Sorting> {
    return sortingOf(layer, featureIdInfo(layer) !== undefined, await sortFacts(layer));
  }

  /** The query with its CRSs' axis order made exact. */
  async function resolved(q: FeatureQuery): Promise<FeatureQuery> {
    const crs = await resolveCrs(db, q.crs);
    const bbox = q.bbox && { box: q.bbox.box, crs: await resolveCrs(db, q.bbox.crs) };
    return { ...q, crs, ...(bbox ? { bbox } : {}) };
  }

  async function page(statement: ReturnType<typeof featuresSql>): Promise<PageRow> {
    const result = await db.execute<PageRow>(statement);
    const row = result.rows[0];
    if (!row) throw new Error("The page query returned no row.");
    return row;
  }

  /** The next and previous cursors of a page. */
  function cursors(q: FeatureQuery, row: PageRow): { next?: string; prev?: string } {
    const out: { next?: string; prev?: string } = {};
    const set = (name: "next" | "prev", cursor: Cursor) => {
      out[name] = encodeCursor(cursor);
    };
    if (q.sort) {
      if (!row.has_more || row.last_key === null) return out;
      const value = row.last_value ?? null;
      if ((value === null && !row.last_is_null) || row.last_key.length > MAX_KEY_LENGTH) {
        throw new ParamError(
          `“${q.sort.attr}” cannot be sorted: it has values over ${MAX_KEY_LENGTH} characters.`,
          "sort_not_available",
        );
      }
      set("next", { s: sortText(q.sort), v: value, k: row.last_key });
    } else if (featureIdInfo(q.layer)) {
      const backwards = q.cursor !== undefined && "d" in q.cursor && q.cursor.d === "prev";
      const { first_key: first, last_key: last } = row;
      if (backwards) {
        if (row.has_more && first !== null) set("prev", { k: first, d: "prev" });
        if (last !== null) set("next", { k: last, d: "next" });
      } else {
        if (row.has_more && last !== null) set("next", { k: last, d: "next" });
        if (q.cursor && first !== null) set("prev", { k: first, d: "prev" });
      }
    } else {
      const offset = q.cursor && "o" in q.cursor ? q.cursor.o : 0;
      if (row.has_more) set("next", { o: offset + row.n });
      if (offset > 0) set("prev", { o: Math.max(0, offset - q.limit) });
    }
    return out;
  }

  return {
    async knowCrs(srids) {
      for (const srid of srids) await isGeographic(db, srid);
    },
    async features(input) {
      const q = await resolved(input);
      const row = await page(featuresSql(q, maxPageBytes)).catch((e: unknown) => {
        throw filterQueryError(e, q);
      });
      return { featuresJson: row.features, numberReturned: row.n, ...cursors(q, row) };
    },

    async feature(layer, rowFilter, id, crs) {
      const statement = featureSql(layer, rowFilter, id, await resolveCrs(db, crs));
      if (!statement) return undefined;
      const result = await db.execute<{ feature: string }>(statement);
      return result.rows[0]?.feature;
    },

    sorting,

    async items(q) {
      if (q.sort) assertSortable(q.layer, q.sort, await sorting(q.layer));
      const statement = itemsSql(q);
      const row = await page(statement).catch((e: unknown) => {
        tooSlow(e, q);
        // A sort cursor's value that its column's type cannot read: only a tampered cursor has one.
        if (q.sort && q.cursor && BAD_VALUE.has(pgError(e)?.code ?? "")) {
          throw new ParamError("The cursor does not fit this layer.", "invalid_cursor");
        }
        throw filterQueryError(e, q);
      });
      return { rows: JSON.parse(row.features) as ItemRow[], ...cursors(q, row) };
    },

    async estimateCount(layer) {
      const result = await db.execute<{ reltuples: number | null }>(sql`
        select c.reltuples::float8 as reltuples from pg_class c
        where c.oid = ${regclass(layer)} and c.relkind in ('r', 'm', 'p', 'f')
      `);
      const value = result.rows[0]?.reltuples;
      return value === undefined || value === null || value < 0 ? null : Math.round(value);
    },

    async estimateRows(q) {
      return plannedRows(matchSql(q));
    },

    async count(q) {
      const result = await db.execute<{ count: string }>(countSql(q)).catch((e: unknown) => {
        tooSlow(e, q);
        throw filterQueryError(e, q);
      });
      return Number(result.rows[0]?.count ?? 0);
    },

    async temporalExtent(layer) {
      const attr = layer.timeAttribute;
      if (!attr) return null;
      const found = layer.attributes.find((a) => a.name === attr);
      const kind = found ? attributeKind(found.type) : "other";
      if (kind !== "date" && kind !== "timestamp" && kind !== "timestamptz") return null;
      const { sourceSchema, sourceTable } = layer;
      if (!sourceSchema || !sourceTable) return null;
      const cacheKey = `${layer.id}\u0000${attr}`;
      const cached = temporal.get(cacheKey);
      if (cached && cached.expires > now()) return cached.value;

      const column = sql`t.${sql.identifier(attr)}`;
      const result = await db.execute<{ start: string | null; end: string | null }>(sql`
        select to_json(min(${column})) #>> '{}' as start, to_json(max(${column})) #>> '{}' as end
        from ${sql.identifier(sourceSchema)}.${sql.identifier(sourceTable)} t
      `);
      const row = result.rows[0];
      // RFC 3339: a date starts at midnight UTC; a timestamp without zone is read as UTC.
      const iso = (v: string) =>
        kind === "date" ? `${v}T00:00:00Z` : kind === "timestamp" ? `${v}Z` : v;
      const value: [string, string] | null =
        row?.start && row.end ? [iso(row.start), iso(row.end)] : null;
      temporal.set(cacheKey, { value, expires: now() + temporalTtlMs });
      return value;
    },

    async featureIdCandidates(layer) {
      if (!layer.sourceSchema || !layer.sourceTable) return [];
      // Not null, with a unique index on that column alone: no partial or expression index.
      const result = await db.execute<{ name: string }>(sql`
        select distinct a.attname as name
        from pg_index i
        join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
        where i.indrelid = ${regclass(layer)}
          and i.indisunique and i.indisvalid and i.indnkeyatts = 1
          and i.indpred is null and i.indexprs is null
          and a.attnotnull and not a.attisdropped
      `);
      const unique = new Set(result.rows.map((r) => r.name));
      return layer.attributes
        .filter(
          (a) =>
            a.name !== layer.geometryColumn && unique.has(a.name) && featureIdKind(a) !== undefined,
        )
        .map((a) => a.name);
    },

    async timeCandidates(layer) {
      return layer.attributes
        .filter((a) => {
          const kind = attributeKind(a.type);
          return kind === "date" || kind === "timestamp" || kind === "timestamptz";
        })
        .map((a) => a.name);
    },
  };
}
