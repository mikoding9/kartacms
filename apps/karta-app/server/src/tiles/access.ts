import type { CachedApiKey, CachedLayer, CachedMap } from "../catalog/cache.js";
import type { TileCaller } from "./types.js";

/** Whether the cached map lists the layer (D-026): cached membership, no lookup. */
export function mapHasLayer(map: CachedMap, layerId: string): boolean {
  return map.layers.some((l) => l.layerId === layerId);
}

/** A personal key reads as its user: only while the user exists, is active and is an admin. */
function personalKeyReads(key: CachedApiKey): boolean {
  return key.kind === "personal" && key.userId !== null && key.userActive && key.userIsAdmin;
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
 * Layer-level read check for the tile path, from the caller and cached catalog
 * data alone: no database round trip (D-044). `via` is the map named by
 * `?map=` (D-071); `maps` is the cached maps by id, for map tokens and map keys
 * read without that map.
 *
 * 1. A public layer: anyone.
 * 2. Through `via`, when the layer is in it: if the map is public, or the
 *    token or map key names it.
 * 3. An admin token without a map: every layer, within its layer limit.
 * 4. A map token or map key, without `via` or through another map: the layers
 *    of its own map (D-072: QGIS reads them directly).
 * 5. A personal key: everything, while its user is an active admin. Role
 *    permissions come later.
 */
export function canReadLayer(
  caller: TileCaller,
  layer: CachedLayer,
  via?: CachedMap,
  maps?: ReadonlyMap<string, CachedMap>,
): boolean {
  if (layer.visibility === "public") return true;
  const ownMap = callerMapId(caller);
  if (via && mapHasLayer(via, layer.id)) {
    if (via.visibility === "public") return true;
    if (ownMap === via.id && withinLimit(caller, layer.id)) return true;
  }
  if (caller.kind === "token") {
    const { admin, map } = caller.claims;
    // Non-admin roles get no private layers yet: role permissions arrive with
    // the permissions table in a later milestone.
    if (admin && map === undefined) return withinLimit(caller, layer.id);
  }
  if (ownMap !== undefined) {
    const own = maps?.get(ownMap);
    return own !== undefined && mapHasLayer(own, layer.id) && withinLimit(caller, layer.id);
  }
  if (caller.kind === "key") return personalKeyReads(caller.key);
  return false;
}

/**
 * Map-level read check for /pub/maps, from the caller and the cached map
 * alone (D-044, D-071): a public map is anyone's; a private one is read by an
 * admin token, a token or key naming the map, or an active admin's personal
 * key. The map's layers are then checked one by one with canReadLayer, with
 * the map as `via`.
 */
export function canReadMap(caller: TileCaller, map: CachedMap): boolean {
  if (map.visibility === "public") return true;
  if (callerMapId(caller) === map.id) return true;
  if (caller.kind === "token") return caller.claims.admin && caller.claims.map === undefined;
  if (caller.kind === "key") return personalKeyReads(caller.key);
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
