import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { CachedLayer } from "../catalog/cache.js";
import { CONFORMS_TO } from "../ogc/landing.js";
import { snapshotOf } from "../testing/catalog.js";
import { liveTileService } from "../tiles/cached.js";
import type { TileAuthResult, TileEngine, TileTokenService } from "../tiles/types.js";
import { type OgcCatalog, type OgcDeps, ogcRoutes } from "./ogc.js";

const BASE = "http://maps.example.test:8080/ogc";
const PUB = "http://maps.example.test:8080/pub";
const MVT = "application/vnd.mapbox-vector-tile";
const OPENAPI = "application/vnd.oai.openapi+json;version=3.0";

function layer(over: Partial<CachedLayer>): CachedLayer {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    slug: "roads",
    kind: "vector",
    sourceType: "postgis_table",
    sourceSchema: "public",
    sourceTable: "roads",
    geometryColumn: "geom",
    geometryType: "MultiLineString",
    srid: 4326,
    primaryKey: "id",
    uploadId: null,
    attributes: [
      { name: "id", type: "integer" },
      { name: "name", type: "text" },
      { name: "lanes", type: "smallint" },
      { name: "width", type: "double precision" },
      { name: "toll", type: "boolean" },
      { name: "cost", type: "numeric(10,2)" },
      { name: "opened", type: "date" },
    ],
    mode: "live",
    cacheMaxAgeSeconds: null,
    visibility: "public",
    listed: true,
    title: "Roads",
    description: "Road network",
    attribution: "© Example",
    licence: "CC-BY-4.0",
    extent: [100, -10, 110, 5],
    minZoom: 2,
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

const ROADS = layer({});
const SECRET = layer({
  id: "00000000-0000-4000-8000-000000000002",
  slug: "secret",
  title: "Secret",
  description: null,
  visibility: "private",
  geometryType: "Point",
  extent: null,
  minZoom: 0,
  maxZoom: 22,
});
const EMPTY = layer({ id: "00000000-0000-4000-8000-000000000003", slug: "empty", title: "Empty" });

const TILE = new Uint8Array([0x1a, 0x02, 0x78, 0x02]);
const LARGE_TILE = new Uint8Array(5000).fill(7);

/** Tokens: "admin" (admin), "user" (no private layers), "bad", "old" (expired). */
const tokens: TileTokenService = {
  issue: () => Promise.reject(new Error("not used")),
  verify: () => Promise.reject(new Error("not used")),
  async authenticate(request: Request): Promise<TileAuthResult> {
    const header = request.headers.get("authorization");
    const value = header?.replace(/^Bearer /, "") ?? new URL(request.url).searchParams.get("token");
    if (!value) return { ok: true, caller: { kind: "anonymous" } };
    if (value === "bad") return { ok: false, error: "invalid_token" };
    if (value === "old") return { ok: false, error: "expired_token" };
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

/** Mounted as src/app.ts does: the route group, then JSON 404s under the prefix. */
function setup(
  snapshotParts: Partial<ReturnType<typeof snapshotOf>> = {},
  extra: Partial<OgcDeps> = {},
) {
  const layers = new Map([ROADS, SECRET, EMPTY].map((l) => [l.slug, l]));
  const snapshot = snapshotOf({ layersBySlug: layers, ...snapshotParts });
  const catalog: OgcCatalog = {
    layerBySlug: async (slug) => snapshot.layersBySlug.get(slug),
    current: async () => snapshot,
  };
  const renders: [string, number, number, number][] = [];
  const tiles: TileEngine = {
    async render(l, z, x, y) {
      renders.push([l.slug, z, x, y]);
      if (l.slug === "empty") return new Uint8Array();
      return z === 3 ? LARGE_TILE : TILE;
    },
  };
  const app = new Hono();
  app.route(
    "/ogc",
    ogcRoutes({
      catalog,
      tiles: liveTileService(tiles),
      tokens,
      baseUrl: BASE,
      pubBaseUrl: PUB,
      bundledFonts: ["Noto Sans Regular"],
      ...extra,
    }),
  );
  app.all("/ogc", (c) => c.json({ error: "not_found" }, 404));
  app.all("/ogc/*", (c) => c.json({ error: "not_found" }, 404));
  const get = (path: string, headers: Record<string, string> = {}) =>
    app.request(`/ogc${path}`, { headers });
  return { get, renders, app };
}

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

interface Link {
  href: string;
  rel: string;
  type?: string;
  templated?: boolean;
}
const rel = (links: Link[], r: string) => links.filter((l) => l.rel === r);

/** Every href in a JSON document. */
function hrefs(doc: unknown): string[] {
  if (Array.isArray(doc)) return doc.flatMap(hrefs);
  if (doc && typeof doc === "object") {
    return Object.entries(doc).flatMap(([k, v]) =>
      k === "href" && typeof v === "string" ? [v] : hrefs(v),
    );
  }
  return [];
}

describe("public documents", () => {
  it("serves the landing page on both /ogc and /ogc/", async () => {
    const { get } = setup();
    for (const path of ["", "/"]) {
      const res = await get(path, { Accept: "application/json" });
      expect(res.status, `/ogc${path}`).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^application\/json/);
      expect(((await res.json()) as { title: string }).title).toBe("kartaCMS");
    }
  });

  it("links the landing page to the API, conformance, data and tiling schemes", async () => {
    const res = await setup().get("");
    const body = (await res.json()) as { links: Link[] };
    expect(rel(body.links, "self")[0]?.href).toBe(BASE);
    expect(rel(body.links, "service-desc")).toEqual([
      { href: `${BASE}/api`, rel: "service-desc", type: OPENAPI, title: "API definition" },
    ]);
    expect(rel(body.links, "http://www.opengis.net/def/rel/ogc/1.0/conformance")[0]?.href).toBe(
      `${BASE}/conformance`,
    );
    expect(rel(body.links, "http://www.opengis.net/def/rel/ogc/1.0/data")[0]?.href).toBe(
      `${BASE}/collections`,
    );
    expect(rel(body.links, "http://www.opengis.net/def/rel/ogc/1.0/tiling-schemes")[0]?.href).toBe(
      `${BASE}/tileMatrixSets`,
    );
    // A tilesets-* link here would claim dataset tilesets, which are not served.
    expect(
      body.links.some((l) => l.rel.startsWith("http://www.opengis.net/def/rel/ogc/1.0/tilesets-")),
    ).toBe(false);
  });

  it("serves the OpenAPI document as OpenAPI JSON, also when asked for by that Accept", async () => {
    const res = await setup().get("/api", { Accept: OPENAPI });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(OPENAPI);
    expect(((await res.json()) as { openapi: string }).openapi).toMatch(/^3\.0\./);
  });

  it("declares the conformance classes", async () => {
    const body = (await (await setup().get("/conformance")).json()) as { conformsTo: string[] };
    expect(body.conformsTo).toEqual(CONFORMS_TO);
    for (const c of ["core", "tileset", "tilesets-list", "geodata-tilesets", "mvt", "oas30"]) {
      expect(body.conformsTo).toContain(`http://www.opengis.net/spec/ogcapi-tiles-1/1.0/conf/${c}`);
    }
    expect(body.conformsTo).toContain(
      "http://www.opengis.net/spec/tms/2.0/conf/json-tilematrixset",
    );
    expect(body.conformsTo.some((c) => c.includes("dataset-tilesets"))).toBe(false);
    expect(body.conformsTo.some((c) => c.includes("collections-selection"))).toBe(false);
  });

  it("lists and serves the WebMercatorQuad tiling scheme; other ids are 404", async () => {
    const { get } = setup();
    const list = (await (await get("/tileMatrixSets")).json()) as {
      tileMatrixSets: { id: string; uri: string; links: Link[] }[];
    };
    expect(list.tileMatrixSets).toHaveLength(1);
    expect(list.tileMatrixSets[0]?.id).toBe("WebMercatorQuad");
    expect(rel(list.tileMatrixSets[0]?.links ?? [], "self")[0]?.href).toBe(
      `${BASE}/tileMatrixSets/WebMercatorQuad`,
    );
    const tms = (await (await get("/tileMatrixSets/WebMercatorQuad")).json()) as {
      crs: string;
      tileMatrices: { scaleDenominator: number; cellSize: number; pointOfOrigin: number[] }[];
    };
    expect(tms.crs).toBe("http://www.opengis.net/def/crs/EPSG/0/3857");
    expect(tms.tileMatrices).toHaveLength(25);
    expect(tms.tileMatrices[0]).toMatchObject({
      scaleDenominator: 559082264.028717,
      cellSize: 156543.033928041,
      pointOfOrigin: [-20037508.3427892, 20037508.3427892],
    });
    const missing = await get("/tileMatrixSets/WorldCRS84Quad");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ code: "NotFound" });
  });

  it("needs no token, and ignores a bad one", async () => {
    expect((await setup().get("/conformance", bearer("bad"))).status).toBe(200);
  });

  it("writes every href absolute from the base URL, port included", async () => {
    const { get } = setup();
    for (const path of [
      "",
      "/tileMatrixSets",
      "/collections",
      "/collections/roads",
      "/collections/roads/tiles",
      "/collections/roads/tiles/WebMercatorQuad",
    ]) {
      const all = hrefs(await (await get(path)).json());
      expect(all.length, path).toBeGreaterThan(0);
      for (const h of all) expect(h.startsWith(`${BASE}`), `${path}: ${h}`).toBe(true);
    }
  });
});

