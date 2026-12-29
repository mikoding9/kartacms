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
export const outer = (column: SQL | PgColumn): SQL => sql`${column}`;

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

/**
 * Whether the layer reads through the map by the caller's own rights only: it
 * isn't public, and the map isn't a public one that opens it (D-170). For a
 * query that selects from both tables.
 */
export const notOpenedSql: SQL<boolean> = sql<boolean>`(${schema.layers}.visibility <> 'public'
  and not (${schema.maps}.visibility = 'public'
    and ${schema.layers}.id = any(${schema.maps}.opened_layer_ids)))`;

/**
 * Whether the person reads nothing of the layer, not even through the map:
 * `notOpenedSql`, no permission of a team of theirs, nor a share that grants it
 * (D-168). They are then told nothing about it either.
 */
export const hiddenOnMapSql = (userId: string): SQL<boolean> => sql<boolean>`(${notOpenedSql}
  and not ${readsLayerSql(sql`${schema.layers}.id`, userId)}
  and not exists (select 1 from ${schema.mapTeams} hmt
    join ${schema.teamMembers} htm on htm.team_id = hmt.team_id and htm.user_id = ${userId}::uuid
    where hmt.map_id = ${schema.maps}.id and hmt.grants
      and ${schema.layers}.id = any(hmt.granted_layer_ids)))`;

/**
 * Whether a team of the person's gives them all of the layer on the map: by a read
 * without a row rule, or by an admin's share that grants it, where the team has no
 * permission of its own (D-168). As `throughTeams` in tiles/access.ts.
 */
const readsWholeOnMapSql = (userId: string): SQL<boolean> => sql<boolean>`exists (
  select 1 from ${schema.teamMembers} wtm
  left join ${schema.permissions} wp on wp.team_id = wtm.team_id
    and wp.layer_id = ${schema.layers}.id and wp.action = 'read'
  left join ${schema.mapTeams} wmt on wmt.team_id = wtm.team_id
    and wmt.map_id = ${schema.maps}.id and wmt.grants
  where wtm.user_id = ${userId}::uuid
    and case when wp.team_id is null then ${schema.layers}.id = any(wmt.granted_layer_ids)
      else wp.row_filter is null end)`;

/**
 * Whether the person sent the very picture the map has now, as the audit log says.
 * Only an owner or an admin can; an entry that is missing or has expired reads as no.
 */
const sentPictureSql = (userId: string): SQL<boolean> => sql<boolean>`exists (
  select 1 from ${schema.auditEvents} pae
  where pae.actor_id = ${userId}::uuid and pae.entity_type = 'map' and pae.action = 'set_thumbnail'
    and pae.details ->> 'thumbnail' = ${schema.maps}.thumbnail_id::text)`;

/**
 * Whether the map's picture is kept from the person, who is not an admin. It was
 * drawn with the rights of whoever saved the map, so it may show:
 * - a layer hidden from them, or one that a public map doesn't open (D-170),
 *   which its owner may still see if they can read it;
 * - rows of a layer that they read only under a row rule (D-223), unless they sent
 *   the picture themselves.
 * For a query that selects from the maps.
 */
export const mapPictureHiddenSql = (userId: string): SQL<boolean> => sql<boolean>`(
  exists (select 1 from ${schema.mapLayers} hml
    join ${schema.layers} on ${schema.layers}.id = hml.layer_id
    where hml.map_id = ${schema.maps}.id and ${notOpenedSql}
      and ((${schema.maps}.visibility = 'public'
          and ${schema.maps}.owner_id is distinct from ${userId}::uuid)
        or ${hiddenOnMapSql(userId)}
        or (not ${readsWholeOnMapSql(userId)} and not ${sentPictureSql(userId)}))))`;

/**
 * Which layers of a public map count: all of them, or, with `opened`, only
 * those it opens, so that a closed one may be taken off (D-170).
 */
export interface MapLayerScope {
  opened?: boolean;
}

const inScope = (mapId: SQL | PgColumn, layerId: SQL, { opened = false }: MapLayerScope): SQL =>
  opened
    ? sql`and ${layerId} = any((select om.opened_layer_ids from ${schema.maps} om
        where om.id = ${outer(mapId)})::uuid[])`
    : sql``;

