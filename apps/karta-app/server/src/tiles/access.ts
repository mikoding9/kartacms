import type { CachedLayer, CachedMap } from "../catalog/cache.js";
import type { TileCaller } from "./types.js";

/**
 * Layer-level read check for the tile path, from the caller and the cached
 * layer alone: no database round trip (D-044).
 */
export function canReadLayer(caller: TileCaller, layer: CachedLayer): boolean {
  // Public is public: a token's layer limit narrows private access only (D-044 item 8).
  if (layer.visibility === "public") return true;
  if (caller.kind !== "token") return false;
  const { admin, layers } = caller.claims;
  // Non-admin roles get no private layers yet: role permissions arrive with
  // the permissions table in a later milestone.
  if (!admin) return false;
  return layers === undefined || layers.includes(layer.id);
}

/**
 * Map-level read check for /pub/maps, from the caller and the cached map
 * alone (D-044). In Milestone 4 every map is private and only an admin token
 * reads it (D-067); sharing extends this one function. The map's layers are
 * still checked one by one with canReadLayer.
 */
export function canReadMap(caller: TileCaller, _map: CachedMap): boolean {
  return caller.kind === "token" && caller.claims.admin;
}

/**
 * Live tiles must revalidate so edits made outside kartaCMS reach clients
 * (D-042); the byte-hash ETag keeps revalidation cheap. Private tiles must not
 * sit in shared caches.
 */
export function tileCacheControl(layer: CachedLayer): string {
  return layer.visibility === "public" ? "public, no-cache" : "private, no-cache";
}
