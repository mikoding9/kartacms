/**
 * What a custom tool says when it fails (D-255). The worker ends a recipe_run's error with
 * it, after SAYS. It may tell anything of any layer that the tool read, so only those who
 * can open all layers of that run get it. The schedule of the made layer keeps a copy.
 */
import { eq, type SQL, sql } from "drizzle-orm";
import * as schema from "../db/schema.js";
import { mayReadLayerSql, outer } from "../permissions/managed.js";
import { hasRecipeSql } from "../recipes/made.js";
import type { JobUser } from "./access.js";
import type { DbOrTx } from "./service.js";

const SAYS = " It says: ";

/** An error without the tool's own sentence, unless the person may see it. */
export const withoutToolWords = (error: string | null, sees: boolean): string | null =>
  sees || error === null ? error : (error.split(SAYS, 1)[0] ?? null);

const seesAll = (user: JobUser) => user === "system" || user.isAdmin;

/**
 * For a job by these columns: true unless it ran a recipe with a layer that the person can't
 * open, that is gone, or that some see only in part by now (a run refuses those). The recipe
 * is the one it ran, whatever the layer's is by now.
 */
function seesWordsOfSql(user: JobUser, type: SQL, payload: SQL): SQL<boolean> {
  if (user === "system" || user.isAdmin) return sql<boolean>`true`;
  const recipe = sql`${payload}->'recipe'`;
  return sql<boolean>`(case when ${type} <> 'recipe_run' then true else
    jsonb_typeof(${recipe}->'source') is not distinct from 'string' and not exists (
      select 1 from (
        select jsonb_path_query(${recipe}, '$.source') as id
        union all select jsonb_path_query(${recipe}, '$.steps[*].layer')
        union all select jsonb_path_query(${recipe}, '$.steps[*].inputs.*')
      ) named
      left join ${schema.layers} wl on wl.id::text = lower(named.id #>> '{}')
      where wl.id is null or not ${mayReadLayerSql(sql`wl.id`, user.id)}
        or exists (select 1 from ${schema.permissions} wp
          where wp.layer_id = wl.id and wp.row_filter is not null)) end)`;
}

/** For a query over jobs. Asked only of errors that have such a sentence. */
export const seesToolWordsSql = (user: JobUser): SQL<boolean> => {
  if (seesAll(user)) return sql<boolean>`true`;
  const error = outer(schema.jobs.error);
  return sql<boolean>`(case when position(${SAYS} in coalesce(${error}, '')) = 0 then true
    else ${seesWordsOfSql(user, outer(schema.jobs.type), outer(schema.jobs.payload))} end)`;
};

/** The job's error as the person may see it, to search in: what is found must tell no more. */
export const shownErrorSql = (user: JobUser): SQL =>
  sql`(case when ${seesToolWordsSql(user)} then ${outer(schema.jobs.error)}
    else split_part(${outer(schema.jobs.error)}, ${SAYS}, 1) end)`;

/**
 * For a query over layer_schedules: whether the person may see the tool's words in its last
 * error. Without the job nobody can tell which layers it read.
 */
export function seesScheduleWordsSql(user: JobUser): SQL<boolean> {
  if (seesAll(user)) return sql<boolean>`true`;
  const s = schema.layerSchedules;
  return sql<boolean>`coalesce(
    (select ${seesWordsOfSql(user, sql`wj.type`, sql`wj.payload`)} from ${schema.jobs} wj
      where wj.id = ${outer(s.jobId)}),
    not ${hasRecipeSql(outer(s.layerId))})`;
}

/** The schedule's last error as the person may see it. */
export async function lastErrorOf(
  tx: DbOrTx,
  { layerId, lastError }: Pick<typeof schema.layerSchedules.$inferSelect, "layerId" | "lastError">,
  user: JobUser,
): Promise<string | null> {
  if (!lastError?.includes(SAYS)) return lastError;
  const [row] = await tx
    .select({ sees: seesScheduleWordsSql(user) })
    .from(schema.layerSchedules)
    .where(eq(schema.layerSchedules.layerId, layerId));
  return withoutToolWords(lastError, row?.sees === true);
}