/** Whether a layer that isn't public on the map has a row rule: a public map would bypass it. */
export const mapHasRowRuleSql = (
  mapId: SQL | PgColumn,
  scope: MapLayerScope = {},
): SQL<boolean> => sql<boolean>`exists (
  select 1 from ${schema.mapLayers} rml
  join ${schema.layers} rll on rll.id = rml.layer_id and rll.visibility <> 'public'
  join ${schema.permissions} rmp on rmp.layer_id = rll.id and rmp.row_filter is not null
  where rml.map_id = ${outer(mapId)} ${inScope(mapId, sql`rll.id`, scope)})`;

/**
 * Whether the person is a publisher in a team that may make things public, and
 * every layer on the map is public already or managed by such a team of theirs.
 */
export const mapManagedSql = (
  mapId: SQL | PgColumn,
  userId: string,
  scope: MapLayerScope = {},
): SQL<boolean> => sql<boolean>`(
  ${isPublisher(userId)}
  and exists (select 1 from ${schema.teamMembers} stm
    join ${schema.teams} st on st.id = stm.team_id and st.can_make_public
    where stm.user_id = ${userId}::uuid)
  and not exists (select 1 from ${schema.mapLayers} pml
    join ${schema.layers} pl on pl.id = pml.layer_id
    where pml.map_id = ${outer(mapId)} and pl.visibility <> 'public' ${inScope(mapId, sql`pl.id`, scope)}
      and not ${throughTeam(sql`pl.id`, userId, true)}))`;

/**
 * Whether someone who isn't an admin may make their map public, or private
 * again, and edit it while it is public (D-170): `mapManagedSql`, and no layer
 * it would open has a row rule, anyone's. Whose map it is, and its keys and
 * shares, are for the caller of this.
 */
export const mapPublishableSql = (
  mapId: SQL | PgColumn,
  userId: string,
  scope: MapLayerScope = {},
): SQL<boolean> =>
  sql<boolean>`(${mapManagedSql(mapId, userId, scope)} and not ${mapHasRowRuleSql(mapId, scope)})`;

/** Whether the person is an active admin, read now. */
const isActiveAdmin = (userId: string): SQL => sql`exists (
  select 1 from ${schema.users} au where au.id = ${userId}::uuid and au.status = 'active'
    and au.role::text = any(${sql.param(rolesWith("administer"))}::text[]))`;

/** `readsLayerSql` for anyone, an admin too. */
export const mayReadLayerSql = (layerId: SQL | PgColumn, userId: string): SQL<boolean> =>
  sql<boolean>`(${isActiveAdmin(userId)} or ${readsLayerSql(layerId, userId)})`;

/**
 * Whether what was worked out from all rows of the layer may be shown to the person: they
 * read it, and nobody has a row rule on it, or they are an admin.
 */
export const readsWithoutRulesSql = (layerId: SQL | PgColumn, userId: string): SQL<boolean> =>
  sql<boolean>`(${isActiveAdmin(userId)} or (${readsLayerSql(layerId, userId)}
    and not exists (select 1 from ${schema.permissions} nrp
      where nrp.layer_id = ${outer(layerId)} and nrp.row_filter is not null)))`;

/**
 * Whether the person could open this one layer, which isn't public, to everyone
 * (D-170): `mapPublishableSql` for a single layer, and for admins too.
 */
export const mayOpenLayerSql = (layerId: SQL | PgColumn, userId: string): SQL<boolean> =>
  sql<boolean>`(${isActiveAdmin(userId)} or (${isPublisher(userId)}
    and ${throughTeam(layerId, userId, true)}
    and not exists (select 1 from ${schema.permissions} orp
      where orp.layer_id = ${outer(layerId)} and orp.row_filter is not null)))`;

/** The codes of manage.ts for a layer, said of a map. */
export const mapNotManaged = ({ isPublic }: { isPublic: boolean }) =>
  new ApiError(
    403,
    "make_public_required",
    isPublic
      ? "This map is public, so only someone who could make it public may change it: a member of a team with “Can make public”, which an admin sets. Each of its layers must be public already, or managed by such a team of yours."
      : "To make a map public, be in a team that may make layers public. Each of its layers must be public already, or managed by such a team of yours.",
  );

export const mapTakenDown = () =>
  new ApiError(
    403,
    "taken_down",
    "An admin made this map private. Only an admin can make it public again.",
  );

/** Only what is public can be in the catalogue (D-208). */
export const notPublic = (what: "map" | "layer") =>
  new ApiError(409, "not_public", `Only a public ${what} can be listed in the catalogue.`);

export const mapRowRuleAdminOnly = () =>
  new ApiError(
    403,
    "row_rule_admin_only",
    "A team has a row rule on a layer of this map, and a public map would bypass it. Only an admin can do that.",
  );
