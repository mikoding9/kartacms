/**
 * Files that no layer uses (D-258): what the panel lists as such, what a person is told
 * they hold, and what the clean-up may delete.
 */
import { type SQL, sql } from "drizzle-orm";
import * as schema from "../db/schema.js";
import type { DbOrTx } from "../jobs/service.js";
import { outer } from "../permissions/managed.js";

const u = schema.uploads;

/** The grace period of replaced builds (rule 7), for earlier files of replaced data (D-258). */
export const REPLACED_GRACE_SECONDS = 24 * 60 * 60;

/** The jobs that load a file into a layer. */
export const LOAD_JOB_TYPES = ["vector_ingest", "raster_build"];

/** The layers a load job made or filled, as text: its own, and those its result lists. */
const madeBy = (job: string): SQL => sql`(
  select ${sql.raw(job)}.layer_id::text as id
  union
  select jsonb_array_elements_text(
    case when jsonb_typeof(${sql.raw(job)}.result -> 'layer_ids') = 'array'
      then ${sql.raw(job)}.result -> 'layer_ids' else '[]'::jsonb end))`;

/**
 * For a query over uploads: a stored file that no layer names and no job reads, as
 * `delete` judges it. Never the zip of an import of photos, a file that a schedule
 * fetched or the sample data, which go by their own rules.
 */
export const idleUpload: SQL = sql`(${u.status} not in ('pending', 'aborted')
  and not ${u.forAttachments} and ${u.scheduleLayerId} is null and ${u.sample} is null
  and not exists (select 1 from ${schema.layers} nl where nl.upload_id = ${outer(u.id)})
  and not exists (select 1 from ${schema.jobs} nj where nj.upload_id = ${outer(u.id)}
    and nj.type <> 'drop_uploaded_table' and nj.status in ('queued', 'running')))`;

/**
 * For a query over uploads: an earlier file of a layer that is still there. A load of it
 * into the layer went well, and the layer's data was replaced since. One read of the
 * file's own jobs.
 */
export const earlierUpload: SQL = sql`(${idleUpload}
  and exists (
    select 1 from ${schema.jobs} ej
    cross join lateral ${madeBy("ej")} made
    join ${schema.layers} el on el.id::text = made.id
    where ej.upload_id = ${outer(u.id)} and ej.status = 'succeeded'
      and ej.type = any(${sql.param(LOAD_JOB_TYPES)}::text[])))`;

/**
 * For a query over uploads: a file that no layer uses, which only takes room. An earlier
 * file of a living layer is not one: Karta keeps the one before, and deletes older ones
 * itself.
 */
export const unusedUpload: SQL = sql`(${idleUpload} and not ${earlierUpload})`;

/** The bytes of such files that count for the person's storage limit (D-196). */
export async function unusedBytes(tx: DbOrTx, userId: string): Promise<number> {
  const [row] = await tx
    .select({ bytes: sql<number>`coalesce(sum(${u.size}), 0)::float8` })
    .from(u)
    .where(sql`${u.countsFor} = ${userId}::uuid and ${unusedUpload}`);
  return row?.bytes ?? 0;
}

/**
 * The files of each living layer in order: the present one is 1, then the others, newest
 * first. `left_at` is when the file two places before was first loaded: when a file of
 * place 3 or more left the two that are kept. Reads the loads that went well, once.
 */
const placed: SQL = sql`
  with loads as (
    select made.id as layer_id, j.upload_id,
      min(j.finished_at) as first_at, max(j.finished_at) as last_at
    from ${schema.jobs} j
    cross join lateral ${madeBy("j")} made
    where j.status = 'succeeded' and j.upload_id is not null and made.id is not null
      and j.type = any(${sql.param(LOAD_JOB_TYPES)}::text[])
    group by made.id, j.upload_id
  ),
  placed as (
    select lo.upload_id, l.id as layer_id,
      row_number() over files as place,
      lag(lo.first_at, 2) over files as left_at
    from loads lo
    join ${schema.layers} l on l.id::text = lo.layer_id
    window files as (
      partition by lo.layer_id
      order by (lo.upload_id is not distinct from l.upload_id) desc,
        lo.last_at desc, lo.upload_id)
  )`;

/**
 * For a query over uploads: an earlier file of a layer whose data was replaced, which
 * left "the present file and the one before" longer ago than the grace period.
 *
 * One statement for all files. A file goes when it is the third or later, past the grace
 * period, for every living layer it was loaded into. So a file that is the one before
 * for any layer is none of these.
 *
 * The clean-up must also have known the file as an earlier one for the grace period. It
 * writes that down for the first time after the upgrade that brought this, so nothing goes
 * before then.
 */
export const replacedUpload = (graceSeconds: number): SQL => sql`(${u.status} = 'done'
  and ${idleUpload}
  and ${u.earlierSince} < now() - make_interval(secs => ${graceSeconds}::float8)
  and ${u.id} in (${placed}
    select p.upload_id from placed p
    group by p.upload_id
    having bool_and(p.place >= 3
      and p.left_at < now() - make_interval(secs => ${graceSeconds}::float8))
  ))`;

/** An earlier file among `ids`: the layer it is nearest to, and when it goes, if it does. */
export interface EarlierFile {
  uploadId: string;
  layerId: string;
  /** Null: it is the one before for a layer, and stays. */
  deletedAfter: Date | null;
}

/** Which of these idle files are earlier files of living layers (`replacedUpload`'s view). */
export async function earlierFiles(
  tx: DbOrTx,
  ids: string[],
  graceSeconds: number,
): Promise<EarlierFile[]> {
  if (ids.length === 0) return [];
  const found = await tx.execute<{
    upload_id: string;
    layer_id: string;
    deleted_after: Date | string | null;
  }>(sql`${placed}
    select p.upload_id,
      (array_agg(p.layer_id order by p.place, p.layer_id))[1] as layer_id,
      case when min(p.place) >= 3 then
        greatest(max(p.left_at), coalesce(max(up.earlier_since), now()))
          + make_interval(secs => ${graceSeconds}::float8) end as deleted_after
    from placed p
    join ${u} up on up.id = p.upload_id
    where p.upload_id = any(${sql.param(ids)}::uuid[]) and p.place >= 2
    group by p.upload_id`);
  return found.rows.map((row) => ({
    uploadId: row.upload_id,
    layerId: row.layer_id,
    deletedAfter: row.deleted_after === null ? null : new Date(row.deleted_after),
  }));
}
