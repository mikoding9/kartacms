import type { RowRule } from "@karta/job-types/row-rule";
import { describe, expect, it } from "vitest";
import type { CachedApiKey, CachedLayer, CachedMap, CachedPermission } from "../catalog/cache.js";
import {
  type AccessCatalog,
  canReadLayer,
  canReadMap,
  isPublicRead,
  layerAccess,
  mapFromQuery,
  tileCacheControl,
} from "./access.js";
import type { TileCaller, TileTokenClaims } from "./types.js";

const layer = (id: string, visibility: "public" | "private") =>
  ({ id, slug: `layer-${id}`, visibility }) as Partial<CachedLayer> as CachedLayer;

const PUBLIC = layer("aaaaaaaa-0000-4000-8000-000000000001", "public");
const PRIVATE = layer("aaaaaaaa-0000-4000-8000-000000000002", "private");
/** A private layer in no map. */
const LONE = layer("aaaaaaaa-0000-4000-8000-000000000004", "private");
/** A private layer only in the other map. */
const ELSEWHERE = layer("aaaaaaaa-0000-4000-8000-000000000005", "private");
const OTHER = "aaaaaaaa-0000-4000-8000-000000000003";

const mapOf = (id: string, visibility: "public" | "private", layers: CachedLayer[]): CachedMap => ({
  id,
  slug: `slug-${id}`,
  title: id,
  description: null,
  basemapId: null,
  noBasemap: false,
  visibility,
  view: null,
  ownerId: null,
  layers: layers.map((l) => ({ layerId: l.id, styleId: null, visible: true, opacity: 1 })),
});

const CITY = mapOf("map-city", "private", [PUBLIC, PRIVATE]);
const OPEN = mapOf("map-open", "public", [PRIVATE]);
const OTHER_MAP = mapOf("map-other", "private", [ELSEWHERE]);
const MAPS = new Map([CITY, OPEN, OTHER_MAP].map((m) => [m.id, m]));
const CAT: AccessCatalog = { mapsById: MAPS, permissionsByRole: new Map() };
const NO_MAPS: AccessCatalog = { mapsById: new Map(), permissionsByRole: new Map() };
const read = (who: TileCaller, l: CachedLayer, via?: CachedMap, cat: AccessCatalog = CAT) =>
  canReadLayer(who, l, via, cat);

const anonymous: TileCaller = { kind: "anonymous" };
const token = (claims: Partial<TileTokenClaims>): TileCaller => ({
  kind: "token",
  claims: { sub: "u", role: "r", admin: false, ...claims },
  expiresAt: new Date(Date.now() + 60_000),
});
const key = (over: Partial<CachedApiKey>): TileCaller => ({
  kind: "key",
  key: {
    id: "k1",
    kind: "personal",
    mapId: null,
    userId: "u1",
    userRoleId: "role-admin",
    userIsAdmin: true,
    userActive: true,
    expiresAt: null,
    revokedAt: null,
    ...over,
  },
});
const mapToken = (map: string, layers?: string[]) =>
  token({ sub: "key:k1", role: "", map, ...(layers ? { layers } : {}) });
const mapKey = (mapId: string) => key({ kind: "map", mapId });

