import type { RowRule } from "@karta/job-types/row-rule";
import type {
  CachedLayer,
  CachedMap,
  CachedPermission,
  CatalogSnapshot,
} from "../catalog/cache.js";
import type { TileCaller } from "./types.js";

/** What the access check reads from the catalog cache. */
export type AccessCatalog = Pick<CatalogSnapshot, "mapsById" | "permissionsByRole">;

/**
 * Whether a caller may read a layer, and how much of it: the whole layer, or
 * the rows a row rule allows (D-084). The rule is compiled into the tile SQL.
 */
export type LayerAccess = { read: false } | { read: true; rowFilter: RowRule | null };

const NONE: LayerAccess = { read: false };
const WHOLE: LayerAccess = { read: true, rowFilter: null };

/** Whether the cached map lists the layer (D-026): cached membership, no lookup. */
export function mapHasLayer(map: CachedMap, layerId: string): boolean {
  return map.layers.some((l) => l.layerId === layerId);
}

/** The map a map token or map key is for; undefined for every other caller. */
export function callerMapId(caller: TileCaller): string | undefined {
  if (caller.kind === "token") return caller.claims.map;
  if (caller.kind === "key" && caller.key.kind === "map") return caller.key.mapId ?? undefined;
  return undefined;
}

/** A token's layer limit narrows private access only (D-044 item 8). */
function withinLimit(caller: TileCaller, layerId: string): boolean {
  if (caller.kind !== "token") return true;
  const { layers } = caller.claims;
  return layers === undefined || layers.includes(layerId);
}

/**
 * A role's permission as access. A row rule holds in live mode only (D-043):
 * on a cached or published layer it denies, as does a rule that no longer
 * fits the layer's attributes (D-086: fail closed).
 */
function permissionAccess(
  permission: CachedPermission | undefined,
  layer: CachedLayer,
): LayerAccess {
  if (!permission) return NONE;
  const { rowFilter } = permission;
  if (rowFilter === null) return WHOLE;
  if (rowFilter === "invalid" || layer.mode !== "live") return NONE;
  return { read: true, rowFilter };
}

/** What a non-admin role may read of the layer (D-083). */
export function roleAccess(
  roleId: string,
  layer: CachedLayer,
  catalog: Pick<AccessCatalog, "permissionsByRole">,
): LayerAccess {
  return permissionAccess(catalog.permissionsByRole.get(roleId)?.get(layer.id), layer);
}

/**
 * What a role reads of a layer through a map shared with it (D-133): its own
 * permission when it has one, row rule included, so a misfit or a rule on a
 * layer that isn't live still denies; otherwise the whole layer when an admin
 * shared the map (`grants`), and nothing when its owner did.
 */
function sharedAccess(
  roleId: string,
  grants: boolean,
  layer: CachedLayer,
  catalog: Pick<AccessCatalog, "permissionsByRole">,
): LayerAccess {
  const permission = catalog.permissionsByRole.get(roleId)?.get(layer.id);
  if (permission) return permissionAccess(permission, layer);
  return grants ? WHOLE : NONE;
}

/** The share of `via` for the role, when the map holds the layer (D-133). */
function shareOf(via: CachedMap | undefined, layerId: string, roleId: string): boolean | undefined {
  return via && mapHasLayer(via, layerId) ? via.roles.get(roleId) : undefined;
}

/**
 * Read check for the tile path, from the caller and cached catalog data
 * alone: no database round trip (D-044). `via` is the map named by `?map=`
 * (D-071).
 *
 * 1. A public layer: anyone, whole.
 * 2. Through `via`, when the layer is in it: whole if the map is public, or
 *    the token or map key names it (within a token's layer limit).
 * 3. A token that names no map: an admin's reads every layer whole, within
 *    its limit; any other reads what its role's permission allows (D-083),
 *    within its limit, or through `via` shared with its role (D-133).
 * 4. A map token or map key, without `via` or through another map: the layers
 *    of its own map, whole (D-072: QGIS reads them directly).
 * 5. A personal key, while its user is active: an admin's reads every layer
 *    whole; any other reads as its user's role (D-085), through `via` shared
 *    with that role too (D-133).
 * 6. A row rule on a layer that is not live, or one that no longer fits the
 *    layer, reads nothing (D-086).
 */