describe("collections", () => {
  it("lists only the layers the caller can read", async () => {
    const { get } = setup();
    const slugs = async (h?: Record<string, string>) =>
      (
        (await (await get("/collections", h)).json()) as { collections: { id: string }[] }
      ).collections.map((c) => c.id);
    expect(await slugs()).toEqual(["empty", "roads"]);
    expect(await slugs(bearer("user"))).toEqual(["empty", "roads"]);
    expect(await slugs(bearer("admin"))).toEqual(["empty", "roads", "secret"]);
    const res = await get("/collections");
    expect(res.headers.get("vary")).toMatch(/Authorization/);
    expect(res.headers.get("cache-control")).toBe("private, no-cache");
  });

  it("leaves out a public layer that no admin lists, unless the caller may read it anyway (D-223)", async () => {
    const roads = { ...ROADS, listed: false };
    const layersBySlug = new Map([roads, SECRET, EMPTY].map((l) => [l.slug, l]));
    const permissionsByTeam = new Map([
      [
        "t1",
        new Map([
          [
            roads.id,
            {
              id: "p1",
              rowFilter: { attr: "name", op: "eq" as const, value: "A" },
              export: false,
              write: false,
              manage: false,
            },
          ],
        ]),
      ],
    ]);
    const { get } = setup({ layersBySlug, permissionsByTeam });
    const list = async (h?: Record<string, string>, from = get) =>
      ((await (await from("/collections", h)).json()) as { collections: Record<string, unknown>[] })
        .collections;
    const slugs = async (...args: Parameters<typeof list>) =>
      (await list(...args)).map((c) => c.id);
    expect(await slugs()).toEqual(["empty"]);
    expect(await slugs(bearer("admin"))).toEqual(["empty", "roads", "secret"]);
    // Their team reads some rows of it; as a public layer they read it whole.
    const own = await list(bearer("user"));
    expect(own.map((c) => c.id)).toEqual(["empty", "roads"]);
    expect(own[1]).toHaveProperty("extent");
    // By its address, as every public layer.
    expect((await get("/collections/roads")).status).toBe(200);
    expect((await get("/collections/roads/tiles/WebMercatorQuad/2/1/3")).status).toBe(200);
    // Where everything public is listed (D-208).
    const all = setup({ layersBySlug, permissionsByTeam }, { listAll: async () => true });
    expect(await slugs(undefined, all.get)).toEqual(["empty", "roads"]);
  });

  it("gives every collection a links array with a tilesets-vector link ending in /tiles", async () => {
    const body = (await (await setup().get("/collections", bearer("admin"))).json()) as {
      links: Link[];
      collections: { links: Link[] }[];
    };
    expect(rel(body.links, "self")[0]?.href).toBe(`${BASE}/collections`);
    for (const c of body.collections) {
      expect(Array.isArray(c.links)).toBe(true);
      const tiles = rel(c.links, "http://www.opengis.net/def/rel/ogc/1.0/tilesets-vector");
      expect(tiles).toHaveLength(1);
      expect(tiles[0]?.href).toMatch(/\/tiles$/);
    }
  });

  it("describes a collection with its extent and tilesets link", async () => {
    const res = await setup().get("/collections/roads");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown> & { links: Link[] };
    expect(body).toMatchObject({
      id: "roads",
      title: "Roads",
      description: "Road network",
      attribution: "© Example",
      dataType: "vector",
      extent: {
        spatial: {
          bbox: [[100, -10, 110, 5]],
          crs: "http://www.opengis.net/def/crs/OGC/1.3/CRS84",
        },
      },
    });
    expect(rel(body.links, "self")[0]?.href).toBe(`${BASE}/collections/roads`);
    expect(
      rel(body.links, "http://www.opengis.net/def/rel/ogc/1.0/tilesets-vector")[0],
    ).toMatchObject({
      href: `${BASE}/collections/roads/tiles`,
      type: "application/json",
    });
  });

  it("leaves out the extent and description when unknown", async () => {
    const body = (await (
      await setup().get("/collections/secret", bearer("admin"))
    ).json()) as object;
    expect(body).not.toHaveProperty("extent");
    expect(body).not.toHaveProperty("description");
  });

  it("answers 404 alike for private and unknown layers, 401 for a bad or expired token", async () => {
    const { get } = setup();
    const priv = await get("/collections/secret");
    const unknown = await get("/collections/nope");
    expect(priv.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await priv.json()).toEqual(await unknown.json());
    expect((await get("/collections/secret", bearer("user"))).status).toBe(404);
    for (const path of [
      "/collections",
      "/collections/roads",
      "/collections/roads/tiles",
      "/collections/roads/tiles/WebMercatorQuad",
      "/collections/roads/tiles/WebMercatorQuad/2/1/3",
    ]) {
      const bad = await get(path, bearer("bad"));
      expect(bad.status, path).toBe(401);
      expect(bad.headers.get("www-authenticate")).toMatch(/^Bearer error="invalid_token"/);
      expect(await bad.json()).toMatchObject({ error: "invalid_token", code: "invalid_token" });
    }
    const expired = await get("/collections/roads?token=old");
    expect(expired.status).toBe(401);
    expect(expired.headers.get("www-authenticate")).toMatch(/^Bearer error="invalid_token"/);
    expect(await expired.json()).toMatchObject({ error: "expired_token" });
  });

  it("marks private metadata as private and varying by Authorization", async () => {
    const { get } = setup();
    const pub = await get("/collections/roads");
    expect(pub.headers.get("cache-control")).toBe("public, no-cache");
    expect(pub.headers.get("vary")).toBeNull();
    const priv = await get("/collections/secret", bearer("admin"));
    expect(priv.headers.get("cache-control")).toBe("private, no-cache");
    expect(priv.headers.get("vary")).toMatch(/Authorization/);
  });
});

