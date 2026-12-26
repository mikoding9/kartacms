/**
 * The tile path with sharing (D-071, D-072): ?map=, API keys and map tokens
 * on /ogc and /pub, over one cached snapshot and the real token service.
 */
import type { StyleSpecification } from "@maplibre/maplibre-gl-style-spec";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { CachedApiKey, CachedLayer, CachedMap } from "../catalog/cache.js";
import { generateKey } from "../keys/key.js";
import { noBundledGlyphs, snapshotOf } from "../testing/catalog.js";
import { liveTileService } from "../tiles/cached.js";
import { createTileTokenService } from "../tiles/token.js";
import { ogcRoutes } from "./ogc.js";
import { pubRoutes } from "./pub.js";

const OGC = "http://maps.example/ogc";
const PUB = "http://maps.example/pub";

const layer = (n: number, slug: string, visibility: "public" | "private"): CachedLayer =>
  ({
    id: `00000000-0000-4000-8000-00000000000${n}`,
    slug,
    kind: "vector",
    title: slug,
    description: null,
    attribution: null,
    visibility,
    listed: true,
    geometryType: "Point",
    attributes: [],
    geometryColumn: "geom",
    fields: [],
    popupTitle: null,
    minZoom: 0,
    maxZoom: 14,
    extent: [10, 50, 11, 51],
  }) as unknown as CachedLayer;

const PARKS = layer(1, "parks", "public");
const SECRET = layer(2, "secret", "private");
const HIDDEN = layer(3, "hidden", "private");
const LONE = layer(4, "lone", "private");

const mapOf = (
  id: string,
  slug: string,
  visibility: "public" | "private",
  layers: CachedLayer[],
): CachedMap => ({
  id,
  slug,
  title: slug,
  description: `About ${slug}`,
  basemapId: null,
  noBasemap: true,
  visibility,
  view: null,
  ownerId: null,
  openedLayerIds: new Set(visibility === "public" ? layers.map((l) => l.id) : []),
  teams: new Map(),
  layers: layers.map((l) => ({ layerId: l.id, styleId: null, visible: true, opacity: 1 })),
});

/** Public, with a private layer. */
const OPEN = mapOf("map-open", "open", "public", [PARKS, SECRET]);
/** Public, opening one private layer and not the other (D-170). */
const PARTLY: CachedMap = {
  ...mapOf("map-partly", "partly", "public", [PARKS, SECRET, HIDDEN]),
  openedLayerIds: new Set([SECRET.id]),
};
/** Public, by someone who signed up by themselves (D-208). */
const VISITORS: CachedMap = {
  ...mapOf("map-visitors", "visitors", "public", [PARKS]),
  personal: true,
};
/** Private, shared by key. */
const CITY = mapOf("map-city", "city", "private", [SECRET, PARKS]);
/** Private, with another private layer. */
const OTHER = mapOf("map-other", "other", "private", [HIDDEN]);

const cityKey = generateKey();
const adminKey = generateKey();
const disabledKey = generateKey();
const editorKey = generateKey();
const expiredKey = generateKey();
const unknownKey = generateKey();
const cached = (over: Partial<CachedApiKey>): CachedApiKey => ({
  id: "k",
  kind: "personal",
  mapId: null,
  userId: "u1",
  userRole: "admin",
  userTeamIds: [],
  userIsAdmin: true,
  userActive: true,
  expiresAt: null,
  revokedAt: null,
  ...over,
});

const layers = [PARKS, SECRET, HIDDEN, LONE];
const maps = [OPEN, PARTLY, VISITORS, CITY, OTHER];
const snapshot = snapshotOf({
  layersById: new Map(layers.map((l) => [l.id, l])),
  layersBySlug: new Map(layers.map((l) => [l.slug, l])),
  mapsById: new Map(maps.map((m) => [m.id, m])),
  mapsBySlug: new Map(maps.map((m) => [m.slug, m])),
  apiKeysByHash: new Map([
    [cityKey.hash, cached({ id: "k-city", kind: "map", mapId: CITY.id })],
    [adminKey.hash, cached({ id: "k-admin" })],
    [disabledKey.hash, cached({ id: "k-off", userActive: false })],
    [editorKey.hash, cached({ id: "k-ed", userIsAdmin: false })],
    [expiredKey.hash, cached({ id: "k-old", expiresAt: new Date(Date.now() - 1000) })],
  ]),
});