describe("canReadLayer", () => {
  it("lets anyone read a public layer, through any map or none", () => {
    for (const who of [anonymous, token({}), mapToken(OTHER_MAP.id), mapKey(OTHER_MAP.id)]) {
      expect(read(who, PUBLIC)).toBe(true);
      expect(read(who, PUBLIC, OTHER_MAP)).toBe(true);
    }
  });

  it("does not let a token's layer limit hide a public layer", () => {
    expect(read(token({ layers: [OTHER] }), PUBLIC)).toBe(true);
    expect(read(token({ admin: true, layers: [] }), PUBLIC)).toBe(true);
  });

  it("refuses a private layer to anonymous callers without a public map", () => {
    expect(read(anonymous, PRIVATE)).toBe(false);
    expect(read(anonymous, PRIVATE, undefined)).toBe(false);
    expect(read(anonymous, PRIVATE, CITY)).toBe(false);
  });

  it("lets anyone read a private layer through a public map that holds it (D-071)", () => {
    expect(read(anonymous, PRIVATE, OPEN)).toBe(true);
    expect(read(token({}), PRIVATE, OPEN)).toBe(true);
    expect(read(mapKey(OTHER_MAP.id), PRIVATE, OPEN)).toBe(true);
    // A public map does not open layers it does not hold.
    expect(read(anonymous, LONE, OPEN)).toBe(false);
  });

  it("lets an admin token read a private layer within its limit", () => {
    expect(read(token({ admin: true }), PRIVATE)).toBe(true);
    expect(read(token({ admin: true }), LONE, CITY)).toBe(true);
    expect(read(token({ admin: true, layers: [PRIVATE.id] }), PRIVATE)).toBe(true);
    expect(read(token({ admin: true, layers: [OTHER] }), PRIVATE)).toBe(false);
    expect(read(token({ admin: true, layers: [] }), PRIVATE)).toBe(false);
  });

  it("refuses a private layer to a non-admin token whose role has no permission", () => {
    expect(read(token({}), PRIVATE)).toBe(false);
    expect(read(token({ layers: [PRIVATE.id] }), PRIVATE)).toBe(false);
    expect(read(token({}), PRIVATE, CITY)).toBe(false);
  });

  it("lets a map token read its map's layers, through the map or directly (D-072)", () => {
    const t = mapToken(CITY.id);
    expect(read(t, PRIVATE, CITY)).toBe(true);
    expect(read(t, PRIVATE, undefined)).toBe(true);
    // Through another map, its own map still decides.
    expect(read(t, PRIVATE, OTHER_MAP)).toBe(true);
    // Within its layer limit.
    expect(read(mapToken(CITY.id, [OTHER]), PRIVATE, CITY)).toBe(false);
    expect(read(mapToken(CITY.id, [PRIVATE.id]), PRIVATE, CITY)).toBe(true);
  });

  it("never lets a map token read another map's private layer, nor a lone one", () => {
    const t = mapToken(CITY.id);
    expect(read(t, ELSEWHERE, undefined)).toBe(false);
    expect(read(t, ELSEWHERE, OTHER_MAP)).toBe(false);
    expect(read(t, ELSEWHERE, CITY)).toBe(false);
    expect(read(t, LONE, CITY)).toBe(false);
    // A map that is gone from the cache grants nothing.
    expect(read(mapToken("map-gone"), PRIVATE, undefined)).toBe(false);
    expect(read(t, PRIVATE, undefined, NO_MAPS)).toBe(false); // no maps given
  });

  it("treats a map key like a map token", () => {
    const k = mapKey(CITY.id);
    expect(read(k, PRIVATE, CITY)).toBe(true);
    expect(read(k, PRIVATE, undefined)).toBe(true);
    expect(read(k, ELSEWHERE, OTHER_MAP)).toBe(false);
    expect(read(k, ELSEWHERE, undefined)).toBe(false);
    expect(read(k, LONE, undefined)).toBe(false);
  });

  it("lets a personal key read everything while its user is an active admin", () => {
    expect(read(key({}), PRIVATE)).toBe(true);
    expect(read(key({}), LONE, CITY)).toBe(true);
    expect(read(key({ userActive: false }), PRIVATE)).toBe(false);
    expect(read(key({ userIsAdmin: false }), PRIVATE)).toBe(false);
    expect(read(key({ userId: null }), PRIVATE)).toBe(false);
    expect(read(key({ userActive: false }), PUBLIC)).toBe(true);
    // A disabled user's personal key still reads through a public map, as anyone can.
    expect(read(key({ userActive: false }), PRIVATE, OPEN)).toBe(true);
  });
});

