import { describe, expect, it } from "vitest";
import type { CachedApiKey, CachedLayer, CachedMap } from "../catalog/cache.js";
import {
  canReadLayer,
  canReadMap,
  isPublicRead,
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
  layers: layers.map((l) => ({ layerId: l.id, styleId: null, visible: true, opacity: 1 })),
});

const CITY = mapOf("map-city", "private", [PUBLIC, PRIVATE]);
const OPEN = mapOf("map-open", "public", [PRIVATE]);
const OTHER_MAP = mapOf("map-other", "private", [ELSEWHERE]);
const MAPS = new Map([CITY, OPEN, OTHER_MAP].map((m) => [m.id, m]));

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
      expect(canReadLayer(who, PUBLIC)).toBe(true);
      expect(canReadLayer(who, PUBLIC, OTHER_MAP, MAPS)).toBe(true);
    }
  });

  it("does not let a token's layer limit hide a public layer", () => {
    expect(canReadLayer(token({ layers: [OTHER] }), PUBLIC)).toBe(true);
    expect(canReadLayer(token({ admin: true, layers: [] }), PUBLIC)).toBe(true);
  });

  it("refuses a private layer to anonymous callers without a public map", () => {
    expect(canReadLayer(anonymous, PRIVATE)).toBe(false);
    expect(canReadLayer(anonymous, PRIVATE, undefined, MAPS)).toBe(false);
    expect(canReadLayer(anonymous, PRIVATE, CITY, MAPS)).toBe(false);
  });

  it("lets anyone read a private layer through a public map that holds it (D-071)", () => {
    expect(canReadLayer(anonymous, PRIVATE, OPEN)).toBe(true);
    expect(canReadLayer(token({}), PRIVATE, OPEN)).toBe(true);
    expect(canReadLayer(mapKey(OTHER_MAP.id), PRIVATE, OPEN, MAPS)).toBe(true);
    // A public map does not open layers it does not hold.
    expect(canReadLayer(anonymous, LONE, OPEN, MAPS)).toBe(false);
  });

  it("lets an admin token read a private layer within its limit", () => {
    expect(canReadLayer(token({ admin: true }), PRIVATE)).toBe(true);
    expect(canReadLayer(token({ admin: true }), LONE, CITY, MAPS)).toBe(true);
    expect(canReadLayer(token({ admin: true, layers: [PRIVATE.id] }), PRIVATE)).toBe(true);
    expect(canReadLayer(token({ admin: true, layers: [OTHER] }), PRIVATE)).toBe(false);
    expect(canReadLayer(token({ admin: true, layers: [] }), PRIVATE)).toBe(false);
  });

  it("refuses a private layer to non-admin tokens for now", () => {
    expect(canReadLayer(token({}), PRIVATE)).toBe(false);
    expect(canReadLayer(token({ layers: [PRIVATE.id] }), PRIVATE)).toBe(false);
    expect(canReadLayer(token({}), PRIVATE, CITY, MAPS)).toBe(false);
  });

  it("lets a map token read its map's layers, through the map or directly (D-072)", () => {
    const t = mapToken(CITY.id);
    expect(canReadLayer(t, PRIVATE, CITY, MAPS)).toBe(true);
    expect(canReadLayer(t, PRIVATE, undefined, MAPS)).toBe(true);
    // Through another map, its own map still decides.
    expect(canReadLayer(t, PRIVATE, OTHER_MAP, MAPS)).toBe(true);
    // Within its layer limit.
    expect(canReadLayer(mapToken(CITY.id, [OTHER]), PRIVATE, CITY, MAPS)).toBe(false);
    expect(canReadLayer(mapToken(CITY.id, [PRIVATE.id]), PRIVATE, CITY, MAPS)).toBe(true);
  });

  it("never lets a map token read another map's private layer, nor a lone one", () => {
    const t = mapToken(CITY.id);
    expect(canReadLayer(t, ELSEWHERE, undefined, MAPS)).toBe(false);
    expect(canReadLayer(t, ELSEWHERE, OTHER_MAP, MAPS)).toBe(false);
    expect(canReadLayer(t, ELSEWHERE, CITY, MAPS)).toBe(false);
    expect(canReadLayer(t, LONE, CITY, MAPS)).toBe(false);
    // A map that is gone from the cache grants nothing.
    expect(canReadLayer(mapToken("map-gone"), PRIVATE, undefined, MAPS)).toBe(false);
    expect(canReadLayer(t, PRIVATE)).toBe(false); // no maps given
  });

  it("treats a map key like a map token", () => {
    const k = mapKey(CITY.id);
    expect(canReadLayer(k, PRIVATE, CITY, MAPS)).toBe(true);
    expect(canReadLayer(k, PRIVATE, undefined, MAPS)).toBe(true);
    expect(canReadLayer(k, ELSEWHERE, OTHER_MAP, MAPS)).toBe(false);
    expect(canReadLayer(k, ELSEWHERE, undefined, MAPS)).toBe(false);
    expect(canReadLayer(k, LONE, undefined, MAPS)).toBe(false);
  });

  it("lets a personal key read everything while its user is an active admin", () => {
    expect(canReadLayer(key({}), PRIVATE)).toBe(true);
    expect(canReadLayer(key({}), LONE, CITY, MAPS)).toBe(true);
    expect(canReadLayer(key({ userActive: false }), PRIVATE)).toBe(false);
    expect(canReadLayer(key({ userIsAdmin: false }), PRIVATE)).toBe(false);
    expect(canReadLayer(key({ userId: null }), PRIVATE)).toBe(false);
    expect(canReadLayer(key({ userActive: false }), PUBLIC)).toBe(true);
    // A disabled user's personal key still reads through a public map, as anyone can.
    expect(canReadLayer(key({ userActive: false }), PRIVATE, OPEN, MAPS)).toBe(true);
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