const tokens = createTileTokenService({
  secret: "t".repeat(40),
  ttlSeconds: 300,
  apiKeys: async (hash) => snapshot.apiKeysByHash.get(hash),
});

const TILE = new Uint8Array([1, 2, 3]);
const app = new Hono();
app.route(
  "/ogc",
  ogcRoutes({
    catalog: {
      layerBySlug: async (s) => snapshot.layersBySlug.get(s),
      current: async () => snapshot,
    },
    tiles: liveTileService({ render: async () => TILE }),
    tokens,
    baseUrl: OGC,
    pubBaseUrl: PUB,
    bundledFonts: [],
  }),
);
app.route(
  "/pub",
  pubRoutes({
    catalog: { listening: true, current: async () => snapshot },
    tokens,
    basemapStyles: { get: async () => undefined },
    ogcBaseUrl: OGC,
    pubBaseUrl: PUB,
    glyphs: noBundledGlyphs,
    personalMapNote: "Made by a visitor.",
    storage: { get: async () => null, presignGet: async () => "" },
  }),
);

const get = (path: string, headers: Record<string, string> = {}) => app.request(path, { headers });
const tile = (slug: string, query = "") =>
  `/ogc/collections/${slug}/tiles/WebMercatorQuad/3/2/4${query}`;
const bearer = (value: string) => ({ Authorization: `Bearer ${value}` });
const mapToken = async (mapId: string) =>
  (await tokens.issue({ sub: "key:k", teams: [], admin: false, map: mapId })).token;

describe("?map= on the tile path (D-071)", () => {
  it("reads a private layer anonymously through a public map, and only with ?map=", async () => {
    const through = await get(tile("secret", "?map=open"));
    expect(through.status).toBe(200);
    expect(through.headers.get("cache-control")).toBe("public, no-cache");
    expect(through.headers.get("vary")).toBe("Accept-Encoding");
    expect((await get(tile("secret"))).status).toBe(404);
    // A layer the public map does not hold stays private.
    expect((await get(tile("hidden", "?map=open"))).status).toBe(404);
    expect((await get(tile("lone", "?map=open"))).status).toBe(404);
  });

  it("treats an unknown map as if absent", async () => {
    expect((await get(tile("secret", "?map=nope"))).status).toBe(404);
    expect((await get(tile("parks", "?map=nope"))).status).toBe(200);
    expect((await get(tile("parks", "?map="))).status).toBe(200);
  });

  it("does not open a private map's layers to anonymous callers", async () => {
    expect((await get(tile("secret", "?map=city"))).status).toBe(404);
  });

  it("applies to the collection, its tilesets and the layer style", async () => {
    for (const path of [
      "/ogc/collections/secret",
      "/ogc/collections/secret/tiles",
      "/ogc/collections/secret/tiles/WebMercatorQuad",
      "/pub/layers/secret/style.json",
    ]) {
      expect((await get(path)).status, path).toBe(404);
      const res = await get(`${path}?map=open`);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("cache-control"), path).toBe("public, no-cache");
    }
  });

  it("is not applied to the collections list", async () => {
    const res = await get("/ogc/collections?map=open");
    const { collections } = (await res.json()) as { collections: { id: string }[] };
    expect(collections.map((c) => c.id)).toEqual(["parks"]);
  });

  it("carries the map into the TileJSON and layer-style tile URLs", async () => {
    const tj = (await (
      await get("/ogc/collections/secret/tiles/WebMercatorQuad?f=tilejson&map=open")
    ).json()) as { tiles: string[] };
    expect(tj.tiles).toEqual([
      `${OGC}/collections/secret/tiles/WebMercatorQuad/{z}/{y}/{x}?map=open`,
    ]);
    const style = (await (
      await get("/pub/layers/secret/style.json?map=open&basemap=none")
    ).json()) as StyleSpecification;
    expect(style.sources["karta:secret"]).toMatchObject({
      tiles: [`${OGC}/collections/secret/tiles/WebMercatorQuad/{z}/{y}/{x}?map=open`],
    });
  });

  it("keeps tiles read through a map token private", async () => {
    const res = await get(tile("secret", "?map=city"), bearer(await mapToken(CITY.id)));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-cache");
    expect(res.headers.get("vary")).toBe("Authorization, Accept-Encoding");
  });

  it("never lets a map token read another map's private layer", async () => {
    const t = await mapToken(CITY.id);
    expect((await get(tile("hidden", "?map=other"), bearer(t))).status).toBe(404);
    expect((await get(tile("hidden", "?map=city"), bearer(t))).status).toBe(404);
    expect((await get(tile("hidden"), bearer(t))).status).toBe(404);
  });
});

