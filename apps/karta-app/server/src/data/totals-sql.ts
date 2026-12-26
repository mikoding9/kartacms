/**
 * The SQL of the totals on a map's page (D-211): a number, the parts of a chart,
 * a histogram, a line, and what a filter offers. Built as the pages of features
 * are (query.ts): the row rule, the map's filter and the visitor's are conditions
 * on the alias `t`, names are quoted identifiers and values are bound.
 *
 * Values come as text, because JSON's numbers would lose digits on the way.
 * NaN and the infinities count as rows but not in sums, steps or ranges.
 */
import type { LineStep, Measure } from "@karta/job-types/map-data";
import { attributeKind, type RowRule } from "@karta/job-types/row-rule";
import { type SQL, sql } from "drizzle-orm";
import type { CachedLayer } from "../catalog/cache.js";
import { compileRowRule } from "../permissions/compile.js";
import type { ParsedCrs } from "./crs.js";
import { conditions, source, whereSql } from "./query.js";

export interface TotalsSource {
  layer: CachedLayer;
  rowFilter: RowRule | null;
  /** The map's own filter and the visitor's choices. */
  filters: RowRule[];
  bbox?: { box: [number, number, number, number]; crs: ParsedCrs } | undefined;
}

/** A value longer than this is shortened, and can't be chosen: as long as a rule's may be. */
export const MAX_VALUE = 1000;

const kindOf = (layer: CachedLayer, field: string) =>
  attributeKind(layer.attributes.find((a) => a.name === field)?.type ?? "");
const column = (field: string) => sql`t.${sql.identifier(field)}`;

/** Leaves out what has no place on an axis. */
function usable(layer: CachedLayer, field: string): SQL {
  const ref = column(field);
  return kindOf(layer, field) === "number"
    ? sql`${ref} between -1e300 and 1e300`
    : sql`${ref} between '0001-01-01' and '9999-12-31'`;
}

function from(q: TotalsSource, ...more: SQL[]): SQL {
  const src = source(q.layer);
  const { layer, rowFilter, bbox } = q;
  const where = conditions({ layer, rowFilter, filters: [], ...(bbox ? { bbox } : {}) }, src);
  // Row rules, not a request's filters: none of their operators is refused here.
  for (const rule of q.filters) where.push(compileRowRule(rule, q.layer));
  return sql`from ${src.table} t ${whereSql([...where, ...more])}`;
}

function measureSql(layer: CachedLayer, measure: Measure | undefined): SQL {
  if (!measure || measure.of === "count" || !measure.field) return sql`count(*)::float8`;
  const { of, field } = measure;
  return sql`(${sql.raw(of)}(${column(field)}) filter (where ${usable(layer, field)}))::float8`;
}

/** Only sums and counts of the rest mean something beside the parts. */
const adds = (measure: Measure | undefined) =>
  !measure || measure.of === "count" || measure.of === "sum";

export type NumberRow = { n: number; v: string | null };

export function numberSql(q: TotalsSource, measure: Measure | undefined): SQL {
  if (measure?.field && kindOf(q.layer, measure.field) !== "number") {
    const format =
      kindOf(q.layer, measure.field) === "date" ? "YYYY-MM-DD" : 'YYYY-MM-DD"T"HH24:MI:SS';
    return sql`select count(*)::float8 as n,
      to_char(${sql.raw(measure.of)}(${column(measure.field)})
        filter (where ${usable(q.layer, measure.field)}), ${format}::text) as v
      ${from(q)}`;
  }
  return sql`select count(*)::float8 as n, ${measureSql(q.layer, measure)}::text as v ${from(q)}`;
}

export type PartRow = {
  rn: number;
  /** The value; null in the row of the rest too. */
  k: string | null;
  y: number | null;
  /** The rows in it. */
  n: number;
  /** The values in it: more than one only in the rest. */
  many: number;
  rest: boolean;
};