export function layerAccess(
  caller: TileCaller,
  layer: CachedLayer,
  via: CachedMap | undefined,
  snapshot: AccessCatalog,
): LayerAccess {
  if (layer.visibility === "public") return WHOLE;
  const ownMap = callerMapId(caller);
  if (via && mapHasLayer(via, layer.id)) {
    if (via.visibility === "public") return WHOLE;
    if (ownMap !== undefined && ownMap === via.id && withinLimit(caller, layer.id)) return WHOLE;
  }
  if (caller.kind === "token" && caller.claims.map === undefined) {
    if (!withinLimit(caller, layer.id)) return NONE;
    if (caller.claims.admin) return WHOLE;
    const role = caller.claims.role;
    const grants = shareOf(via, layer.id, role);
    return grants === undefined
      ? roleAccess(role, layer, snapshot)
      : sharedAccess(role, grants, layer, snapshot);
  }
  if (ownMap !== undefined) {
    const own = snapshot.mapsById.get(ownMap);
    return own !== undefined && mapHasLayer(own, layer.id) && withinLimit(caller, layer.id)
      ? WHOLE
      : NONE;
  }
  if (caller.kind === "key" && caller.key.kind === "personal") {
    const { userId, userActive, userIsAdmin, userRoleId } = caller.key;
    if (userId === null || !userActive) return NONE;
    if (userIsAdmin) return WHOLE;
    if (!userRoleId) return NONE;
    const grants = shareOf(via, layer.id, userRoleId);
    return grants === undefined
      ? roleAccess(userRoleId, layer, snapshot)
      : sharedAccess(userRoleId, grants, layer, snapshot);
  }
  return NONE;
}

/** Layer-level read check: `layerAccess(...).read`, whole or by a row rule. */
export function canReadLayer(
  caller: TileCaller,
  layer: CachedLayer,
  via: CachedMap | undefined,
  snapshot: AccessCatalog,
): boolean {
  return layerAccess(caller, layer, via, snapshot).read;
}

/**
 * Map-level read check for /pub/maps, from the caller and the cached map
 * alone (D-044, D-071, D-085). A public map is anyone's. A private one is read
 * by an admin token, a token or key naming the map, an active admin's personal
 * key, and its owner: a non-admin token whose subject is the owner, or the
 * owner's personal key while they are active, and a member of a role it is
 * shared with, by token or personal key (D-133). The map's layers are then
 * checked one by one with `layerAccess`, with the map as `via`: an owner's
 * private map is not sharing, so they read its layers as their role.
 */
export function canReadMap(caller: TileCaller, map: CachedMap): boolean {
  if (map.visibility === "public") return true;
  if (callerMapId(caller) === map.id) return true;
  if (caller.kind === "token") {
    if (caller.claims.map !== undefined) return false;
    return (
      caller.claims.admin ||
      (map.ownerId !== null && caller.claims.sub === map.ownerId) ||
      map.roles.has(caller.claims.role)
    );
  }
  if (caller.kind === "key" && caller.key.kind === "personal") {
    const { userId, userActive, userIsAdmin, userRoleId } = caller.key;
    if (userId === null || !userActive) return false;
    return (
      userIsAdmin || userId === map.ownerId || (userRoleId !== null && map.roles.has(userRoleId))
    );
  }
  return false;
}

/**
 * The map named by `?map=<slug>` (D-071), from the cache. An unknown slug is
 * as if absent; it never refuses the request on its own.
 */
export function mapFromQuery(
  slug: string | undefined,
  mapsBySlug: ReadonlyMap<string, CachedMap>,
): CachedMap | undefined {
  return slug ? mapsBySlug.get(slug) : undefined;
}

/**
 * Whether a response about this layer is the same for everyone: the layer is
 * public, or it is read through a public map that holds it (D-071).
 */
export function isPublicRead(layer: CachedLayer, via?: CachedMap): boolean {
  if (layer.visibility === "public") return true;
  return via?.visibility === "public" && mapHasLayer(via, layer.id);
}

/**
 * Live tiles must revalidate so edits made outside kartaCMS reach clients
 * (D-042); the byte-hash ETag keeps revalidation cheap. Private tiles, and
 * those read through a key or token, must not sit in shared caches.
 */
export function tileCacheControl(layer: CachedLayer, via?: CachedMap): string {
  return isPublicRead(layer, via) ? "public, no-cache" : "private, no-cache";
}
