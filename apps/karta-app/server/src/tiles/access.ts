import type { RowRule } from "@karta/job-types/row-rule";
import type {
  CachedLayer,
  CachedMap,
  CachedPermission,
  CatalogSnapshot,
} from "../catalog/cache.js";
import { canonicalJson } from "../permissions/canonical.js";
import type { TileCaller } from "./types.js";

/** What the access check reads from the catalog cache. */
export type AccessCatalog = Pick<CatalogSnapshot, "mapsById" | "permissionsByTeam">;

/**
 * Whether a caller may read a layer, and how much of it: the whole layer, or
 * the rows a row rule allows (D-084). The rule is compiled into the tile SQL.
 * For a person in several teams it may be the teams' rules joined (D-166).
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

/** What a person may do with a layer through their teams (D-083, D-099, D-125, D-169). */
export type AccessAction = "read" | "export" | "write" | "manage";

/**
 * A team's permission as access. A row rule holds in live mode only (D-043):
 * on a cached or published layer it denies, as does a rule that no longer
 * fits the layer's attributes (D-086: fail closed).
 */
function permissionAccess(
  permission: CachedPermission | undefined,
  layer: Pick<CachedLayer, "mode">,
): LayerAccess {
  if (!permission) return NONE;
  const { rowFilter } = permission;
  if (rowFilter === null) return WHOLE;
  if (rowFilter === "invalid" || layer.mode !== "live") return NONE;
  return { read: true, rowFilter };
}

/** What one team may read of the layer (D-083), judged alone. */
export function teamAccess(
  teamId: string,
  layer: Pick<CachedLayer, "id" | "mode">,
  catalog: Pick<AccessCatalog, "permissionsByTeam">,
): LayerAccess {
  return permissionAccess(catalog.permissionsByTeam.get(teamId)?.get(layer.id), layer);
}

/**
 * Joins what each team allows (D-166): the whole layer wins over any rule, and
 * rules join with OR. They are de-duplicated and sorted by their canonical
 * JSON, so the order of teams never matters, and a team that adds nothing
 * leaves the union as it was. One rule stays bare. No access joins to none.
 */
export function unionAccess(accesses: readonly LayerAccess[]): LayerAccess {
  const rules = new Map<string, RowRule>();
  for (const access of accesses) {
    if (!access.read) continue;
    if (access.rowFilter === null) return WHOLE;
    rules.set(canonicalJson(access.rowFilter), access.rowFilter);
  }
  const [first, ...rest] = [...rules]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, rule]) => rule);
  if (first === undefined) return NONE;
  return { read: true, rowFilter: rest.length === 0 ? first : { any: [first, ...rest] } };
}

/**
 * What these teams together allow on the layer (D-166): for `export` and
 * `write`, only through the teams that grant them, each with its own rule, so
 * someone may read rows they cannot export or edit. `write` also needs the
 * ability `edit_features`, and `manage` the ability `manage_layers`, which the
 * caller of this checks (D-165). A team manages only what it reads whole
 * (D-169), so with a row rule its `manage` gives nothing. In the answer, `read` says whether the action is allowed, `rowFilter` on which rows.
 */
export function teamsAccess(
  teamIds: Iterable<string>,
  layer: Pick<CachedLayer, "id" | "mode">,
  catalog: Pick<AccessCatalog, "permissionsByTeam">,
  action: AccessAction,
): LayerAccess {
  const accesses: LayerAccess[] = [];
  for (const teamId of teamIds) {
    if (action !== "read") {
      const permission = catalog.permissionsByTeam.get(teamId)?.get(layer.id);
      if (permission?.[action] !== true) continue;
      if (action === "manage" && permission.rowFilter !== null) continue;
    }
    accesses.push(teamAccess(teamId, layer, catalog));
  }
  return unionAccess(accesses);
}

/**
 * What a team reads of a layer through a map shared with it (D-133): its own
 * permission when it has one, row rule included, so a misfit or a rule on a
 * layer that isn't live still denies; otherwise the whole layer when an admin's
 * share grants this layer, and nothing when it does not (D-168) or when the
 * map's owner made the share.
 */
