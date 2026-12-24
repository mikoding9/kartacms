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
/** The ways, the first of equals first. */
export const WAYS: readonly Way[] = schema.attachmentImportWay.enumValues;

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
 * How values and names are compared. Both sides go through it: the worker gives the
 * names as they are written, and only PostgreSQL lowers letters. Text of single bytes is NFC already.
 */
function compared(text: SQL): SQL {
  const t = trimmed(text);
  return sql`lower(case when octet_length(${text}) = length(${text}) then ${t}
    else normalize(${t}, NFC) end)`;
}

/**
 * The file names a field holds, without folders: what lies between `,` and `;`, and,
 * where there is one of these, the whole value too, since a file's name may have a comma.
 * Not when a `/` follows it: then the end would pass for the whole.
 *
 * Each `from` gives rows of `p`, whose name is `partName`. They stand side by side in a
 * lateral query, without a `where` or a query inside: only then does PostgreSQL remember
 * the names of a value that many features have, which is several times faster. So `when`
 * is in here.
 */
const partsOf = (value: SQL, when = sql`true`): { from: SQL; whole: SQL }[] => [
  {
    from: sql`unnest(case when ${when}
      then string_to_array(translate(${value}, ';\\', ',/'), ',') end) as p`,
    whole: sql`false`,
  },
  {
    from: sql`unnest(case when translate(${value}, ',;', '') <> ${value}
      and translate(${value}, '\\', '/') !~ '[,;].*/' then array[translate(${value}, '\\', '/')] end) as p`,
    whole: sql`true`,
  },
];
const partName = sql`split_part(p, '/', -1)`;

const fieldText = (field: string): SQL => sql`t.${sql.identifier(field)}::text`;

/** A row for each name of each file: n, kind (name, folder or file), name, and its place. */
const namesSql = (importId: string, kinds: readonly ("name" | "folder" | "file")[]): SQL => {
  const columns = { name: files.valueNames, folder: files.folderNames, file: files.fileNames };
  const each = kinds.map(
    (kind) => sql`select ${files.n} as n, ${kind}::text as kind, ${columns[kind]} as names
      from ${files} where ${files.importId} = ${importId}::uuid and ${files.status} <> 'unusable'`,
  );
  return sql`select f.n, f.kind, ${compared(sql`u.name`)} as name, u.ord
    from (${sql.join(each, sql` union all `)}) f
    cross join lateral unnest(f.names) with ordinality as u(name, ord)`;
};

/**
 * The statement's CTEs, without the word `with`. The last, `match`, has a row for
 * each file: n, path, size, outcome, problem, value (as the field says it),
 * feature_id (only where it is one feature), shortened (not by its first name) and
 * numbered (by a name of 1 to 3 digits, in a folder that says no feature).
 *
 * In the way `name_has_value` a file has two hits, by its name and by its folder,
 * and both must be of the same feature: photos numbered 1, 2, 3 in a folder for
 * each tree would else go to the trees 1, 2 and 3.
 */