describe("tilesets", () => {
  it("lists one WebMercatorQuad vector tileset with self and tiling-scheme links", async () => {
    const res = await setup().get("/collections/roads/tiles");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      tilesets: (Record<string, unknown> & { links: Link[] })[];
    };
    expect(body.tilesets).toHaveLength(1);
    const [ts] = body.tilesets;
    expect(ts).toMatchObject({
      dataType: "vector",
      crs: "http://www.opengis.net/def/crs/EPSG/0/3857",
      tileMatrixSetURI: "http://www.opengis.net/def/tilematrixset/OGC/1.0/WebMercatorQuad",
    });
    expect(rel(ts?.links ?? [], "self")).toEqual([
      expect.objectContaining({
        href: `${BASE}/collections/roads/tiles/WebMercatorQuad`,
        type: "application/json",
      }),
    ]);
    expect(
      rel(ts?.links ?? [], "http://www.opengis.net/def/rel/ogc/1.0/tiling-scheme")[0]?.href,
    ).toBe(`${BASE}/tileMatrixSets/WebMercatorQuad`);
  });

  it("describes the tileset in TMS 2.0 tileset metadata", async () => {
    const res = await setup().get("/collections/roads/tiles/WebMercatorQuad");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(res.headers.get("vary")).toMatch(/Accept/);
    const body = (await res.json()) as {
      tileMatrixSetLimits: { tileMatrix: string }[];
      layers: Record<string, unknown>[];
      links: Link[];
    };
    expect(body).toMatchObject({
      dataType: "vector",
      crs: "http://www.opengis.net/def/crs/EPSG/0/3857",
      tileMatrixSetURI: "http://www.opengis.net/def/tilematrixset/OGC/1.0/WebMercatorQuad",
      boundingBox: { lowerLeft: [100, -10], upperRight: [110, 5] },
    });
    expect(body.tileMatrixSetLimits.map((l) => l.tileMatrix)).toEqual(
      Array.from({ length: 13 }, (_, i) => String(i + 2)),
    );
    expect(body.tileMatrixSetLimits[0]).toEqual({
      tileMatrix: "2",
      minTileRow: 1,
      maxTileRow: 2,
      minTileCol: 3,
      maxTileCol: 3,
    });
    expect(body.layers).toEqual([
      expect.objectContaining({
        id: "roads",
        dataType: "vector",
        geometryDimension: 1,
        propertiesSchema: {
          type: "object",
          properties: {
            // No "id": the integer primary key is the MVT feature id, not a property.
            name: { type: "string" },
            lanes: { type: "integer" },
            width: { type: "number" },
            toll: { type: "boolean" },
            cost: { type: "string" },
            opened: { type: "string", format: "date" },
          },
        },
      }),
    ]);
    const item = rel(body.links, "item");
    expect(item).toEqual([
      {
        href: `${BASE}/collections/roads/tiles/WebMercatorQuad/{tileMatrix}/{tileRow}/{tileCol}`,
        rel: "item",
        type: MVT,
        templated: true,
        title: "Mapbox vector tiles",
      },
    ]);
    expect(item[0]?.href).toMatch(/\{tileMatrix\}.*\{tileRow\}.*\{tileCol\}/);
    expect(rel(body.links, "alternate")[0]).toMatchObject({
      href: `${BASE}/collections/roads/tiles/WebMercatorQuad?f=tilejson`,
      type: "application/vnd.mapbox.tile+json",
    });
    expect(rel(body.links, "http://www.opengis.net/def/rel/ogc/1.0/tiling-scheme")).toHaveLength(1);
    expect(rel(body.links, "self")).toHaveLength(1);
  });

  it("covers whole tile matrices without an extent; points have dimension 0", async () => {
    const res = await setup().get("/collections/secret/tiles/WebMercatorQuad", bearer("admin"));
    const body = (await res.json()) as {
      tileMatrixSetLimits: { maxTileRow: number }[];
      layers: { geometryDimension?: number }[];
    };
    expect(body.tileMatrixSetLimits).toHaveLength(23);
    expect(body.tileMatrixSetLimits[3]).toMatchObject({ maxTileRow: 7 });
    expect(body.layers[0]?.geometryDimension).toBe(0);
  });

  it("answers 404 for another tile matrix set and 400 for an unknown f", async () => {
    const { get } = setup();
    expect((await get("/collections/roads/tiles/WorldCRS84Quad")).status).toBe(404);
    const bad = await get("/collections/roads/tiles/WebMercatorQuad?f=xml");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: "InvalidParameterValue" });
  });
});