/** The largest `limit` values of a field, and the rest in one row. */
export function partsSql(
  q: TotalsSource,
  field: string,
  measure: Measure | undefined,
  limit: number,
): SQL {
  const rest = adds(measure) ? sql`sum(y)` : sql`null::float8`;
  return sql`
    with g as (
      select ${column(field)} as k, ${measureSql(q.layer, measure)} as y, count(*)::float8 as n
      ${from(q)} group by 1
    ),
    ranked as (select k, y, n, row_number() over (order by y desc nulls last, k) as rn from g)
    select rn::integer as rn, left(k::text, ${MAX_VALUE + 1}::integer) as k, y, n,
      1 as many, false as rest
    from ranked where rn <= ${limit}::integer
    union all
    select null, null, ${rest}, sum(n), count(*)::integer, true
    from ranked where rn > ${limit}::integer having count(*) > 0
    order by rest, rn`;
}

export type BoundsRow = { n: number; lo: string | null; hi: string | null };

/** How many rows there are, and between what the field lies. */
export function boundsSql(q: TotalsSource, field: string): SQL {
  const ok = usable(q.layer, field);
  const say = (value: SQL) =>
    kindOf(q.layer, field) === "number"
      ? sql`(${value})::float8::text`
      : sql`to_char(${value}, 'YYYY-MM-DD')`;
  const ref = column(field);
  return sql`select count(*)::float8 as n,
    ${say(sql`min(${ref}) filter (where ${ok})`)} as lo,
    ${say(sql`max(${ref}) filter (where ${ok})`)} as hi
    ${from(q)}`;
}

export type StepRow = { step: number; n: number };

/** The rows in each of `steps` steps; a row that came since the bounds were read goes to an end. */
export function histogramSql(
  q: TotalsSource,
  field: string,
  { from: start, step, steps }: { from: number; step: number; steps: number },
): SQL {
  const at = sql`floor((${column(field)}::float8 - ${start}::float8) / ${step}::float8 + 1e-9)`;
  return sql`select greatest(0, least(${steps - 1}::float8, ${at}))::integer as step,
      count(*)::float8 as n
    ${from(q, usable(q.layer, field))} group by 1`;
}

export type LineRow = {
  /** YYYY-MM-DD, the first day of the step. */
  d: string;
  /** 0 for the rest, else the line's rank. */
  line: number;
  k: string | null;
  y: number | null;
};

/** The measure for each step of a date, for one line or for the largest `lines` and the rest. */
export function lineSql(
  q: TotalsSource,
  field: string,
  every: LineStep,
  measure: Measure | undefined,
  by: string | undefined,
  lines: number,
): SQL {
  const step = sql`date_trunc(${every}::text, ${column(field)})`;
  const day = (value: SQL) => sql`to_char(${value}, 'YYYY-MM-DD')`;
  const rows = from(q, usable(q.layer, field));
  if (by === undefined) {
    return sql`select ${day(sql`d`)} as d, 1 as line, null::text as k, y
      from (select ${step} as d, ${measureSql(q.layer, measure)} as y ${rows} group by 1) as g
      order by 1`;
  }
  const rest = adds(measure)
    ? sql`union all select ${day(sql`d`)}, 0, null, sum(y) from ranked
        where line > ${lines}::integer group by d`
    : sql``;
  return sql`
    with g as (
      select ${step} as d, ${column(by)} as k, ${measureSql(q.layer, measure)} as y, count(*) as n
      ${rows} group by 1, 2
    ),
    sized as (select g.*, sum(n) over (partition by k) as size from g),
    ranked as (select d, k, y, dense_rank() over (order by size desc, k) as line from sized)
    select ${day(sql`d`)} as d, line::integer as line, left(k::text, ${MAX_VALUE + 1}::integer) as k, y
    from ranked where line <= ${lines}::integer
    ${rest}
    order by 2, 1`;
}