function sharedAccess(
  teamId: string,
  granted: ReadonlySet<string>,
  layer: CachedLayer,
  catalog: Pick<AccessCatalog, "permissionsByTeam">,
): LayerAccess {
  const permission = catalog.permissionsByTeam.get(teamId)?.get(layer.id);
  if (permission) return permissionAccess(permission, layer);
  return granted.has(layer.id) ? WHOLE : NONE;
}

/** What a non-admin reads through their teams, `via` a map shared with some of them. */
function throughTeams(
  teamIds: readonly string[],
  layer: CachedLayer,
  via: CachedMap | undefined,
  catalog: Pick<AccessCatalog, "permissionsByTeam">,
): LayerAccess {
  const shares = via && mapHasLayer(via, layer.id) ? via.teams : undefined;
  if (!shares) return teamsAccess(teamIds, layer, catalog, "read");
  return unionAccess(
    teamIds.map((teamId) => {
      const granted = shares.get(teamId);
      return granted === undefined
        ? teamAccess(teamId, layer, catalog)
        : sharedAccess(teamId, granted, layer, catalog);
    }),
  );
}

/**
 * Whether the map reads the layer whole for everyone: it is public, holds the
 * layer, and was made public or saved by someone who may open it (D-170).
 */
function opensLayer(map: CachedMap | undefined, layerId: string): boolean {
  return (
    map?.visibility === "public" && map.openedLayerIds.has(layerId) && mapHasLayer(map, layerId)
  );
}

/**
 * Read check for the tile path, from the caller and cached catalog data
 * alone: no database round trip (D-044). `via` is the map named by `?map=`
 * (D-071).
 *
 * 1. A public layer: anyone, whole.
 * 2. Through `via`, when the layer is in it: whole if the map is public and
 *    opens the layer (D-170), or the token or map key names it (within a
 *    token's layer limit). A layer it doesn't open reads as if by no map.
 * 3. A token that names no map: an admin's reads every layer whole, within
 *    its limit; any other reads the union of what its teams allow (D-166),
 *    within its limit, each team through `via` when shared with it (D-133).
 * 4. A map token or map key, without `via` or through another map: the layers
 *    of its own map, whole (D-072: QGIS reads them directly).
 * 5. A personal key, while its user is active: an admin's reads every layer
 *    whole; any other reads as its user's teams (D-085, D-166), through `via`
 *    shared with them too (D-133).
 * 6. A row rule on a layer that is not live, or one that no longer fits the
 *    layer, gives nothing from its team (D-086, D-166).
 */
