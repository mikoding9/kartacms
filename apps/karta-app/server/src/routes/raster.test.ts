/**
 * Uploaded raster layers on /ogc and /pub (D-102 to D-105): imagery as OGC
 * map tiles, data rasters on /pub, both read by range from a small PMTiles
 * raster archive; their TileJSON, collections and styles.
 */
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { CachedLayer, CachedMap } from "../catalog/cache.js";
import { mapTileset, rasterTileJson } from "../ogc/tileset.js";
import type { LayerStyleSpec } from "../registry/starting-styles.js";
import { noBundledGlyphs, snapshotOf, unusedService } from "../testing/catalog.js";
import { expectDocumented } from "../testing/openapi.js";
import { buildArchive, rangedStore } from "../testing/pmtiles.js";
import { liveTileService } from "../tiles/cached.js";
import {
  Compression,
  createPmtilesReader,
  publishedEtag,
  rasterTiles,
  zxyToTileId,
} from "../tiles/pmtiles.js";
import type { TileAuthResult, TileTokenService } from "../tiles/types.js";
import { ogcRoutes } from "./ogc.js";
import { pubRoutes } from "./pub.js";

const APP = "http://maps.example.test";
const OGC = `${APP}/ogc`;
const PUB = `${APP}/pub`;

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function layer(over: Partial<CachedLayer>): CachedLayer {
  return {
    id: uuid(1),
    slug: "roads",
    kind: "vector",
    sourceType: "postgis_table",
    sourceSchema: "public",
    sourceTable: "roads",
    geometryColumn: "geom",
    geometryType: "LineString",
    srid: 4326,
    primaryKey: "id",
    uploadId: null,
    attributes: [{ name: "id", type: "integer" }],
    mode: "live",
    cacheMaxAgeSeconds: null,
    visibility: "public",
    listed: true,
    title: "Roads",
    description: null,
    attribution: null,
    licence: null,
    extent: [100, -10, 110, 5],
    minZoom: 0,
    maxZoom: 14,
    currentBuildId: null,
    featureIdColumn: null,
    timeAttribute: null,
    searchAttributes: [],
    editing: null,
    attachmentsEnabled: false,
    attachmentsPrivate: false,
    fields: [],
    popupTitle: null,
    raster: null,
    defaultStyleId: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...over,
  };
}

/** A raster upload layer, published with a COG build (D-105). */
function raster(n: number, slug: string, dem: boolean, over: Partial<CachedLayer> = {}) {
  const buildId = uuid(100 + n);
  return layer({
    id: uuid(n),
    slug,
    kind: "raster",
    sourceType: "upload",
    sourceSchema: null,
    sourceTable: null,
    geometryColumn: null,
    geometryType: null,
    srid: null,
    primaryKey: null,
    attributes: [],
    uploadId: uuid(200 + n),
    mode: "published",
    title: slug,
    attribution: "© Survey",
    currentBuildId: buildId,
    build: {
      id: buildId,
      storageKey: `builds/${uuid(n)}/${buildId}.tif`,
      format: "cog",
      minZoom: 2,
      maxZoom: 3,
      bounds: [100, -10, 110, 5],
      tilesKey: `builds/${uuid(n)}/${buildId}.pmtiles`,
      tileEncoding: dem ? "dem" : "image",
      encoding: dem ? { scale: 0.01, offset: -100.01 } : null,
    },
    ...over,
  });
}

const ROADS = layer({});
const AERIAL = raster(2, "aerial", false);
const DEM = raster(3, "dem", true, { visibility: "private" });

/** A fake WebP tile: what is stored is what is served. */
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50]);
/** The one tile both archives hold: z2, x3, y1. */
const TILE_ID = zxyToTileId(2, 3, 1);

function archive(): Uint8Array {
  return buildArchive({
    tiles: new Map([[TILE_ID, WEBP]]),
    minZoom: 2,
    maxZoom: 3,
    tileType: 4,
    tileCompression: Compression.none,
  });
}

const DEM_STYLE: LayerStyleSpec = {
  layers: [
    {
      id: "relief",
      type: "color-relief",
      paint: {
        "color-relief-color": ["interpolate", ["linear"], ["elevation"], 0, "#000", 100, "#fff"],
        "color-relief-opacity": 0.8,
      },
    },
    { id: "hillshade", type: "hillshade" },
  ],
};

