/**
 * Which feature each file of an import belongs to (D-190). One function writes
 * the statement, for the preview, its lists and the start: what the start writes
 * is what the preview showed.
 *
 * Every file ends in one outcome. In doubt it is none of the features: a missing
 * photo is easier to notice than a wrong one.
 */

import { isWholeNumber } from "@karta/job-types/field-display";
import { attributeKind } from "@karta/job-types/row-rule";
import { type SQL, sql } from "drizzle-orm";
import type { FeatureIdKind } from "../data/query.js";
import type { LayerAttribute } from "../db/schema.js";
import * as schema from "../db/schema.js";
import { type LayerData, liveSql } from "./data.js";

const a = schema.attachments;
const files = schema.attachmentImportFiles;

export type Way = (typeof schema.attachmentImportWay.enumValues)[number];

export const PREVIEW_OUTCOMES = [
  "matched",
  "unmatched",
  "several",
  "over_limit",
  "existing",
  "repeated",
  "unusable",
] as const;
export type PreviewOutcome = (typeof PREVIEW_OUTCOMES)[number];

/** What the statement reads. The caller has checked the field. */
export interface Matching {
  importId: string;
  layerId: string;
  /** The layer's table, and the data its attachments belong to. */
  table: SQL;
  data: LayerData;
  field: string;
  way: Way;
  perFeature: number;
}

/** Whether files can be matched by a field of this type: text, or whole numbers. */
export const isMatchable = (type: string): boolean =>
  attributeKind(type) === "text" || isWholeNumber(type);

/** Spaces of all kinds that a value may end in. */
const SPACES = " \t\n\r\f\v\u00a0\u3000\ufeff";
const trimmed = (text: SQL): SQL => sql`btrim(${text}, ${SPACES}::text)`;

/**
 * How values and names are compared. Both sides go through it: PostgreSQL and the
 * worker may lower a letter differently. Text of single bytes is NFC already.
 */
function compared(text: SQL): SQL {
  const t = trimmed(text);
  return sql`lower(case when octet_length(${t}) = length(${t}) then ${t}
    else normalize(${t}, NFC) end)`;
}

/** The parts of a field that lists file names: between `,` and `;`, without folders. */
const partsSql = (value: SQL): SQL => sql`(
  select split_part(p, '/', -1) as part
  from unnest(string_to_array(translate(${value}, ';\\', ',/'), ',')) as p)`;

const fieldText = (field: string): SQL => sql`t.${sql.identifier(field)}::text`;

/**
 * The statement's CTEs, without the word `with`. The last, `match`, has a row for
 * each file: n, path, size, outcome, problem, value (as the field says it),
 * feature_id (only where it is one feature) and shortened (not by its first name).
 */
export function matchSql(m: Matching): SQL {
  const value = fieldText(m.field);
  const byValue = m.way === "name_has_value";
  const names = byValue ? files.valueNames : files.fileNames;
  const values = byValue
    ? sql`select t.ctid as row, t.${sql.identifier(m.data.idColumn)}::text as fid,
            ${trimmed(value)} as value, ${compared(value)} as name
          from ${m.table} t where ${value} is not null`
    : sql`select t.ctid, t.${sql.identifier(m.data.idColumn)}::text,
            ${trimmed(sql`x.part`)}, ${compared(sql`x.part`)}
          from ${m.table} t cross join lateral ${partsSql(value)} x`;
  const field = sql`${m.field}::text`;
  const nothing = byValue
    ? sql`format('No feature has this name in “%s”.', ${field})`
    : sql`format('No feature names this file in “%s”.', ${field})`;
  return sql`
    files as materialized (
      select ${files.n} as n, ${files.path} as path, ${files.size} as size,
        ${files.contentHash} as content_hash, ${files.status} = 'unusable' as unusable,
        ${files.problem} as problem, ${names} as names
      from ${files} where ${files.importId} = ${m.importId}::uuid
    ),
    names as materialized (
      select f.n, ${compared(sql`u.name`)} as name, u.ord
      from files f cross join lateral unnest(f.names) with ordinality as u(name, ord)
      where not f.unusable
    ),
    -- Not materialized: then it is known to be unique, and the table's values are looked
    -- up in it. Otherwise they may all be sorted, which takes half a minute for many rows.
    wanted as not materialized (
      select name, count(distinct n) as files from names where name <> '' group by name
    ),
    field_values (row, fid, value, name) as (${values}),
    hits as materialized (
      select v.name, min(v.row) <> max(v.row) as several,
        min(v.fid collate "C") as fid, min(v.value collate "C") as value
      from field_values v join wanted w on w.name = v.name
      group by v.name
    ),
    -- The first of its names that any feature has, also when several have it.
    best as (
      select distinct on (s.n) s.n, s.ord, h.several, h.fid, h.value,
        ${byValue ? sql`false` : sql`w.files > 1`} as twins
      from names s join hits h on h.name = s.name join wanted w on w.name = s.name
      order by s.n, s.ord
    ),
    placed as (
      select f.*, b.ord, b.value, b.several, b.twins, b.fid,
        case when f.unusable then 'unusable'
          when b.n is null then 'unmatched'
          when b.several or b.twins then 'several'
          -- Its feature has no id to bind a photo to.
          when b.fid is null then 'unmatched' end as settled
      from files f left join best b on b.n = f.n
    ),
    live as materialized (
      select ${a.featureId} as fid, count(*) as n, array_agg(${a.contentHash}) as hashes
      from ${a}
      where ${liveSql(m.layerId, m.data)}
        and ${a.featureId} in (select fid from placed where settled is null)
      group by ${a.featureId}
    ),
    judged as (
      select p.*, coalesce(l.n, 0) as live,
        case when p.settled is not null then p.settled
          when coalesce(p.content_hash = any(l.hashes), false) then 'existing'
          when p.content_hash is not null and row_number() over (
            partition by p.settled is null, p.fid, p.content_hash
            order by p.path collate "C", p.n) > 1 then 'repeated' end as decided
      from placed p left join live l on p.settled is null and l.fid = p.fid
    ),
    counted as (
      select j.*, coalesce(j.decided, case when j.live
          + count(*) filter (where j.decided is null) over (partition by j.fid)
          > ${m.perFeature}::integer then 'over_limit' else 'matched' end) as outcome
      from judged j
    ),
    match as materialized (
      select n, path, size, outcome, value,
        case when settled is null then fid end as feature_id,
        coalesce(ord > 1, false) as shortened,
        case outcome
          when 'unusable' then problem
          when 'unmatched' then case when value is null then ${nothing}
            else 'The feature it belongs to has no id.' end
          when 'several' then case when several
            then format('Several features have “%s”.', left(value, 200))
            else 'Two files have this name.' end
          when 'over_limit' then format('The feature would get more than %s photos and files.',
            ${m.perFeature}::integer)
          when 'existing' then 'The feature has this file already.'
          when 'repeated' then 'The zip has this file more than once for the feature.'
        end as problem
      from counted
    )`;
}