describe("layerAccess (D-083 to D-086)", () => {
  const RULE: RowRule = { attr: "region", op: "eq", value: "West" };
  const withMode = (id: string, mode: CachedLayer["mode"], visibility: "public" | "private") =>
    ({ id, slug: `layer-${id}`, visibility, mode }) as Partial<CachedLayer> as CachedLayer;
  const LIVE = withMode("bbbbbbbb-0000-4000-8000-000000000001", "live", "private");
  const CACHED = withMode("bbbbbbbb-0000-4000-8000-000000000002", "cached", "private");
  const PUBLISHED = withMode("bbbbbbbb-0000-4000-8000-000000000003", "published", "private");
  const WHOLE_LAYER = withMode("bbbbbbbb-0000-4000-8000-000000000004", "cached", "private");
  const BROKEN = withMode("bbbbbbbb-0000-4000-8000-000000000005", "live", "private");
  const OPEN_LIVE = withMode("bbbbbbbb-0000-4000-8000-000000000006", "live", "public");
  const UNGRANTED = withMode("bbbbbbbb-0000-4000-8000-000000000007", "live", "private");
  const VIEWER = "role-viewer";
  const perms = new Map<string, CachedPermission>([
    [LIVE.id, { id: "p1", rowFilter: RULE, export: false, write: false }],
    // Rules left on layers that are not live (they cannot be, but if they were).
    [CACHED.id, { id: "p2", rowFilter: RULE, export: false, write: false }],
    [PUBLISHED.id, { id: "p3", rowFilter: RULE, export: false, write: false }],
    [WHOLE_LAYER.id, { id: "p4", rowFilter: null, export: false, write: false }],
    [BROKEN.id, { id: "p5", rowFilter: "invalid", export: false, write: false }],
    [OPEN_LIVE.id, { id: "p6", rowFilter: RULE, export: false, write: false }],
  ]);
  const owned = { ...mapOf("map-own", "private", [LIVE, UNGRANTED]), ownerId: "u1" };
  const shared = mapOf("map-shared", "public", [LIVE]);
  const ROLES: AccessCatalog = {
    mapsById: new Map([owned, shared].map((m) => [m.id, m])),
    permissionsByRole: new Map([[VIEWER, perms]]),
  };
  const viewerToken = (over: Partial<TileTokenClaims> = {}) =>
    token({ sub: "u1", role: VIEWER, ...over });
  const viewerKey = (over: Partial<CachedApiKey> = {}) =>
    key({ userIsAdmin: false, userRoleId: VIEWER, ...over });
  const access = (who: TileCaller, l: CachedLayer, via?: CachedMap) =>
    layerAccess(who, l, via, ROLES);

  it("reads a public layer whole, whatever the caller's rule", () => {
    expect(access(viewerToken(), OPEN_LIVE)).toEqual({ read: true, rowFilter: null });
    expect(access(anonymous, OPEN_LIVE)).toEqual({ read: true, rowFilter: null });
  });

  it("reads through a public map whole, bypassing the rule (D-085)", () => {
    expect(access(viewerToken(), LIVE, shared)).toEqual({ read: true, rowFilter: null });
    expect(access(anonymous, LIVE, shared)).toEqual({ read: true, rowFilter: null });
  });

  it("gives a role token its rule on a live layer", () => {
    expect(access(viewerToken(), LIVE)).toEqual({ read: true, rowFilter: RULE });
  });

  it("gives a role token the whole layer for a permission without a rule", () => {
    expect(access(viewerToken(), WHOLE_LAYER)).toEqual({ read: true, rowFilter: null });
  });

  it("denies without a permission, outside the token's limit, or for another role", () => {
    expect(access(viewerToken(), UNGRANTED)).toEqual({ read: false });
    expect(access(viewerToken({ layers: [OTHER] }), LIVE)).toEqual({ read: false });
    expect(access(viewerToken({ layers: [LIVE.id] }), LIVE)).toEqual({
      read: true,
      rowFilter: RULE,
    });
    expect(access(token({ role: "role-other" }), LIVE)).toEqual({ read: false });
  });

  it("fails closed for a rule on a layer that is not live (D-043)", () => {
    expect(access(viewerToken(), CACHED)).toEqual({ read: false });
    expect(access(viewerToken(), PUBLISHED)).toEqual({ read: false });
    expect(access(viewerKey(), PUBLISHED)).toEqual({ read: false });
  });

  it("fails closed for a rule that no longer fits the layer (D-086)", () => {
    expect(access(viewerToken(), BROKEN)).toEqual({ read: false });
    expect(access(viewerKey(), BROKEN)).toEqual({ read: false });
  });

  it("reads an owner's private map through the role, not whole", () => {
    expect(canReadMap(viewerToken(), owned)).toBe(true);
    expect(access(viewerToken(), LIVE, owned)).toEqual({ read: true, rowFilter: RULE });
    expect(access(viewerToken(), UNGRANTED, owned)).toEqual({ read: false });
  });

  it("lets an admin token read whole, within its limit", () => {
    expect(access(token({ admin: true }), LIVE)).toEqual({ read: true, rowFilter: null });
    expect(access(token({ admin: true, layers: [OTHER] }), LIVE)).toEqual({ read: false });
  });

  it("gives a map token or map key its own map whole, not the role's rule", () => {
    const own = { ...mapOf("map-key", "private", [LIVE]), ownerId: null };
    const cat: AccessCatalog = { ...ROLES, mapsById: new Map([[own.id, own]]) };
    const t = token({ sub: "key:k1", role: VIEWER, map: own.id });
    expect(layerAccess(t, LIVE, undefined, cat)).toEqual({ read: true, rowFilter: null });
    expect(layerAccess(t, LIVE, own, cat)).toEqual({ read: true, rowFilter: null });
    expect(layerAccess(mapKey(own.id), LIVE, undefined, cat)).toEqual({
      read: true,
      rowFilter: null,
    });
    // A map token never falls back to the role.
    expect(layerAccess(t, WHOLE_LAYER, undefined, cat)).toEqual({ read: false });
  });

  it("reads a personal key as its user's role while the user is active", () => {
    expect(access(viewerKey(), LIVE)).toEqual({ read: true, rowFilter: RULE });
    expect(access(viewerKey(), WHOLE_LAYER)).toEqual({ read: true, rowFilter: null });
    expect(access(viewerKey(), UNGRANTED)).toEqual({ read: false });
    expect(access(viewerKey({ userActive: false }), LIVE)).toEqual({ read: false });
    expect(access(viewerKey({ userId: null, userRoleId: null }), LIVE)).toEqual({ read: false });
    expect(access(viewerKey({ userRoleId: null }), LIVE)).toEqual({ read: false });
    // An admin's key reads whole.
    expect(access(key({}), LIVE)).toEqual({ read: true, rowFilter: null });
  });
});