export function layerAccess(
  caller: TileCaller,
  layer: CachedLayer,
  via: CachedMap | undefined,
  snapshot: AccessCatalog,
): LayerAccess {
  if (layer.visibility === "public") return WHOLE;
  const ownMap = callerMapId(caller);
  if (opensLayer(via, layer.id)) return WHOLE;
  if (
    via &&
    mapHasLayer(via, layer.id) &&
    ownMap !== undefined &&
    ownMap === via.id &&
    withinLimit(caller, layer.id)
  ) {
    return WHOLE;
  }
  if (caller.kind === "token" && caller.claims.map === undefined) {
    if (!withinLimit(caller, layer.id)) return NONE;
    if (caller.claims.admin) return WHOLE;
    return throughTeams(caller.claims.teams, layer, via, snapshot);
  }
  if (ownMap !== undefined) {
    const own = snapshot.mapsById.get(ownMap);
    return own !== undefined && mapHasLayer(own, layer.id) && withinLimit(caller, layer.id)
      ? WHOLE
      : NONE;
  }
  if (caller.kind === "key" && caller.key.kind === "personal") {
    const { userId, userActive, userIsAdmin, userTeamIds } = caller.key;
    if (userId === null || !userActive) return NONE;
    if (userIsAdmin) return WHOLE;
    return throughTeams(userTeamIds, layer, via, snapshot);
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
 * owner's personal key while they are active, and a member of a team it is
 * shared with, by token or personal key (D-133). The map's layers are then
 * checked one by one with `layerAccess`, with the map as `via`: an owner's
 * private map is not sharing, so they read its layers as their teams.
 */
export function canReadMap(caller: TileCaller, map: CachedMap): boolean {
  if (map.visibility === "public") return true;
  if (callerMapId(caller) === map.id) return true;
  if (caller.kind === "token") {
    if (caller.claims.map !== undefined) return false;
    return (
      caller.claims.admin ||
      (map.ownerId !== null && caller.claims.sub === map.ownerId) ||
      caller.claims.teams.some((id) => map.teams.has(id))
    );
  }
  if (caller.kind === "key" && caller.key.kind === "personal") {
    const { userId, userActive, userIsAdmin, userTeamIds } = caller.key;
    if (userId === null || !userActive) return false;
    return userIsAdmin || userId === map.ownerId || userTeamIds.some((id) => map.teams.has(id));
  }
  return false;
}

/**
 * The map named by `?map=<slug>` (D-071), from the cache. An unknown slug is
 * as if absent, and so is a map that the caller cannot read (D-223): the answer
 * never tells the two apart. It never refuses the request on its own.
 */
export function mapFromQuery(
  slug: string | undefined,
  caller: TileCaller,
  mapsBySlug: ReadonlyMap<string, CachedMap>,
): CachedMap | undefined {
  const map = slug ? mapsBySlug.get(slug) : undefined;
  return map && canReadMap(caller, map) ? map : undefined;
}

/**
 * Whether a list of layers names this one to the caller (D-223). Public without
 * being listed means "anyone with the link" (D-208), so a list has it only for
 * someone who could read it if it were private.
 */
export function isListedFor(
  caller: TileCaller,
  layer: CachedLayer,
  listAll: boolean,
  snapshot: AccessCatalog,
): boolean {
  if (layer.visibility === "public" && (layer.listed || listAll)) return true;
  return layerAccess(caller, { ...layer, visibility: "private" }, undefined, snapshot).read;
}

/**
 * Whether a response about this layer is the same for everyone: the layer is
 * public, or it is read through a public map that opens it (D-071, D-170).
 */
export function isPublicRead(layer: CachedLayer, via?: CachedMap): boolean {
  return layer.visibility === "public" || opensLayer(via, layer.id);
}

/**
 * Whether the map's style is the same for everyone who may read it: a public
 * map, unless a layer on it reads by the caller's own rights (D-170).
 */
export function isPublicMapRead(
  map: CachedMap,
  layersById: ReadonlyMap<string, CachedLayer>,
): boolean {
  return (
    map.visibility === "public" &&
    map.layers.every(({ layerId }) => {
      const layer = layersById.get(layerId);
      return layer === undefined || isPublicRead(layer, map);
    })
  );
}

/**
 * Live tiles must revalidate so edits made outside kartaCMS reach clients
 * (D-042); the byte-hash ETag keeps revalidation cheap. Private tiles, and
 * those read through a key or token, must not sit in shared caches.
 */
export function tileCacheControl(layer: CachedLayer, via?: CachedMap): string {
  return isPublicRead(layer, via) ? "public, no-cache" : "private, no-cache";
}

/** The query parameter of a tile's address that names the build it is of (D-242). */
export const BUILD_PARAM = "build";

/**
 * How long a browser keeps a tile. One of a build never changes, so where the address names
 * the build that answered (assembled styles do, D-242) a visitor's browser keeps it for a
 * week without asking again; a new build has a new address. Only what everybody may read,
 * and only in the browser (`private`): a CDN must not go on giving out a layer that was
 * taken back. Any other tile is asked for again, as `tileCacheControl` says.
 */
export function builtTileCacheControl(
  layer: CachedLayer,
  via: CachedMap | undefined,
  served: string | undefined,
  asked: string | undefined,
): string {
  return served !== undefined && served === asked && isPublicRead(layer, via)
    ? "private, max-age=604800, immutable"
    : tileCacheControl(layer, via);
}