describe("TileJSON", () => {
  interface TileJson {
    tilejson: string;
    tiles: string[];
    bounds: number[];
    vector_layers: { id: string; fields: Record<string, string> }[];
  }

  it("is served for f=tilejson in the OGC z/y/x order", async () => {
    const res = await setup().get("/collections/roads/tiles/WebMercatorQuad?f=tilejson");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/vnd.mapbox.tile+json");
    const body = (await res.json()) as TileJson;
    expect(body).toMatchObject({
      tilejson: "3.0.0",
      name: "Roads",
      description: "Road network",
      attribution: "© Example",
      scheme: "xyz",
      tiles: [`${BASE}/collections/roads/tiles/WebMercatorQuad/{z}/{y}/{x}`],
      minzoom: 2,
      maxzoom: 14,
      bounds: [100, -10, 110, 5],
      center: [105, -2.5, 2],
    });
    expect(body.vector_layers).toEqual([
      {
        id: "roads",
        description: "Road network",
        minzoom: 2,
        maxzoom: 14,
        fields: {
          // No "id": it is the feature id (src/tiles/live.ts).
          name: "String",
          lanes: "Number",
          width: "Number",
          toll: "Boolean",
          cost: "String",
          opened: "String",
        },
      },
    ]);
  });

  it("is chosen by Accept when preferred over JSON", async () => {
    const { get } = setup();
    const path = "/collections/roads/tiles/WebMercatorQuad";
    const tj = await get(path, {
      Accept: "application/vnd.mapbox.tile+json, application/json;q=0.5",
    });
    expect(((await tj.json()) as TileJson).tilejson).toBe("3.0.0");
    const json = await get(path, {
      Accept: "application/json, application/vnd.mapbox.tile+json;q=0.5",
    });
    expect(await json.json()).not.toHaveProperty("tilejson");
    expect(await (await get(path, { Accept: "*/*" })).json()).not.toHaveProperty("tilejson");
    expect(
      await (await get(`${path}?f=json`, { Accept: "application/vnd.mapbox.tile+json" })).json(),
    ).not.toHaveProperty("tilejson");
  });

  it("echoes a query token in the tiles template, but never a header token", async () => {
    const { get } = setup();
    const withQuery = (await (
      await get("/collections/secret/tiles/WebMercatorQuad?f=tilejson&token=admin")
    ).json()) as TileJson;
    expect(withQuery.tiles).toEqual([
      `${BASE}/collections/secret/tiles/WebMercatorQuad/{z}/{y}/{x}?token=admin`,
    ]);
    expect(withQuery.bounds).toEqual([-180, -85.0511287798066, 180, 85.0511287798066]);
    const withHeader = (await (
      await get("/collections/secret/tiles/WebMercatorQuad?f=tilejson", bearer("admin"))
    ).json()) as TileJson;
    expect(withHeader.tiles[0]).not.toContain("token");
  });

  it("URL-encodes the echoed token", async () => {
    const res = await setup().get(
      "/collections/roads/tiles/WebMercatorQuad?f=tilejson&token=a%2Bb%26c%3D",
    );
    expect(((await res.json()) as TileJson).tiles[0]).toMatch(/\?token=a%2Bb%26c%3D$/);
  });
});