export function matchSql(m: Matching): SQL {
  const value = fieldText(m.field);
  const id = sql`t.${sql.identifier(m.data.idColumn)}::text`;
  const byFile = m.way === "field_has_name";
  const values = byFile
    ? sql`select t.ctid as row, ${id} as fid, ${trimmed(sql`x.part`)} as value, x.name, x.whole
          from ${m.table} t cross join lateral (${sql.join(
            partsOf(value).map(
              ({ from, whole }) =>
                sql`select ${partName} as part, ${compared(partName)} as name, ${whole} as whole
                  from ${from}`,
            ),
            sql` union all `,
          )}) x`
    : sql`select t.ctid as row, ${id} as fid, ${trimmed(value)} as value,
            ${compared(value)} as name, true as whole
          from ${m.table} t where ${value} is not null`;
  // `one`: the hit by what the way goes by first. `other`: by the folder, beside the name.
  const kinds = {
    name_has_value: "name",
    folder_has_value: "folder",
    field_has_name: "file",
  } as const;
  const kind = kinds[m.way];
  const beside = m.way === "name_has_value";
  const field = sql`${m.field}::text`;
  const nothing = {
    name_has_value: sql`format('No feature has this name in “%s”.', ${field})`,
    folder_has_value: sql`case when foldered
      then format('No feature has the name of its folder in “%s”.', ${field})
      else 'It lies in no folder that could name its feature.' end`,
    field_has_name: sql`format('No feature names this file in “%s”.', ${field})`,
  }[m.way];
  return sql`
    files as materialized (
      select ${files.n} as n, ${files.path} as path, ${files.size} as size,
        ${files.contentHash} as content_hash, ${files.status} = 'unusable' as unusable,
        ${files.problem} as problem, cardinality(${files.folderNames}) > 0 as foldered
      from ${files} where ${files.importId} = ${m.importId}::uuid
    ),
    names as materialized (${namesSql(m.importId, beside ? ["name", "folder"] : [kind])}),
    -- Not materialized: then it is known to be unique, and the table's values are looked
    -- up in it. Otherwise they may all be sorted, which takes half a minute for many rows.
    wanted as not materialized (
      select name, count(distinct n) as files from names where name <> '' group by name
    ),
    -- \`offset 0\` keeps the join with \`wanted\` out of the split of each value, where it
    -- would be made again for every feature.
    field_values as (${values} offset 0),
    -- Of a feature whose whole value is a file's name, the parts say nothing.
    found_values as (
      select v.*, ${
        byFile ? sql`v.whole or not bool_or(v.whole) over (partition by v.row)` : sql`true`
      } as counts
      from field_values v join wanted w on w.name = v.name
    ),
    hits as materialized (
      select name, min(row) as row, min(row) <> max(row) as several,
        min(fid collate "C") as fid, min(value collate "C") as value
      from found_values where counts group by name
    ),
    -- Of each kind, the first of its names that any feature has, also when several have it.
    best as materialized (
      select distinct on (s.n, s.kind) s.n, s.kind, s.ord, s.name, h.row, h.several, h.fid, h.value,
        ${byFile ? sql`w.files > 1` : sql`false`} as twins
      from names s join hits h on h.name = s.name join wanted w on w.name = s.name
      order by s.n, s.kind, s.ord
    ),
    told as (
      select coalesce(one.n, other.n) as n, one.ord,
        coalesce(one.value, other.value) as value,
        case when one.n is null then other.fid else one.fid end as fid,
        coalesce(one.twins, false) as twins,
        case when one.n is null then other.several else one.several end as several,
        -- A folder that several features have is not the name's feature either.
        coalesce(one.row <> other.row or (other.several and not one.several), false) as apart,
        -- Perhaps only the photo's number, in a folder of something else.
        ${beside ? sql`other.n is null and one.name ~ '^[0-9]{1,3}$'` : sql`false`} as numbered
      from (select * from best where kind = ${kind}::text) one
      full join (select * from best where kind <> ${kind}::text) other on other.n = one.n
    ),
    placed as (
      select f.*, b.ord, b.value, b.several, b.twins, b.apart, b.fid,
        coalesce(b.numbered and f.foldered, false) as numbered,
        case when f.unusable then 'unusable'
          when b.n is null then 'unmatched'
          when b.several or b.twins or b.apart then 'several'
          -- Its feature has no id to bind a photo to.
          when b.fid is null then 'unmatched' end as settled
      from files f left join told b on b.n = f.n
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
        ${beside ? sql`coalesce(ord, 2) > 1` : sql`false`} as shortened, numbered,
        case outcome
          when 'unusable' then problem
          when 'unmatched' then case when value is null then ${nothing}
            else 'The feature it belongs to has no id.' end
          when 'several' then case when several
            then format('Several features have “%s”.', left(value, 200))
            when apart then 'The name and the folder belong to different features.'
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

/** The feature of each file that has one, and whether it would be added, to compare ways. */
export const sentSql: SQL = sql`coalesce(json_agg(json_build_array(
  n, feature_id, outcome = 'matched')) filter (where feature_id is not null), '[]')`;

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
 * The doubt of a preview, over `match`: files that find features only by a short number,
 * though they lie in different folders. In 101/1.jpg and 102/1.jpg the 1 is perhaps a
 * photo's number, and the folders are features of another layer. Null without a doubt;
 * photos of one folder raise none, since it may only hold them all.
 */
export const numberedSql: SQL = sql`(
  select case when count(distinct regexp_replace(path, '/[^/]*$', '')) > 1 then json_build_object(
    'files', count(*),
    'example', (array_agg(json_build_object('path', path, 'value', value)
      order by path collate "C", n))[1]) end
  from match where numbered and outcome = 'matched')`;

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
 * For the suggestion: how many files find one feature
 * by each of the fields, in each way, by the rules of `matchSql`. A row for each
 * field that any file's name is in: i (its place), and a number for each way.
 */
export function suggestSql(
  importId: string,
  table: SQL,
  fields: readonly Pick<LayerAttribute, "name" | "type">[],
): SQL {
  // A value has mostly neither parts nor folders, and is compared once for both sides.
  const value = sql`t.value`;
  const plain = sql`translate(${value}, ',;/\\', '') = ${value}`;
  const all = (asFile: SQL) => sql`select true, ${asFile}, ${compared(value)}, true`;
  const parts = partsOf(value, sql`not (${plain})`).map(
    ({ from, whole }) => sql`select false, true, ${compared(partName)}, ${whole} from ${from}`,
  );
  const values = fields.map(({ name, type }, i) => {
    // A whole number is no file's name.
    const each =
      attributeKind(type) === "text"
        ? sql.join([all(plain), ...parts], sql` union all `)
        : all(sql`false`);
    return sql`select t.row, ${i}::integer, v.*
      from (select t.ctid as row, ${fieldText(name)} as value from ${table} t) t
      cross join lateral (${each}) v`;
  });
  return sql`
    with names as materialized (${namesSql(importId, ["name", "folder", "file"])}),
    -- By the name alone, and not materialized: as in matchSql.
    wanted as not materialized (
      select name, array_agg(distinct kind = 'file') as in_file,
        count(distinct n) filter (where kind = 'file') > 1 as twins
      from names where name <> '' group by name
    ),
    found_values as (
      select v.i, side.in_file, v.name, w.twins, v.row,
        v.whole or not bool_or(v.whole) over (partition by v.i, side.in_file, v.row) as counts
      -- \`offset 0\`: as in matchSql.
      from (${sql.join(values, sql` union all `)} offset 0) as v(row, i, as_value, as_file, name, whole)
      join wanted w on w.name = v.name
      cross join lateral unnest(w.in_file) as side(in_file)
      where case when side.in_file then v.as_file else v.as_value end
    ),
    hits as materialized (
      select i, in_file, name, min(row) as row,
        (in_file and bool_or(twins)) or min(row) <> max(row) as several
      from found_values where counts group by i, in_file, name
    ),
    best as (
      select distinct on (h.i, s.n, s.kind) h.i, s.n, s.kind, h.row, h.several
      from names s join hits h on h.in_file = (s.kind = 'file') and h.name = s.name
      order by h.i, s.n, s.kind, s.ord
    ),
    told as (
      select i, n,
        bool_and(not several) filter (where kind <> 'file')
          and min(row) filter (where kind <> 'file') = max(row) filter (where kind <> 'file')
          as name_has_value,
        bool_and(not several) filter (where kind = 'folder') as folder_has_value,
        bool_and(not several) filter (where kind = 'file') as field_has_name
      from best group by i, n
    )
    select i, ${sql.join(
      WAYS.map((way) => {
        const column = sql.identifier(way);
        return sql`(count(*) filter (where ${column}))::integer as ${column}`;
      }),
      sql`, `,
    )}
    from told group by i`;
}

/** A page of `match`, as the list of files shows it. */
export const matchedFileColumns: SQL = sql`n, path, size::float8 as size, outcome, problem, value,
  feature_id as "featureId"`;