describe("?map= of a map that the caller cannot read (D-223)", () => {
  const same = async (path: string, headers: Record<string, string> = {}) => {
    const [named, unknown] = await Promise.all(
      ["city", "no-such-map"].map(async (map) => {
        const res = await get(`${path}?map=${map}`, headers);
        return {
          status: res.status,
          headers: Object.fromEntries(res.headers),
          body: await res.text(),
        };
      }),
    );
    expect(named, path).toEqual(unknown);
  };

  it("answers as for a map that does not exist, on every route that takes it", async () => {
    for (const path of [
      tile("parks"),
      "/ogc/collections/parks",
      "/ogc/collections/parks/tiles",
      "/ogc/collections/parks/tiles/WebMercatorQuad",
      "/ogc/collections/parks/styles",
      "/pub/layers/parks/style.json",
      "/pub/layers/parks/tilejson.json",
      "/pub/layers/parks/tiles/0/0/0",
      "/pub/layers/parks/build.pmtiles",
    ]) {
      await same(path);
      await same(path, bearer(editorKey.key));
    }
  });
});

describe("API keys on the tile path (D-072)", () => {
  it("lets a map key read its map's layers directly, by header or ?api_key=", async () => {
    expect((await get(tile("secret"), bearer(cityKey.key))).status).toBe(200);
    expect((await get(tile("secret", `?api_key=${cityKey.key}`))).status).toBe(200);
    expect((await get("/ogc/collections/secret", bearer(cityKey.key))).status).toBe(200);
    expect((await get(tile("hidden"), bearer(cityKey.key))).status).toBe(404);
    expect((await get(tile("lone"), bearer(cityKey.key))).status).toBe(404);
    const res = await get(tile("secret"), bearer(cityKey.key));
    expect(res.headers.get("cache-control")).toBe("private, no-cache");
  });

  it("lists a map key's map layers in /ogc/collections", async () => {
    const res = await get("/ogc/collections", bearer(cityKey.key));
    const { collections } = (await res.json()) as { collections: { id: string }[] };
    expect(collections.map((c) => c.id)).toEqual(["parks", "secret"]);
    const anon = (await (await get("/ogc/collections")).json()) as { collections: unknown[] };
    expect(anon.collections).toHaveLength(1);
  });

  it("lets an active admin's personal key read everything, and no one else's", async () => {
    expect((await get(tile("lone"), bearer(adminKey.key))).status).toBe(200);
    expect((await get(tile("lone"), bearer(disabledKey.key))).status).toBe(404);
    expect((await get(tile("lone"), bearer(editorKey.key))).status).toBe(404);
    expect((await get(tile("parks"), bearer(disabledKey.key))).status).toBe(200);
  });

  it("refuses malformed, unknown and expired keys with 401 invalid_api_key", async () => {
    for (const value of ["karta_short", unknownKey.key, expiredKey.key]) {
      for (const path of [
        tile("parks"),
        "/pub/layers/parks/style.json",
        "/pub/maps/open/style.json",
      ]) {
        const res = await get(path, bearer(value));
        expect(res.status, path).toBe(401);
        expect(res.headers.get("www-authenticate"), path).toMatch(/^Bearer error="invalid_token"/);
        const body = (await res.json()) as { error: string };
        expect(body.error, path).toBe("invalid_api_key");
        expect(JSON.stringify(body)).not.toContain(value);
      }
      expect((await get(tile("parks", `?api_key=${value}`))).status).toBe(401);
    }
  });
});

