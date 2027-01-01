/**
 * Who may read, change and publish a map (D-085, D-113, D-133, D-170): first the rules,
 * for a map that has been read, then the same asked of the database in the transaction
 * of a change, with the map locked (locks.ts).
 */
import { type SQL, sql } from "drizzle-orm";
import * as schema from "../db/schema.js";
import { ApiError, notAChoice } from "../errors.js";
import {
  hiddenOnMapSql,
  type MapLayerScope,
  mapHasRowRuleSql,
  mapManagedSql,
  mapNotManaged,
  mapRowRuleAdminOnly,
} from "../permissions/managed.js";
import { adminRequired, adminShared, keyedMap, mapNotFound } from "./errors.js";
import { sharedWith } from "./readers.js";
import type { MapActor, MapJson, MapRow, MapService, MapState, Tx } from "./types.js";

/**
 * Whether the actor may make the map public (D-170): an
 * admin, or its owner when its layers allow it, no map key (D-113) or admin's
 * share (D-133) leaves the map to admins, and no admin took it down (D-208).
 */
export function canMakeMapPublic(
  map: Omit<MapState, "visibility">,
  actor: Pick<MapActor, "id" | "isAdmin">,
): boolean {
  return (
    actor.isAdmin ||
    (map.ownerId === actor.id &&
      map.activeKeyCount === 0 &&
      !map.adminShared &&
      !map.takenDown &&
      map.publishable)
  );
}

/**
 * Whether the actor may edit the map: an admin, or the owner of a
 * private map (D-085) that has no active map key (D-113) and no share an admin
 * made (D-133). Both expose the map's layers, so its owner may no longer
 * change them. Nor a public map, unless they could make it public (D-170).
 */
export function canEditMap(map: MapState, actor: Pick<MapActor, "id" | "isAdmin">): boolean {
  if (actor.isAdmin) return true;
  return map.visibility === "public"
    ? canMakeMapPublic(map, actor)
    : map.ownerId === actor.id && map.activeKeyCount === 0 && !map.adminShared;
}

/**
 * Whether the owner of a public map may save it only once the layers it doesn't
 * open are off it (D-170): nothing else is in the way.
 */
export function canEditMapWithoutClosed(
  map: MapState & { publishableWithoutClosed: boolean },
  actor: Pick<MapActor, "id" | "isAdmin">,
): boolean {
  return (
    map.visibility === "public" &&
    !canEditMap(map, actor) &&
    canMakeMapPublic({ ...map, publishable: map.publishableWithoutClosed }, actor)
  );
}

/** Whether the actor may work on the map in the editor, with a draft of their own (D-207). */
export function mayWorkOn(map: MapJson, actor: Pick<MapActor, "id" | "isAdmin">): boolean {
  const state = {
    ownerId: map.owner?.id ?? null,
    visibility: map.visibility,
    activeKeyCount: map.activeKeyCount,
    adminShared: map.teams.some((t) => t.grants),
    publishable: map.publishable,
    takenDown: map.takenDown,
    publishableWithoutClosed: map.publishableWithoutClosed,
  };
  return canEditMap(state, actor) || canEditMapWithoutClosed(state, actor);
}

/** The map, for whoever may work on it: 404 for one they can't read, 403 for one they may not change. */
export async function mapToWorkOn(
  maps: Pick<MapService, "get">,
  id: string,
  actor: MapActor,
): Promise<MapJson> {
  const map = await maps.get(id, actor);
  if (!mayWorkOn(map, actor)) {
    throw new ApiError(403, "map_not_editable", "You can't change this map.");
  }
  return map;
}

/** The map's keys that are neither revoked nor expired (D-072), as of the statement. */
export function activeKeys(mapId: SQL | typeof schema.maps.id): SQL<number> {
  return sql<number>`(
    select count(*)::int from ${schema.apiKeys}
    where ${schema.apiKeys.mapId} = ${mapId}
      and ${schema.apiKeys.revokedAt} is null
      and (${schema.apiKeys.expiresAt} is null or ${schema.apiKeys.expiresAt} > now())
  )`;
}