const MAP: CachedMap = {
  id: uuid(50),
  slug: "terrain",
  title: "Terrain",
  description: null,
  basemapId: null,
  noBasemap: true,
  visibility: "public",
  view: null,
  ownerId: null,
  openedLayerIds: new Set([AERIAL.id, DEM.id]),
  teams: new Map(),
  layers: [
    { layerId: AERIAL.id, styleId: null, visible: true, opacity: 0.5 },
    { layerId: DEM.id, styleId: null, visible: true, opacity: 0.5 },
  ],
};

/** "admin" reads everything; "bad" is refused; no token is anonymous. */
const tokens: TileTokenService = {
  issue: () => Promise.reject(new Error("not used")),
  verify: () => Promise.reject(new Error("not used")),
  async authenticate(request: Request): Promise<TileAuthResult> {
    const value =
      request.headers.get("authorization")?.replace(/^Bearer /, "") ??
      new URL(request.url).searchParams.get("token");
    if (!value) return { ok: true, caller: { kind: "anonymous" } };
    if (value === "bad") return { ok: false, error: "invalid_token" };
    return {
      ok: true,
      caller: {
        kind: "token",
        claims: { sub: "u1", teams: ["t1"], admin: value === "admin" },
        expiresAt: new Date(Date.now() + 60_000),
      },
    };
  },
};

function setup() {
  const layers = [ROADS, AERIAL, DEM];
  const snapshot = snapshotOf({
    layersBySlug: new Map(layers.map((l) => [l.slug, l])),
    layersById: new Map(layers.map((l) => [l.id, l])),
    defaultStyles: new Map([[DEM.id, DEM_STYLE]]),
    mapsById: new Map([[MAP.id, MAP]]),
    mapsBySlug: new Map([[MAP.slug, MAP]]),
  });
  const objects = new Map<string, Uint8Array>();
  for (const l of [AERIAL, DEM]) objects.set(l.build?.tilesKey ?? "", archive());
  const store = rangedStore(objects);
  const reader = createPmtilesReader(store, { cacheBytes: 1024 * 1024 });
  const tiles = rasterTiles(reader);
  const app = new Hono();
  app.route(
    "/ogc",
    ogcRoutes({
      catalog: {
        layerBySlug: async (slug) => snapshot.layersBySlug.get(slug),
        current: async () => snapshot,
      },
      tiles: liveTileService({ render: async () => new Uint8Array([1]) }),
      rasterTiles: tiles,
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
      basemapStyles: unusedService(),
      ogcBaseUrl: OGC,
      pubBaseUrl: PUB,
      glyphs: noBundledGlyphs,
      storage: { get: store.get, presignGet: async (key) => `https://storage.test/${key}` },
      rasterTiles: tiles,
    }),
  );
  const get = (path: string, headers: Record<string, string> = {}) =>
    app.request(path, { headers });
  return { get, store };
}

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
const json = async (res: Response): Promise<any> => res.json();
const admin = { Authorization: "Bearer admin" };
const MAP_TILE = "/ogc/collections/aerial/map/tiles/WebMercatorQuad";