describe("canReadMap", () => {
  it("lets anyone read a public map", () => {
    for (const who of [anonymous, token({}), mapKey(CITY.id), key({ userActive: false })]) {
      expect(canReadMap(who, OPEN)).toBe(true);
    }
  });

  it("lets an admin token without a map read a private map", () => {
    expect(canReadMap(token({ admin: true }), CITY)).toBe(true);
    expect(canReadMap(token({}), CITY)).toBe(false);
    expect(canReadMap(anonymous, CITY)).toBe(false);
  });

  it("lets a token or key naming the map read it, and no other", () => {
    expect(canReadMap(mapToken(CITY.id), CITY)).toBe(true);
    expect(canReadMap(mapKey(CITY.id), CITY)).toBe(true);
    expect(canReadMap(mapToken(OTHER_MAP.id), CITY)).toBe(false);
    expect(canReadMap(mapKey(OTHER_MAP.id), CITY)).toBe(false);
  });

  it("lets the owner read their private map, by token or personal key (D-085)", () => {
    const mine = { ...CITY, ownerId: "u1" };
    expect(canReadMap(token({ sub: "u1" }), mine)).toBe(true);
    expect(canReadMap(token({ sub: "u2" }), mine)).toBe(false);
    // A map token for another map does not become the owner's.
    expect(canReadMap(token({ sub: "u1", map: OTHER_MAP.id }), mine)).toBe(false);
    expect(canReadMap(key({ userIsAdmin: false }), mine)).toBe(true);
    expect(canReadMap(key({ userIsAdmin: false, userId: "u2" }), mine)).toBe(false);
    expect(canReadMap(key({ userIsAdmin: false, userActive: false }), mine)).toBe(false);
    // An owner deleted: nobody owns it.
    expect(canReadMap(token({ sub: "u1" }), { ...mine, ownerId: null })).toBe(false);
  });

  it("lets an active admin's personal key read it", () => {
    expect(canReadMap(key({}), CITY)).toBe(true);
    expect(canReadMap(key({ userActive: false }), CITY)).toBe(false);
    expect(canReadMap(key({ userIsAdmin: false }), CITY)).toBe(false);
    expect(canReadMap(key({ userId: null }), CITY)).toBe(false);
  });
});

describe("mapFromQuery", () => {
  const bySlug = new Map([CITY, OPEN].map((m) => [m.slug, m]));
  it("finds the map by slug; an unknown or empty one is as if absent", () => {
    expect(mapFromQuery(CITY.slug, bySlug)).toBe(CITY);
    expect(mapFromQuery("nope", bySlug)).toBeUndefined();
    expect(mapFromQuery("", bySlug)).toBeUndefined();
    expect(mapFromQuery(undefined, bySlug)).toBeUndefined();
  });
});

describe("tileCacheControl", () => {
  it("revalidates always, and keeps private tiles out of shared caches", () => {
    expect(tileCacheControl(PUBLIC)).toBe("public, no-cache");
    expect(tileCacheControl(PRIVATE)).toBe("private, no-cache");
  });

  it("is public for a private layer read through a public map that holds it", () => {
    expect(tileCacheControl(PRIVATE, OPEN)).toBe("public, no-cache");
    expect(isPublicRead(PRIVATE, OPEN)).toBe(true);
    expect(tileCacheControl(PRIVATE, CITY)).toBe("private, no-cache");
    expect(tileCacheControl(LONE, OPEN)).toBe("private, no-cache");
    expect(tileCacheControl(PUBLIC, CITY)).toBe("public, no-cache");
  });
});