describe("tiles", () => {
  const path = (slug: string, z: number | string, y: number | string, x: number | string) =>
    `/collections/${slug}/tiles/WebMercatorQuad/${z}/${y}/${x}`;

  it("renders z/y/x as z, x=tileCol, y=tileRow with a byte-hash ETag", async () => {
    const { get, renders } = setup();
    const res = await get(path("roads", 5, 16, 25));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(MVT);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(TILE);
    expect(renders).toEqual([["roads", 5, 25, 16]]);
    expect(res.headers.get("etag")).toBe(
      `"${createHash("sha256").update(TILE).digest("base64url")}"`,
    );
    expect(res.headers.get("cache-control")).toBe("public, no-cache");
    expect(res.headers.get("vary")).toBe("Accept-Encoding");
  });

  it("answers 304 to a matching If-None-Match, with ETag and Cache-Control and no body", async () => {
    const { get } = setup();
    const etag = (await get(path("roads", 5, 16, 25))).headers.get("etag") ?? "";
    for (const inm of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
      const res = await get(path("roads", 5, 16, 25), { "If-None-Match": inm });
      expect(res.status, inm).toBe(304);
      expect(res.headers.get("etag")).toBe(etag);
      expect(res.headers.get("cache-control")).toBe("public, no-cache");
      expect(await res.text()).toBe("");
    }
    expect((await get(path("roads", 5, 16, 25), { "If-None-Match": '"other"' })).status).toBe(200);
  });

  it("answers 204 for an empty tile, with the ETag of the empty body", async () => {
    const res = await setup().get(path("empty", 3, 3, 6));
    expect(res.status).toBe(204);
    expect(res.headers.get("etag")).toBe(
      `"${createHash("sha256").update(new Uint8Array()).digest("base64url")}"`,
    );
    expect(res.headers.get("cache-control")).toBe("public, no-cache");
    expect(await res.text()).toBe("");
  });

  it("marks private tiles private and varying by Authorization", async () => {
    const res = await setup().get(path("secret", 0, 0, 0), bearer("admin"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-cache");
    expect(res.headers.get("vary")).toBe("Authorization, Accept-Encoding");
  });

  it("accepts a token in the query", async () => {
    expect((await setup().get(`${path("secret", 0, 0, 0)}?token=admin`)).status).toBe(200);
  });

  it("answers 404 outside the zoom range or the tile matrix, without rendering", async () => {
    const { get, renders } = setup();
    for (const [z, y, x] of [
      [1, 0, 0], // below minZoom 2
      [15, 0, 0], // above maxZoom 14
      [25, 0, 0], // beyond the tile matrix set
      [2, 4, 0], // row past 2^z - 1
      [2, 0, 4], // col past 2^z - 1
      [2, 2147483647, 2147483647],
      [2147483647, 0, 0],
    ] as const) {
      const res = await get(path("roads", z, y, x));
      expect(res.status, `${z}/${y}/${x}`).toBe(404);
      expect(await res.json()).toMatchObject({ code: "NotFound" });
    }
    expect((await get(path("secret", 23, 0, 0), bearer("admin"))).status).toBe(404);
    expect((await get(path("secret", 0, 2147483647, 2147483647), bearer("admin"))).status).toBe(
      404,
    );
    expect(renders).toEqual([]);
  });

  it("answers 400 for malformed or absurdly large tile indices", async () => {
    const { get, renders } = setup();
    for (const [z, y, x] of [
      ["a", 0, 0],
      [3, "1.5", 0],
      [3, 0, "-1"],
      [3, "+1", 0],
      [3, 0, "1e2"],
      [3, "99999999999", 0],
      ["99999999999999999999", 0, 0],
    ] as const) {
      const res = await get(path("roads", z, y, x));
      expect(res.status, `${z}/${y}/${x}`).toBe(400);
      expect(await res.json()).toMatchObject({ code: "InvalidParameterValue" });
    }
    expect(renders).toEqual([]);
  });

  it("answers 404 for private and unknown layers alike, and for another tile matrix set", async () => {
    const { get } = setup();
    const priv = await get(path("secret", 0, 0, 0));
    const unknown = await get(path("nope", 0, 0, 0));
    expect(priv.status).toBe(404);
    expect(await priv.json()).toEqual(await unknown.json());
    expect((await get("/collections/roads/tiles/WorldCRS84Quad/2/1/3")).status).toBe(404);
  });

  it("accepts f=mvt and refuses other formats with 400", async () => {
    const { get } = setup();
    expect((await get(`${path("roads", 2, 1, 3)}?f=mvt`)).status).toBe(200);
    expect((await get(`${path("roads", 2, 1, 3)}?f=png`)).status).toBe(400);
  });

  it("answers a failing render with a JSON 500", async () => {
    const app = new Hono();
    const catalog: OgcCatalog = {
      layerBySlug: async () => ROADS,
      current: async () => snapshotOf(),
    };
    const tiles: TileEngine = { render: () => Promise.reject(new Error("boom")) };
    app.route(
      "/ogc",
      ogcRoutes({
        catalog,
        tiles: liveTileService(tiles),
        tokens,
        baseUrl: BASE,
        pubBaseUrl: PUB,
        bundledFonts: [],
      }),
    );
    const original = console.error;
    console.error = () => {};
    try {
      const res = await app.request(`/ogc${path("roads", 2, 1, 3)}`);
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ code: "ServerError" });
    } finally {
      console.error = original;
    }
  });
});