describe("/pub/maps/:slug/style.json with sharing", () => {
  const styleOf = async (path: string, headers: Record<string, string> = {}) => {
    const res = await get(path, headers);
    return { res, style: res.ok ? ((await res.json()) as StyleSpecification) : undefined };
  };

  it("serves a public map to anyone, with every layer and map= in its tile URLs", async () => {
    const { res, style } = await styleOf("/pub/maps/open/style.json");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, no-cache");
    expect(res.headers.get("vary")).toBeNull();
    expect(style?.sources["karta:secret"]).toMatchObject({
      tiles: [`${OGC}/collections/secret/tiles/WebMercatorQuad/{z}/{y}/{x}?map=open`],
    });
    expect(style?.metadata).toMatchObject({
      "karta:map": OPEN.id,
      "karta:mapSlug": "open",
      "karta:description": "About open",
      "karta:visibility": "public",
    });
    // The style's tile URLs then work anonymously.
    expect((await get(tile("secret", "?map=open"))).status).toBe(200);
  });

  it("says the operator's note on the maps of people with a team of their own (D-208)", async () => {
    const visitors = await styleOf("/pub/maps/visitors/style.json");
    expect(visitors.style?.metadata).toMatchObject({ "karta:note": "Made by a visitor." });
    const open = await styleOf("/pub/maps/open/style.json");
    expect(open.style?.metadata).not.toHaveProperty("karta:note");
  });

  it("leaves out a layer the public map doesn't open, and varies by who asks (D-170)", async () => {
    const anyone = await styleOf("/pub/maps/partly/style.json");
    expect(Object.keys(anyone.style?.sources ?? {})).toEqual(["karta:parks", "karta:secret"]);
    expect(anyone.res.headers.get("cache-control")).toBe("private, no-cache");
    expect(anyone.res.headers.get("vary")).toBe("Authorization");
    const admin = await styleOf("/pub/maps/partly/style.json", bearer(adminKey.key));
    expect(Object.keys(admin.style?.sources ?? {})).toContain("karta:hidden");
    expect((await get(tile("secret", "?map=partly"))).status).toBe(200);
    expect((await get(tile("hidden", "?map=partly"))).status).toBe(404);
    expect((await get("/pub/layers/hidden/style.json?map=partly")).status).toBe(404);
    const own = await get(tile("hidden", "?map=partly"), bearer(adminKey.key));
    expect(own.headers.get("cache-control")).toBe("private, no-cache");
    expect(own.headers.get("vary")).toBe("Authorization, Accept-Encoding");
  });

  it("serves a private map to its map key and map token, privately", async () => {
    expect((await get("/pub/maps/city/style.json")).status).toBe(404);
    const viaKey = await styleOf("/pub/maps/city/style.json", bearer(cityKey.key));
    expect(viaKey.res.status).toBe(200);
    expect(viaKey.res.headers.get("cache-control")).toBe("private, no-cache");
    expect(viaKey.res.headers.get("vary")).toBe("Authorization");
    expect(Object.keys(viaKey.style?.sources ?? {})).toEqual(["karta:secret", "karta:parks"]);
    const viaToken = await styleOf("/pub/maps/city/style.json", bearer(await mapToken(CITY.id)));
    expect(viaToken.res.status).toBe(200);
    expect((await get("/pub/maps/other/style.json", bearer(cityKey.key))).status).toBe(404);
    expect((await get("/pub/maps/other/style.json", bearer(await mapToken(CITY.id)))).status).toBe(
      404,
    );
  });

  it("echoes a query key next to map= in the tile URLs, never a header key", async () => {
    const { style } = await styleOf(`/pub/maps/city/style.json?api_key=${cityKey.key}`);
    expect(style?.sources["karta:secret"]).toMatchObject({
      tiles: [
        `${OGC}/collections/secret/tiles/WebMercatorQuad/{z}/{y}/{x}?map=city&api_key=${cityKey.key}`,
      ],
    });
    const viaHeader = await styleOf("/pub/maps/city/style.json", bearer(cityKey.key));
    expect(JSON.stringify(viaHeader.style)).not.toContain(cityKey.key);
  });

  it("serves a private map to an active admin's personal key only", async () => {
    expect((await get("/pub/maps/city/style.json", bearer(adminKey.key))).status).toBe(200);
    expect((await get("/pub/maps/city/style.json", bearer(disabledKey.key))).status).toBe(404);
    expect((await get("/pub/maps/city/style.json", bearer(editorKey.key))).status).toBe(404);
  });
});