/** Which files go where, in one number: the same only for the same result. */
export const resultHashSql: SQL = sql`encode(sha256(convert_to(coalesce(
  string_agg(jsonb_build_array(n, outcome, feature_id)::text, '' order by n), ''), 'UTF8')), 'hex')`;

/** `counts` of a preview, over `match`. */
export const countsSql: SQL = sql`json_build_object(
  'files', count(*),
  'matched', count(*) filter (where outcome = 'matched'),
  'features', count(distinct feature_id) filter (where outcome = 'matched'),
  'unmatched', count(*) filter (where outcome = 'unmatched'),
  'several', count(*) filter (where outcome = 'several'),
  'overLimit', count(*) filter (where outcome = 'over_limit'),
  'existing', count(*) filter (where outcome = 'existing'),
  'repeated', count(*) filter (where outcome = 'repeated'),
  'unusable', count(*) filter (where outcome = 'unusable'))`;

/**
 * Up to five files with their features, as JSON; those found by a shortened name
 * first, since they show most of what the matching does. `title`: a column.
 */
export function examplesSql(
  table: SQL,
  id: { column: string; kind: FeatureIdKind },
  title: string | null,
): SQL {
  const cast = { integer: sql`::bigint`, uuid: sql`::uuid`, text: sql`` }[id.kind];
  const said =
    title === null
      ? sql`null::text`
      : sql`(select left(t.${sql.identifier(title)}::text, 200) from ${table} t
        where t.${sql.identifier(id.column)} = e.feature_id${cast} limit 1)`;
  return sql`(
    select coalesce(json_agg(json_build_object('path', e.path, 'value', e.value,
        'featureId', e.feature_id, 'title', ${said})
      order by e.shortened desc, e.path collate "C", e.n), '[]'::json)
    from (
      select * from (
        select distinct on (feature_id) n, path, value, feature_id, shortened
        from match where outcome = 'matched'
        order by feature_id, shortened desc, path collate "C", n
      ) each_feature
      order by shortened desc, path collate "C", n limit 5
    ) e)`;
}

/**
 * For the suggestion, in one pass over the table: how many files find one feature
 * by each of the fields, in each way. Rows of i (the field's place), way, files.
 */
export function suggestSql(
  importId: string,
  table: SQL,
  fields: readonly Pick<LayerAttribute, "name" | "type">[],
): SQL {
  const values = fields.flatMap(({ name, type }, i) => {
    const value = fieldText(name);
    const at = sql`${i}::integer`;
    const byValue = sql`select ${at}, 'name_has_value', ${compared(value)}`;
    // A whole number is no file's name.
    return attributeKind(type) === "text"
      ? [
          byValue,
          sql`select ${at}, 'field_has_name', ${compared(sql`x.part`)} from ${partsSql(value)} x`,
        ]
      : [byValue];
  });
  return sql`
    with names as materialized (
      select f.n, f.way, ${compared(sql`u.name`)} as name, u.ord
      from (
        select ${files.n} as n, 'name_has_value' as way, ${files.valueNames} as names
        from ${files} where ${files.importId} = ${importId}::uuid and ${files.status} <> 'unusable'
        union all
        select ${files.n}, 'field_has_name', ${files.fileNames}
        from ${files} where ${files.importId} = ${importId}::uuid and ${files.status} <> 'unusable'
      ) f cross join lateral unnest(f.names) with ordinality as u(name, ord)
    ),
    -- By the name alone, and not materialized: as in matchSql.
    wanted as not materialized (
      select name, array_agg(distinct way) as ways,
        count(distinct n) filter (where way = 'field_has_name') > 1 as twins
      from names where name <> '' group by name
    ),
    hits as materialized (
      select v.i, v.way, v.name, (v.way = 'field_has_name' and bool_or(w.twins)) or min(t.ctid) <> max(t.ctid) as several
      from ${table} t
      cross join lateral (${sql.join(values, sql` union all `)}) as v(i, way, name)
      join wanted w on w.name = v.name and v.way = any(w.ways)
      group by v.i, v.way, v.name
    ),
    best as (
      select distinct on (h.i, s.way, s.n) h.i, s.way, h.several
      from names s join hits h on h.way = s.way and h.name = s.name
      order by h.i, s.way, s.n, s.ord
    )
    select i, way, (count(*) filter (where not several))::integer as files
    from best group by i, way`;
}

/** A page of `match`, as the list of files shows it. */
export const matchedFileColumns: SQL = sql`path, size::float8 as size, outcome, problem, value,
  feature_id as "featureId"`;