describe("compression (D-218)", () => {
  const LARGE = "/collections/roads/tiles/WebMercatorQuad/3/2/6";

  it("gzips a large live tile for a client that accepts it, and still answers 304", async () => {
    const { get } = setup();
    const plain = await get(LARGE);
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(plain.headers.get("vary")).toBe("Accept-Encoding");
    const etag = plain.headers.get("etag");
    expect(etag).toMatch(/^"/);

    const res = await get(LARGE, { "Accept-Encoding": "gzip, br" });
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.get("content-type")).toBe(MVT);
    expect(res.headers.get("etag")).toBe(`W/${etag}`);
    const sent = Buffer.from(await res.arrayBuffer());
    expect(sent.byteLength).toBeLessThan(LARGE_TILE.byteLength);
    expect(new Uint8Array(gunzipSync(sent))).toEqual(LARGE_TILE);

    const again = { "Accept-Encoding": "gzip, br", "If-None-Match": `W/${etag}` };
    expect((await get(LARGE, again)).status).toBe(304);
  });

  it("leaves a small tile as it is", async () => {
    const res = await setup().get("/collections/roads/tiles/WebMercatorQuad/2/1/3", {
      "Accept-Encoding": "gzip",
    });
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(TILE);
  });
});

describe("CORS", () => {
  it("answers a preflight from any origin, allowing Authorization", async () => {
    const res = await setup().app.request("/ogc/collections/roads/tiles/WebMercatorQuad/2/1/3", {
      method: "OPTIONS",
      headers: {
        Origin: "https://viewer.example.org",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "authorization",
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-headers")?.toLowerCase()).toContain(
      "authorization",
    );
    expect(res.headers.get("access-control-allow-methods")).toContain("GET");
  });

  it("sets Access-Control-Allow-Origin and exposes ETag and X-Karta-Cache on responses", async () => {
    const res = await setup().get("/collections/roads/tiles/WebMercatorQuad/2/1/3", {
      Origin: "https://viewer.example.org",
    });
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-expose-headers")).toContain("ETag");
    expect(res.headers.get("access-control-expose-headers")).toContain("X-Karta-Cache");
    // Live tiles say nothing about the cache (D-074).
    expect(res.headers.get("x-karta-cache")).toBeNull();
  });

  it("applies to 401 and 404 answers too", async () => {
    const { get } = setup();
    const origin = { Origin: "https://viewer.example.org" };
    expect(
      (await get("/collections/nope", origin)).headers.get("access-control-allow-origin"),
    ).toBe("*");
    expect(
      (await get("/collections", { ...origin, ...bearer("bad") })).headers.get(
        "access-control-allow-origin",
      ),
    ).toBe("*");
  });
});

describe("OGC API - Styles shape (D-066)", () => {
  const DEFAULT_ID = "10000000-0000-4000-8000-000000000001";
  const ALT_ID = "10000000-0000-4000-8000-000000000002";
  // `default` comes from the layer's pointer, not the order of the list.
  const ROADS_STYLED = { ...ROADS, defaultStyleId: ALT_ID };
  const styles = [
    {
      id: DEFAULT_ID,
      name: "Default",
      spec: { layers: [{ id: "line", type: "line", paint: { "line-color": "#333" } }] },
    },
    {
      id: ALT_ID,
      name: "Labelled",
      spec: {
        layers: [
          {
            id: "label",
            type: "symbol",
            layout: { "text-field": ["get", "name"], "text-font": ["Noto Sans Regular"] },
          },
        ],
      },
    },
  ];
  const styled = () =>
    setup({
      layersBySlug: new Map([
        ["roads", ROADS_STYLED],
        ["secret", SECRET],
      ]),
      stylesByLayer: new Map([
        [ROADS.id, styles],
        [SECRET.id, styles],
      ]),
      spriteSets: [{ id: "s", slug: "default", revision: 2, storagePrefix: "sprites/s/b" }],
    });

  it("lists a collection's styles with stylesheet links and the default", async () => {
    const res = await styled().get("/collections/roads/styles");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      styles: [
        {
          id: DEFAULT_ID,
          title: "Default",
          links: [
            {
              href: `${BASE}/collections/roads/styles/${DEFAULT_ID}?f=mapbox`,
              rel: "stylesheet",
              type: "application/vnd.mapbox.style+json",
              title: "Default",
            },
          ],
        },
        {
          id: ALT_ID,
          title: "Labelled",
          links: [
            {
              href: `${BASE}/collections/roads/styles/${ALT_ID}?f=mapbox`,
              rel: "stylesheet",
              type: "application/vnd.mapbox.style+json",
              title: "Labelled",
            },
          ],
        },
      ],
      default: ALT_ID,
      links: [
        {
          href: `${BASE}/collections/roads/styles`,
          rel: "self",
          type: "application/json",
          title: "Styles",
        },
      ],
    });
  });

  it("returns one style as a MapLibre style with no basemap, our sprite and glyphs", async () => {
    for (const query of ["?f=mapbox", ""]) {
      const res = await styled().get(`/collections/roads/styles/${ALT_ID}${query}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/vnd.mapbox.style+json");
      const style = (await res.json()) as Record<string, unknown> & {
        layers: { id: string }[];
        sources: Record<string, { tiles: string[] }>;
      };
      expect(style.layers.map((l) => l.id)).toEqual(["karta:roads:label"]);
      expect(style.sources["karta:roads"]?.tiles).toEqual([
        `${BASE}/collections/roads/tiles/WebMercatorQuad/{z}/{y}/{x}`,
      ]);
      expect(style.sprite).toEqual([
        { id: "karta-default", url: `${PUB}/sprites/default/2/sprite` },
      ]);
      expect(style.glyphs).toBe(`${PUB}/fonts/{fontstack}/{range}.pbf`);
      expect(style.metadata).toMatchObject({
        "karta:basemap": null,
        "karta:fonts": ["Noto Sans Regular"],
      });
    }
  });

  it("echoes a query token into the tile URL", async () => {
    const res = await styled().get(`/collections/secret/styles/${DEFAULT_ID}?token=admin`);
    const style = (await res.json()) as { sources: Record<string, { tiles: string[] }> };
    expect(style.sources["karta:secret"]?.tiles[0]).toBe(
      `${BASE}/collections/secret/tiles/WebMercatorQuad/{z}/{y}/{x}?token=admin`,
    );
    expect(res.headers.get("cache-control")).toBe("private, no-cache");
  });

  it("refuses other encodings, unknown styles and unreadable layers", async () => {
    const { get } = styled();
    expect((await get(`/collections/roads/styles/${ALT_ID}?f=sld10`)).status).toBe(400);
    expect((await get("/collections/roads/styles/nope")).status).toBe(404);
    expect((await get("/collections/secret/styles")).status).toBe(404);
    expect((await get(`/collections/secret/styles/${DEFAULT_ID}`)).status).toBe(404);
    expect((await get("/collections/secret/styles", bearer("bad"))).status).toBe(401);
    expect((await get("/collections/secret/styles", bearer("admin"))).status).toBe(200);
  });

  it("links each collection to its styles, and declares the Styles classes", async () => {
    const body = (await (await styled().get("/collections/roads")).json()) as { links: Link[] };
    expect(rel(body.links, "http://www.opengis.net/def/rel/ogc/1.0/styles")).toEqual([
      {
        href: `${BASE}/collections/roads/styles`,
        rel: "http://www.opengis.net/def/rel/ogc/1.0/styles",
        type: "application/json",
        title: "Styles",
      },
    ]);
    const conf = (await (await styled().get("/conformance")).json()) as { conformsTo: string[] };
    expect(conf.conformsTo).toContain("http://www.opengis.net/spec/ogcapi-styles-1/0.0/conf/core");
    expect(conf.conformsTo).toContain(
      "http://www.opengis.net/spec/ogcapi-styles-1/0.0/conf/mapbox-styles",
    );
  });
});

describe("a caller under a row rule (D-113)", () => {
  // Private and live, with an extent; team t1 (the "user" token) reads it by a rule.
  const RULED = layer({
    id: "00000000-0000-4000-8000-000000000009",
    slug: "ruled",
    title: "Ruled",
    visibility: "private",
    extent: [100, -10, 110, 5],
  });
  const STYLE_ID = "10000000-0000-4000-8000-000000000009";
  const WORLD = [-180, -85.0511287798066, 180, 85.0511287798066];
  const ruled = () =>
    setup({
      layersBySlug: new Map([
        ["roads", ROADS],
        ["ruled", RULED],
      ]),
      layersById: new Map([
        [ROADS.id, ROADS],
        [RULED.id, RULED],
      ]),
      permissionsByTeam: new Map([
        [
          "t1",
          new Map([
            [
              RULED.id,
              {
                id: "p1",
                rowFilter: { attr: "name", op: "eq", value: "A" },
                export: false,
                write: false,
                manage: false,
              },
            ],
          ]),
        ],
      ]),
      stylesByLayer: new Map([
        [
          RULED.id,
          [{ id: STYLE_ID, name: "Line", spec: { layers: [{ id: "line", type: "line" }] } }],
        ],
      ]),
    });

  it("gets no extent in the collection or the list; an admin does", async () => {
    const { get } = ruled();
    const mine = (await (await get("/collections/ruled", bearer("user"))).json()) as Record<
      string,
      unknown
    >;
    expect(mine.id).toBe("ruled");
    expect(mine).not.toHaveProperty("extent");
    const list = (await (await get("/collections", bearer("user"))).json()) as {
      collections: Record<string, unknown>[];
    };
    const listed = list.collections.find((c) => c.id === "ruled");
    expect(listed).toBeDefined();
    expect(listed).not.toHaveProperty("extent");
    // A public layer, with no rule, keeps its extent.
    expect(list.collections.find((c) => c.id === "roads")).toHaveProperty("extent");

    const admin = (await (await get("/collections/ruled", bearer("admin"))).json()) as {
      extent: unknown;
    };
    expect(admin.extent).toEqual({
      spatial: { bbox: [[100, -10, 110, 5]], crs: "http://www.opengis.net/def/crs/OGC/1.3/CRS84" },
    });
  });

  it("gets the world as tileset bounds and in TileJSON, and no source bounds in a style", async () => {
    const { get } = ruled();
    const tileset = (await (
      await get("/collections/ruled/tiles/WebMercatorQuad", bearer("user"))
    ).json()) as {
      boundingBox: { lowerLeft: number[]; upperRight: number[] };
      tileMatrixSetLimits: unknown[];
    };
    expect(tileset.boundingBox).toMatchObject({
      lowerLeft: [WORLD[0], WORLD[1]],
      upperRight: [WORLD[2], WORLD[3]],
    });
    // Whole tile matrices, as for a layer with no known extent: 2..14.
    expect(tileset.tileMatrixSetLimits).toHaveLength(13);

    const tileJson = (await (
      await get("/collections/ruled/tiles/WebMercatorQuad?f=tilejson", bearer("user"))
    ).json()) as { bounds: number[] };
    expect(tileJson.bounds).toEqual(WORLD);

    const style = (await (
      await get(`/collections/ruled/styles/${STYLE_ID}`, bearer("user"))
    ).json()) as { sources: Record<string, Record<string, unknown>> };
    expect(style.sources["karta:ruled"]).toBeDefined();
    expect(style.sources["karta:ruled"]).not.toHaveProperty("bounds");

    const adminTileJson = (await (
      await get("/collections/ruled/tiles/WebMercatorQuad?f=tilejson", bearer("admin"))
    ).json()) as { bounds: number[] };
    expect(adminTileJson.bounds).toEqual([100, -10, 110, 5]);
    const adminStyle = (await (
      await get(`/collections/ruled/styles/${STYLE_ID}`, bearer("admin"))
    ).json()) as { sources: Record<string, Record<string, unknown>> };
    expect(adminStyle.sources["karta:ruled"]?.bounds).toEqual([100, -10, 110, 5]);
  });
});
