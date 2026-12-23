/**
 * "Manages this layer" (D-169) and "may make this map public" (D-170) as SQL,
 * for lists, which ask it of many rows at once. The same rules as
 * `assertManages` in manage.ts, which decides changes to a layer.
 */
import { type SQL, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { rolesWith } from "../auth/roles.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";

/**
 * The column inside its own SQL: Drizzle drops the table's name from a column
 * directly in a selected expression, and a subquery would then read its own.
 */
const outer = (column: SQL | PgColumn): SQL => sql`${column}`;

/** Whether the person is an active user whose role manages layers, read now. */
const isPublisher = (userId: string): SQL => sql`exists (
  select 1 from ${schema.users} pu where pu.id = ${userId}::uuid and pu.status = 'active'
    and pu.role::text = any(${sql.param(rolesWith("manage_layers"))}::text[]))`;

/**
 * Whether one of the person's teams has `manage` on the layer beside a read of
 * all of it; with `canMakePublic`, a team with that switch.
 */
function throughTeam(layerId: SQL | PgColumn, userId: string, canMakePublic: boolean): SQL {
  return sql`exists (
    select 1 from ${schema.permissions} pm
    join ${schema.permissions} pr on pr.team_id = pm.team_id and pr.layer_id = pm.layer_id
      and pr.action = 'read' and pr.row_filter is null
    join ${schema.teamMembers} ptm on ptm.team_id = pm.team_id and ptm.user_id = ${userId}::uuid
    join ${schema.teams} pt on pt.id = pm.team_id
    where pm.layer_id = ${outer(layerId)} and pm.action = 'manage'
      ${canMakePublic ? sql`and pt.can_make_public` : sql``})`;
}

/** Whether someone who isn't an admin manages the layer. False for no layer. */
export const managesLayerSql = (layerId: SQL | PgColumn, userId: string): SQL<boolean> =>
  sql<boolean>`(${isPublisher(userId)} and ${throughTeam(layerId, userId, false)})`;

/**
 * Whether someone who isn't an admin may have the original file of an upload
 * (D-101): it is one of their teams' files, and they manage every layer made
 * from it, since it holds them all.
 */
export const managesWholeUploadSql = (uploadId: SQL | PgColumn, userId: string): SQL<boolean> =>
  sql<boolean>`(${isPublisher(userId)}
    and exists (select 1 from ${schema.uploads} uu
      join ${schema.teamMembers} utm on utm.team_id = uu.team_id and utm.user_id = ${userId}::uuid
      where uu.id = ${outer(uploadId)})
    and not exists (select 1 from ${schema.layers} ul
      where ul.upload_id = ${outer(uploadId)} and not ${throughTeam(sql`ul.id`, userId, false)}))`;

/** Whether one of the person's teams reads the layer, all of it or by a row rule, or everyone does. */
export const readsLayerSql = (
  layerId: SQL | PgColumn,
  userId: string,
): SQL<boolean> => sql<boolean>`(
  exists (select 1 from ${schema.layers} rl where rl.id = ${outer(layerId)} and rl.visibility = 'public')
  or exists (select 1 from ${schema.permissions} rp
    join ${schema.teamMembers} rtm on rtm.team_id = rp.team_id and rtm.user_id = ${userId}::uuid
    where rp.layer_id = ${outer(layerId)} and rp.action = 'read'))`;

/** Whether a layer that isn't public on the map has a row rule: a public map would bypass it. */
export const mapHasRowRuleSql = (mapId: SQL | PgColumn): SQL<boolean> => sql<boolean>`exists (
  select 1 from ${schema.mapLayers} rml
  join ${schema.layers} rll on rll.id = rml.layer_id and rll.visibility <> 'public'
  join ${schema.permissions} rmp on rmp.layer_id = rll.id and rmp.row_filter is not null
  where rml.map_id = ${outer(mapId)})`;

/**
 * Whether the person is a publisher in a team that may make things public, and
 * every layer on the map is public already or managed by such a team of theirs.
 */
export const mapManagedSql = (mapId: SQL | PgColumn, userId: string): SQL<boolean> => sql<boolean>`(
  ${isPublisher(userId)}
  and exists (select 1 from ${schema.teamMembers} stm
    join ${schema.teams} st on st.id = stm.team_id and st.can_make_public
    where stm.user_id = ${userId}::uuid)
  and not exists (select 1 from ${schema.mapLayers} pml
    join ${schema.layers} pl on pl.id = pml.layer_id
    where pml.map_id = ${outer(mapId)} and pl.visibility <> 'public'
      and not ${throughTeam(sql`pl.id`, userId, true)}))`;

/**
 * Whether someone who isn't an admin may make their map public, or private
 * again, and edit it while it is public (D-170): `mapManagedSql`, and no layer
 * it would open has a row rule, anyone's. Whose map it is, and its keys and
 * shares, are for the caller of this.
 */
export const mapPublishableSql = (mapId: SQL | PgColumn, userId: string): SQL<boolean> =>
  sql<boolean>`(${mapManagedSql(mapId, userId)} and not ${mapHasRowRuleSql(mapId)})`;

/** The codes of manage.ts for a layer, said of a map. */
export const mapNotManaged = () =>
  new ApiError(
    403,
    "make_public_required",
    "Every layer of a public map must be public, or managed by a team of yours that may make layers public.",
  );

export const mapRowRuleAdminOnly = () =>
  new ApiError(
    403,
    "row_rule_admin_only",
    "A team has a row rule on a layer of this map, and a public map would bypass it. Only an admin can do that.",
  );