describe("imagery as OGC map tiles (D-105)", () => {
  it("lists imagery as a map collection and data rasters not at all", async () => {
    const { get } = setup();
    const body = await json(await get("/ogc/collections", admin));
    const ids = body.collections.map((c: { id: string }) => c.id);
    expect(ids).toEqual(["aerial", "roads"]);
    const aerial = body.collections[0];
    expect(aerial.dataType).toBe("map");
    expect(aerial.links).toContainEqual(
      expect.objectContaining({
        rel: "http://www.opengis.net/def/rel/ogc/1.0/tilesets-map",
        href: `${OGC}/collections/aerial/map/tiles`,
      }),
    );
    expect(aerial.links.some((l: { rel: string }) => l.rel.endsWith("/tilesets-vector"))).toBe(
      false,
    );
    expect((await get("/ogc/collections/dem", admin)).status).toBe(404);
    expect((await json(await get("/ogc/collections/aerial"))).dataType).toBe("map");
  });

  it("describes the map tilesets and the tileset, with TileJSON beside it", async () => {
    const { get } = setup();
    const list = await json(await get("/ogc/collections/aerial/map/tiles"));
    expect(list.tilesets).toHaveLength(1);
    expect(list.tilesets[0]).toMatchObject({ dataType: "map", crs: expect.any(String) });
    const tileset = await json(await get(MAP_TILE));
    expect(tileset).toMatchObject({ dataType: "map", mediaTypes: ["image/webp"] });
    expect(tileset.tileMatrixSetLimits.map((l: { tileMatrix: string }) => l.tileMatrix)).toEqual([
      "2",
      "3",
    ]);
    expect(tileset.links).toContainEqual(
      expect.objectContaining({
        rel: "item",
        type: "image/webp",
        href: `${OGC}${MAP_TILE.slice(4)}/{tileMatrix}/{tileRow}/{tileCol}`,
      }),
    );
    const res = await get(`${MAP_TILE}?f=tilejson&map=terrain`);
    expect(res.headers.get("content-type")).toContain("application/vnd.mapbox.tile+json");
    const tj = await json(res);
    expect(tj).toMatchObject({
      tilejson: "3.0.0",
      scheme: "xyz",
      tiles: [`${OGC}${MAP_TILE.slice(4)}/{z}/{y}/{x}?map=terrain`],
      minzoom: 2,
      maxzoom: 3,
      bounds: [100, -10, 110, 5],
      format: "webp",
    });
    expect(tj).not.toHaveProperty("vector_layers");
    expect(tj).not.toHaveProperty("karta:encoding");
  });

  it("declares the tile format the worker recorded: PNG for palette imagery", () => {
    const landcover = raster(4, "landcover", false, { raster: { tileFormat: "png" } });
    const tileset = mapTileset(OGC, landcover);
    expect(tileset.mediaTypes).toEqual(["image/png"]);
    expect(tileset.links).toContainEqual(
      expect.objectContaining({ rel: "item", type: "image/png" }),
    );
    expect(rasterTileJson(landcover, "t").format).toBe("png");
    expect(
      rasterTileJson(raster(5, "x", true, { raster: { tileFormat: "nope" } }), "t").format,
    ).toBe("webp");
  });

  it("serves a map tile by range, with a weak ETag and no-cache", async () => {
    const { get } = setup();
    const res = await get(`${MAP_TILE}/2/1/3`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/webp");
    expect(res.headers.get("cache-control")).toBe("public, no-cache");
    const etag = publishedEtag(AERIAL.build?.id ?? "", TILE_ID);
    expect(res.headers.get("etag")).toBe(etag);
    expect(res.headers.get("x-karta-build")).toBe(AERIAL.build?.id);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(WEBP);
    const again = await get(`${MAP_TILE}/2/1/3`, { "If-None-Match": etag });
    expect(again.status).toBe(304);
  });

  it("answers 404 outside the build's zooms, for a missing tile, and at the vector address", async () => {
    const { get } = setup();
    expect((await get(`${MAP_TILE}/4/1/3`)).status).toBe(404);
    expect((await get(`${MAP_TILE}/1/0/0`)).status).toBe(404);
    expect((await get(`${MAP_TILE}/2/0/0`)).status).toBe(404);
    expect((await get(`${MAP_TILE}/2/1/3?f=mvt`)).status).toBe(400);
    expect((await get("/ogc/collections/aerial/tiles/WebMercatorQuad/2/1/3")).status).toBe(404);
    expect((await get("/ogc/collections/aerial/tiles")).status).toBe(404);
    // A vector layer has no map tiles, and a data raster none on /ogc.
    expect((await get("/ogc/collections/roads/map/tiles")).status).toBe(404);
    expect((await get("/ogc/collections/dem/map/tiles/WebMercatorQuad/2/1/3", admin)).status).toBe(
      404,
    );
    // Not on /pub either: imagery is served only under /ogc.
    expect((await get("/pub/layers/aerial/tiles/2/3/1")).status).toBe(404);
  });

  it("styles a collection's imagery with a raster source on its map tiles", async () => {
    const { get } = setup();
    // No stored style in the snapshot: the styles route needs one.
    expect((await get("/ogc/collections/aerial/styles/none")).status).toBe(404);
    const style = await json(await get("/pub/layers/aerial/style.json?basemap=none"));
    expect(style.sources["karta:aerial"]).toEqual({
      type: "raster",
      tiles: [`${OGC}${MAP_TILE.slice(4)}/{z}/{y}/{x}?build=${AERIAL.build?.id}`],
      tileSize: 256,
      minzoom: 2,
      maxzoom: 3,
      bounds: [100, -10, 110, 5],
      attribution: "© Survey",
    });
    expect(style.layers).toEqual([
      {
        id: "karta:aerial:raster",
        type: "raster",
        source: "karta:aerial",
        paint: { "raster-opacity": 1 },
      },
    ]);
  });
});

describe("data rasters on /pub (D-105)", () => {
  const DEM_TILE = "/pub/layers/dem/tiles/2/3/1";

  it("serves a dem tile to who may read the layer", async () => {
    const { get } = setup();
    expect((await get(DEM_TILE)).status).toBe(404);
    expect((await get(DEM_TILE, { Authorization: "Bearer bad" })).status).toBe(401);
    const res = await get(DEM_TILE, admin);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/webp");
    expect(res.headers.get("cache-control")).toBe("private, no-cache");
    expect(res.headers.get("vary")).toContain("Authorization");
    const etag = publishedEtag(DEM.build?.id ?? "", TILE_ID);
    expect(res.headers.get("etag")).toBe(etag);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(WEBP);
    expect((await get(DEM_TILE, { ...admin, "If-None-Match": etag })).status).toBe(304);
    // Through a public map that holds it, anyone reads it (D-071).
    expect((await get(`${DEM_TILE}?map=terrain`)).status).toBe(200);
    expect((await get("/pub/layers/dem/tiles/4/3/1", admin)).status).toBe(404);
    expect((await get("/pub/layers/dem/tiles/2/0/0", admin)).status).toBe(404);
  });

  it("gives TileJSON with the encoding as kartaCMS extras", async () => {
    const { get } = setup();
    expect((await get("/pub/layers/dem/tilejson.json")).status).toBe(404);
    expect((await get("/pub/layers/aerial/tilejson.json")).status).toBe(404);
    const tj = await json(await get("/pub/layers/dem/tilejson.json?token=admin"));
    expectDocumented("getDataRasterTileJson", 200, tj);
    expect(tj).toMatchObject({
      tilejson: "3.0.0",
      scheme: "xyz",
      tiles: [`${PUB}/layers/dem/tiles/{z}/{x}/{y}?token=admin`],
      minzoom: 2,
      maxzoom: 3,
      bounds: [100, -10, 110, 5],
      format: "webp",
      "karta:tileEncoding": "dem",
    });
    expect(tj["karta:encoding"].scale).toBe(0.01);
    expect(tj["karta:encoding"].offset).toBe(-100.01);
    expect(tj["karta:encoding"].redFactor).toBeCloseTo(655.36);
    expect(tj["karta:encoding"].baseShift).toBe(100.01);
  });

  it("styles a data raster with a raster-dem source and custom encoding", async () => {
    const { get } = setup();
    const style = await json(await get("/pub/layers/dem/style.json?basemap=none", admin));
    const source = style.sources["karta:dem"];
    expect(source).toMatchObject({
      type: "raster-dem",
      encoding: "custom",
      tiles: [`${PUB}/layers/dem/tiles/{z}/{x}/{y}?build=${DEM.build?.id}`],
      tileSize: 256,
      minzoom: 2,
      maxzoom: 3,
      blueFactor: 0.01,
      baseShift: 100.01,
    });
    expect(source.redFactor).toBeCloseTo(655.36);
    expect(source.greenFactor).toBeCloseTo(2.56);
    expect(style.layers.map((l: { type: string }) => l.type)).toEqual([
      "color-relief",
      "hillshade",
    ]);
  });

  it("multiplies a map layer's opacity into colour relief, not hillshade", async () => {
    const { get } = setup();
    const style = await json(await get("/pub/maps/terrain/style.json?basemap=none"));
    const byId = Object.fromEntries(
      style.layers.map((l: { id: string; paint?: unknown }) => [l.id, l.paint]),
    );
    expect(byId["karta:aerial:raster"]).toEqual({ "raster-opacity": 0.5 });
    expect(byId["karta:dem:relief"]["color-relief-opacity"]).toBeCloseTo(0.4);
    // Hillshade has no opacity: it is left as it is.
    expect(byId["karta:dem:hillshade"]).toBeUndefined();
    expect(style.sources["karta:dem"].tiles).toEqual([
      `${PUB}/layers/dem/tiles/{z}/{x}/{y}?map=terrain&build=${DEM.build?.id}`,
    ]);
  });
});