/** Whether the layer is hidden from the actor, in a query of layers and maps. */
export const hiddenFrom = (actor: MapActor | undefined): SQL<boolean> =>
  !actor || actor.isAdmin ? sql<boolean>`false` : hiddenOnMapSql(actor.id);

/** Whether the actor reads the map without owning it: public or shared with a team of theirs. */
export async function readsWithoutOwning(tx: Tx, row: MapRow, actor: MapActor): Promise<boolean> {
  if (row.visibility === "public") return true;
  if (actor.teamIds.length === 0) return false;
  const shared = await tx.execute<{ shared: boolean }>(
    sql`select ${sharedWith(sql`${row.id}::uuid`, actor.teamIds)} as shared`,
  );
  return shared.rows[0]?.shared === true;
}

/**
 * 404 for a map the actor cannot read; 403 for one they read but may not
 * change. Called with the map row locked (`lockMap`), so the active keys are
 * counted after any key whose insert held the row has committed (D-113).
 */
export async function checkEditable(
  tx: Tx,
  row: MapRow,
  actor: MapActor | undefined,
): Promise<void> {
  if (!actor || actor.isAdmin) return;
  await checkWithdrawable(tx, row, actor);
  if (row.visibility !== "private") await checkPublishable(tx, row.id, actor);
}

/**
 * What `checkEditable` asks but for the layers: enough to make the map private
 * or to delete it (D-170), which only narrows what people read. Called with
 * the map locked too.
 */
export async function checkWithdrawable(
  tx: Tx,
  row: MapRow,
  actor: MapActor | undefined,
): Promise<void> {
  if (!actor || actor.isAdmin) return;
  if (row.ownerId !== actor.id) {
    throw (await readsWithoutOwning(tx, row, actor)) ? adminRequired() : mapNotFound(row.id);
  }
  const counts = await tx.execute<{ keys: number; shares: number }>(
    sql`select ${activeKeys(sql`${row.id}::uuid`)} as keys,
      (select count(*)::int from ${schema.mapTeams} mt
        where mt.map_id = ${row.id}::uuid and mt.grants) as shares`,
  );
  const { keys = 0, shares = 0 } = counts.rows[0] ?? {};
  if (keys > 0) throw keyedMap();
  if (shares > 0) throw adminShared();
}

/**
 * Refuses unless the map's layers let the actor make it public (D-170): 403
 * make_public_required, or row_rule_admin_only when only a row rule is in the way.
 * Whoever changes a public map is asked the same; the message says which it is.
 */
export async function checkPublishable(
  tx: Tx,
  mapId: string,
  actor: MapActor,
  { making = false, ...scope }: MapLayerScope & { making?: boolean } = {},
): Promise<void> {
  const id = sql`${mapId}::uuid`;
  const { rows } = await tx.execute<{ managed: boolean; ruled: boolean }>(
    sql`select ${mapManagedSql(id, actor.id, scope)} as managed, ${mapHasRowRuleSql(id, scope)} as ruled`,
  );
  if (rows[0]?.managed !== true) {
    throw mapNotManaged({ isPublic: !making });
  }
  if (rows[0].ruled) throw mapRowRuleAdminOnly();
}

/**
 * 422 layer_not_found for a layer none of the actor's teams reads, exactly as
 * for a missing one (D-085, D-113): a non-admin cannot tell the two apart.
 * Admins read every layer.
 */
export async function checkReadable(actor: MapActor | undefined, layerIds: readonly string[]) {
  if (!actor || actor.isAdmin || layerIds.length === 0) return;
  const [unreadable] = await actor.unreadable(layerIds);
  if (unreadable !== undefined) {
    throw notAChoice("layer", unreadable);
  }
}
