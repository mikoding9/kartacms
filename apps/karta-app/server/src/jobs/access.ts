/**
 * Who sees and steers a job (D-145, D-169): an admin every one; a publisher
 * their own and those of layers they manage; anyone else only their own.
 */
import { eq, or, type SQL, sql } from "drizzle-orm";
import type { CurrentUser } from "../auth/guard.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import { assertManages, isAdminNow } from "../permissions/manage.js";
import { managesLayerSql, outer, readsWithoutRulesSql } from "../permissions/managed.js";
import { assertUploadTeam, uploadRights } from "../uploads/access.js";
import type { DbOrTx, JobRow } from "./service.js";

/** Who asks. `system`: the app itself, after its own checks; never from a request. */
export type JobUser = Pick<CurrentUser, "id" | "isAdmin" | "key"> | "system";

/** The jobs the person sees; undefined for all of them. */
export function visibleJobs(user: JobUser): SQL | undefined {
  if (user === "system" || user.isAdmin) return undefined;
  return or(eq(schema.jobs.createdBy, user.id), managesLayerSql(schema.jobs.layerId, user.id));
}

/**
 * What a job is about, to tell it from others of its type: its layer's title, its
 * file's name, or the font or icon set it builds, which everyone sees. Someone who sees a job because they started it may have
 * lost its layer since, so a title needs the right to manage the layer, and a
 * file's name their own upload. A layer that isn't made yet (D-253) has the title its
 * maker gave it.
 */
export function subjectSql(user: JobUser): SQL<string | null> {
  const all = user === "system" || user.isAdmin;
  const layer = all ? sql`true` : managesLayerSql(schema.jobs.layerId, user.id);
  const file = all ? sql`true` : sql`su.uploaded_by = ${user.id}::uuid`;
  const mine = all ? sql`true` : sql`${outer(schema.jobs.createdBy)} = ${user.id}::uuid`;
  return sql<string | null>`coalesce(
    (select sl.title from ${schema.layers} sl where sl.id = ${outer(schema.jobs.layerId)} and ${layer}),
    (select su.filename from ${schema.uploads} su where su.id = ${outer(schema.jobs.uploadId)} and ${file}),
    (select ${outer(schema.jobs.payload)}->>'title'
      where ${outer(schema.jobs.type)} = 'recipe_run' and ${outer(schema.jobs.layerId)} is null
        and ${mine}),
    (select coalesce(sf.name, sf.filename) from ${schema.fonts} sf
      where ${outer(schema.jobs.type)} = 'glyph_build' and sf.id::text = ${outer(schema.jobs.payload)}->>'font_id'),
    (select ss.name from ${schema.spriteSets} ss
      where ${outer(schema.jobs.type)} = 'sprite_build' and ss.id::text = ${outer(schema.jobs.payload)}->>'sprite_set_id')
  )`;
}

/**
 * Whether the person may see how many features a recipe's steps left (D-253): as in the
 * recipe itself, those who can open its source, without a row rule on it. Once that is deleted, whose rights it used.
 */
export function seesCountsSql(user: JobUser): SQL<boolean> {
  if (user === "system" || user.isAdmin) return sql<boolean>`true`;
  const source = sql`${outer(schema.jobs.payload)}->'recipe'->>'source'`;
  return sql<boolean>`(${outer(schema.jobs.type)} = 'recipe_run' and coalesce(
    (select ${readsWithoutRulesSql(sql`cl.id`, user.id)} from ${schema.layers} cl
      where cl.id::text = lower(${source})),
    ${outer(schema.jobs.payload)}->>'owner_id' = ${user.id}, false))`;
}

/** The layer a job reads, builds or empties; null for one that makes new layers, or has none. */
function layerOf(job: Pick<JobRow, "layerId" | "payload">): string | null {
  const named = (job.payload as { layer_id?: unknown } | null)?.layer_id;
  return typeof named === "string" ? named : job.layerId;
}

/**
 * Refuses a retry unless the person could start the same work now: they manage
 * its layer, or may still upload into the team that gets the new layers. A
 * job being their own isn't enough. Call it before the layer or the upload is
 * locked. Resolves to whether they are an admin.
 */
export async function assertMayRetry(
  tx: DbOrTx,
  user: JobUser,
  job: Pick<JobRow, "type" | "layerId" | "payload" | "createdBy">,
): Promise<{ isAdmin: boolean }> {
  if (user === "system" || (await isAdminNow(tx, user))) return { isAdmin: true };
  const layerId = layerOf(job);
  if (layerId !== null) {
    await assertManages(tx, user, layerId);
    return { isAdmin: false };
  }
  const own = job.createdBy === user.id;
  const rights = await uploadRights(tx, user);
  if (own && ["vector_ingest", "raster_build", "layer_create", "recipe_run"].includes(job.type)) {
    // The team the worker will give the layers to.
    const teamId = (job.payload as { team_id?: unknown } | null)?.team_id;
    await assertUploadTeam(tx, rights, typeof teamId === "string" ? teamId : null);
    return { isAdmin: false };
  }
  // The table of a layer they deleted: the worker keeps one that a layer uses.
  if (own && rights.publisher && job.type === "drop_uploaded_table") return { isAdmin: false };
  throw new ApiError(403, "admin_required", "Only admins can retry this job.");
}

/** Refuses a cancel unless the job is the person's own or of a layer they manage now. */
export async function assertMayCancel(
  tx: DbOrTx,
  user: JobUser,
  job: Pick<JobRow, "layerId" | "createdBy">,
): Promise<void> {
  if (user === "system" || job.createdBy === user.id || (await isAdminNow(tx, user))) return;
  if (job.layerId === null) {
    throw new ApiError(403, "admin_required", "Only admins can cancel this job.");
  }
  await assertManages(tx, user, job.layerId);
}
