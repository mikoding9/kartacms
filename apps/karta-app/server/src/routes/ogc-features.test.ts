import type { RowRule } from "@karta/job-types/row-rule";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { CachedLayer, CachedMap } from "../catalog/cache.js";
import { decodeCursor, encodeCursor } from "../data/cursor.js";
import type { FeatureQuery } from "../data/query.js";
import type { DataService } from "../data/service.js";
import { queryables } from "../ogc/features.js";
import { CONFORMS_TO } from "../ogc/landing.js";
import { snapshotOf } from "../testing/catalog.js";
import type { TileAuthResult, TileService, TileTokenService } from "../tiles/types.js";
import { type OgcCatalog, ogcRoutes } from "./ogc.js";

const BASE = "http://maps.example.test:8080/ogc";
const CRS84 = "http://www.opengis.net/def/crs/OGC/1.3/CRS84";
const EPSG = (n: number) => `http://www.opengis.net/def/crs/EPSG/0/${n}`;
const GEOJSON = "application/geo+json";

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
    srid: 32748,
    primaryKey: "id",
    uploadId: null,
    attributes: [
      { name: "id", type: "integer" },
      { name: "name", type: "text" },
      { name: "width", type: "double precision" },
      { name: "toll", type: "boolean" },
      { name: "opened", type: "date" },
      { name: "seen", type: "timestamp with time zone" },
      { name: "ref", type: "uuid" },
      { name: "tags", type: "text[]" },
      { name: "limit", type: "integer" },
    ],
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
    timeAttribute: "opened",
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
  visibility: "private",
  timeAttribute: null,
  searchAttributes: [],
  raster: null,
  srid: 4326,
});
const REMOTE = layer({
  id: "00000000-0000-4000-8000-000000000003",
  slug: "remote",
  sourceType: "remote",
  sourceSchema: null,
  sourceTable: null,
  geometryColumn: null,
  srid: null,
});
const MAP: CachedMap = {
  id: "00000000-0000-4000-8000-0000000000aa",
  slug: "city",
  title: "City",
  description: null,
  basemapId: null,
  noBasemap: true,
  visibility: "public",
  view: null,
  ownerId: null,
  openedLayerIds: new Set([SECRET.id]),
  teams: new Map(),
  layers: [{ layerId: SECRET.id, styleId: null, visible: true, opacity: 1 }],
};

/** "admin" and "user" tokens, as in ogc.test.ts; "bad" is refused. */
const tokens: TileTokenService = {
  issue: () => Promise.reject(new Error("not used")),
  verify: () => Promise.reject(new Error("not used")),
  async authenticate(request: Request): Promise<TileAuthResult> {
    const url = new URL(request.url);
    const value =
      request.headers.get("authorization")?.replace(/^Bearer /, "") ??
      url.searchParams.get("token") ??
      url.searchParams.get("api_key");
    if (!value) return { ok: true, caller: { kind: "anonymous" } };
    if (value === "bad") return { ok: false, error: "invalid_token" };
    return {
      ok: true,
      caller: {
        kind: "token",
        claims: { sub: "u1", teams: ["t1"], admin: value.startsWith("admin") },
        expiresAt: new Date(Date.now() + 60_000),
      },
    };
  },
};

const FEATURES = '[{"type":"Feature","id":1,"geometry":null,"properties":{"name":"A"}}]';

/** A fake data service that records what it was asked. */
function fakeData() {
  const calls: FeatureQuery[] = [];
  const itemCalls: { id: string; crs: unknown; rowFilter: RowRule | null }[] = [];
  const data: Pick<DataService, "features" | "feature" | "temporalExtent" | "knowCrs"> = {
    knowCrs: async () => {},
    async features(q) {
      calls.push(q);
      return {
        featuresJson: FEATURES,
        numberReturned: 1,
        next: encodeCursor({ k: 1, d: "next" }),
        ...(q.cursor ? { prev: encodeCursor({ k: 1, d: "prev" }) } : {}),
      };
    },
    async feature(_layer, rowFilter, id, crs) {
      itemCalls.push({ id, crs, rowFilter });
      return id === "1"
        ? '{"type":"Feature","id":1,"geometry":{"type":"Point","coordinates":[1,2]},"properties":{}}'
        : undefined;
    },
    async temporalExtent() {
      return ["2020-01-01", "2024-12-31"];
    },
  };
  return { data, calls, itemCalls };
}

function setup(options: { features?: boolean; maxLimit?: number } = {}) {
  const layers = new Map([ROADS, SECRET, REMOTE].map((l) => [l.slug, l]));
  const snapshot = snapshotOf({
    layersBySlug: layers,
    layersById: new Map([ROADS, SECRET, REMOTE].map((l) => [l.id, l])),
    mapsBySlug: new Map([[MAP.slug, MAP]]),
    mapsById: new Map([[MAP.id, MAP]]),
  });
  const catalog: OgcCatalog = {
    layerBySlug: async (slug) => snapshot.layersBySlug.get(slug),
    current: async () => snapshot,
  };
  const fake = fakeData();
  const app = new Hono();
  app.route(
    "/ogc",
    ogcRoutes({
      catalog,
      tiles: {} as TileService,
      tokens,
      baseUrl: BASE,
      pubBaseUrl: "http://maps.example.test:8080/pub",
      bundledFonts: [],
      ...(options.features === false
        ? {}
        : {
            features: {
              data: fake.data,
              maxLimit: options.maxLimit ?? 10_000,
              extraCrs: [2154],
            },
          }),
    }),
  );
  const get = (path: string, headers: Record<string, string> = {}) =>
    app.request(`/ogc${path}`, { headers });
  return { get, ...fake };
}

interface Link {
  href: string;
  rel: string;
  type?: string;
}
const rel = (links: Link[], r: string) => links.filter((l) => l.rel === r);
// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
const json = async (res: Response): Promise<any> => res.json();

describe("conformance", () => {
  it("declares Features Part 1, 2 and 3 beside the Tiles classes", () => {
    for (const c of [
      "http://www.opengis.net/spec/ogcapi-features-1/1.0/conf/core",
      "http://www.opengis.net/spec/ogcapi-features-1/1.0/conf/geojson",
      "http://www.opengis.net/spec/ogcapi-features-1/1.0/conf/oas30",
      "http://www.opengis.net/spec/ogcapi-features-2/1.0/conf/crs",
      "http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/queryables",
      "http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/queryables-query-parameters",
      "http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/filter",
      "http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/features-filter",
      "http://www.opengis.net/spec/ogcapi-tiles-1/1.0/conf/core",
    ]) {
      expect(CONFORMS_TO).toContain(c);
    }
    expect(CONFORMS_TO.some((c) => c.includes("features-1/1.0/conf/html"))).toBe(false);
  });

  it("declares only the CQL2 classes it serves (D-162)", () => {
    expect(
      CONFORMS_TO.filter((c) => c.includes("/cql2/")).map((c) => c.split("/conf/")[1]),
    ).toEqual([
      "cql2-text",
      "cql2-json",
      "basic-cql2",
      "advanced-comparison-operators",
      "basic-spatial-functions",
      "basic-spatial-functions-plus",
    ]);
  });
});

describe("feature collections", () => {
  it("adds itemType, crs, storageCrs, the temporal extent and items links; tiles links stay", async () => {
    const body = await json(await setup().get("/collections/roads"));
    expect(body).toMatchObject({
      id: "roads",
      dataType: "vector",
      itemType: "feature",
      crs: [CRS84, EPSG(4326), EPSG(3857), EPSG(32748), EPSG(2154)],
      storageCrs: EPSG(32748),
      extent: {
        spatial: { bbox: [[100, -10, 110, 5]], crs: CRS84 },
        temporal: {
          interval: [["2020-01-01", "2024-12-31"]],
          trs: "http://www.opengis.net/def/uom/ISO-8601/0/Gregorian",
        },
      },
    });
    expect(rel(body.links, "items")).toEqual([
      { href: `${BASE}/collections/roads/items`, rel: "items", type: GEOJSON, title: "Features" },
    ]);
    expect(rel(body.links, "http://www.opengis.net/def/rel/ogc/1.0/queryables")[0]).toMatchObject({
      href: `${BASE}/collections/roads/queryables`,
      type: "application/schema+json",
    });
    expect(rel(body.links, "http://www.opengis.net/def/rel/ogc/1.0/tilesets-vector")).toHaveLength(
      1,
    );
  });

  it("leaves the temporal extent out without a time attribute, and remote layers are not collections", async () => {
    const { get } = setup();
    const secret = await json(await get("/collections/secret", { Authorization: "Bearer admin" }));
    expect(secret.itemType).toBe("feature");
    expect(secret.extent.temporal).toBeUndefined();
    // D-091: /ogc neither lists nor serves remote layers.
    expect((await get("/collections/remote")).status).toBe(404);
    const all = await json(await get("/collections"));
    expect(all.collections.map((c: { id: string }) => c.id)).not.toContain("remote");
    expect((await get("/collections/remote/items")).status).toBe(404);
    expect((await get("/collections/remote/queryables")).status).toBe(404);
  });

  it("lists features in /collections too", async () => {
    const body = await json(await setup().get("/collections"));
    const roads = body.collections.find((c: { id: string }) => c.id === "roads");
    expect(roads.itemType).toBe("feature");
  });

  it("offers no features without the data service", async () => {
    const { get } = setup({ features: false });
    const body = await json(await get("/collections/roads"));
    expect(body.itemType).toBeUndefined();
    expect((await get("/collections/roads/items")).status).toBe(404);
  });
});

describe("items", () => {
  it("answers a GeoJSON FeatureCollection built around the service's JSON", async () => {
    const { get, calls } = setup();
    const res = await get("/collections/roads/items");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(GEOJSON);
    expect(res.headers.get("content-crs")).toBe(`<${CRS84}>`);
    expect(res.headers.get("cache-control")).toBe("public, no-cache");
    expect(res.headers.get("vary")).toMatch(/Authorization/);
    const body = await json(res);
    expect(body).toMatchObject({
      type: "FeatureCollection",
      features: JSON.parse(FEATURES),
      numberReturned: 1,
    });
    expect(Number.isNaN(Date.parse(body.timeStamp))).toBe(false);
    expect(body).not.toHaveProperty("numberMatched");
    expect(calls[0]).toMatchObject({
      layer: { slug: "roads" },
      rowFilter: null,
      filters: [],
      limit: 10,
      crs: { srid: 4326, latLon: false },
    });
    expect(rel(body.links, "self")[0]).toMatchObject({
      href: `${BASE}/collections/roads/items`,
      type: GEOJSON,
    });
    expect(rel(body.links, "collection")[0]?.href).toBe(`${BASE}/collections/roads`);
    const next = rel(body.links, "next")[0]?.href ?? "";
    expect(decodeCursor(new URL(next).searchParams.get("cursor") ?? "")).toEqual({
      k: 1,
      d: "next",
    });
    expect(rel(body.links, "prev")).toEqual([]);
  });

  it("clamps limit to the maximum, defaults to 10, and refuses 0 or a non-integer", async () => {
    const { get, calls } = setup({ maxLimit: 500 });
    expect((await get("/collections/roads/items?limit=100000")).status).toBe(200);
    expect(calls.at(-1)?.limit).toBe(500);
    expect((await get("/collections/roads/items?limit=25")).status).toBe(200);
    expect(calls.at(-1)?.limit).toBe(25);
    for (const bad of ["0", "-1", "1.5", "ten", ""]) {
      const res = await get(`/collections/roads/items?limit=${bad}`);
      expect(res.status, bad).toBe(400);
      expect(await json(res)).toMatchObject({ code: "InvalidParameterValue" });
    }
  });

  it("refuses unknown and repeated parameters with the OGC exception shape", async () => {
    const { get } = setup();
    for (const q of ["foo=1", "sortby=name", "limit=1&limit=2", "tags=x", "geom=1", "f=html"]) {
      const res = await get(`/collections/roads/items?${q}`);
      expect(res.status, q).toBe(400);
      const body = await json(res);
      expect(body.code).toBe("InvalidParameterValue");
      expect(typeof body.description).toBe("string");
    }
  });

  it("takes queryable attributes as equality filters, and datetime on the time attribute", async () => {
    const { get, calls } = setup();
    const res = await get(
      "/collections/roads/items?name=Main%20St&toll=true&datetime=2021-01-01/..&f=geojson",
    );
    expect(res.status).toBe(200);
    expect(calls.at(-1)?.filters).toEqual([
      { all: [{ attr: "opened", op: "ge", value: "2021-01-01" }] },
      { attr: "name", op: "eq", value: "Main St" },
      { attr: "toll", op: "eq", value: true },
    ]);
    expect((await get("/collections/roads/items?toll=maybe")).status).toBe(400);
    expect((await get("/collections/roads/items?datetime=yesterday")).status).toBe(400);
    // An attribute named like a reserved parameter is never a filter.
    expect((await get("/collections/roads/items?limit=5")).status).toBe(200);
    expect(calls.at(-1)?.filters).toEqual([]);
  });

  it("takes filter, filter-lang and filter-crs, and keeps them in next (D-162)", async () => {
    const { get, calls } = setup();
    const items = (q: Record<string, string>) =>
      get(`/collections/roads/items?${new URLSearchParams(q)}`);
    const filter = "width > 2 AND S_INTERSECTS(geom, POINT(-5 110))";
    const res = await items({ filter, "filter-crs": EPSG(4326), name: "A" });
    expect(res.status).toBe(200);
    expect(calls.at(-1)?.filters).toEqual([
      {
        all: [
          { op: "compare", attr: "width", operator: "gt", value: "2" },
          {
            op: "meets",
            geometry: { type: "Point", coordinates: [-5, 110] },
            crs: { srid: 4326, latLon: true },
          },
        ],
      },
      { attr: "name", op: "eq", value: "A" },
    ]);
    const next = new URL(rel((await json(res)).links, "next")[0]?.href ?? "");
    expect(next.searchParams.get("filter")).toBe(filter);
    expect(next.searchParams.get("filter-crs")).toBe(EPSG(4326));

    const cql2 = { op: "isNull", args: [{ property: "name" }] };
    const asJson = await items({ filter: JSON.stringify(cql2), "filter-lang": "cql2-json" });
    expect(asJson.status).toBe(200);
    expect(calls.at(-1)?.filters).toEqual([{ attr: "name", op: "is_null" }]);

    // On their own they filter nothing, but are still checked.
    expect((await items({ "filter-lang": "cql2-text", "filter-crs": CRS84 })).status).toBe(200);
    expect(calls.at(-1)?.filters).toEqual([]);
    for (const q of [
      { "filter-lang": "rule" },
      { "filter-lang": "ecql" },
      { "filter-crs": EPSG(27700) },
      { filter: "" },
      { filter: "tags = 'a'" },
      { filter: "S_INTERSECTS(geom, POINT(110 -5))", "filter-crs": EPSG(4326) },
    ]) {
      const bad = await items(q as Record<string, string>);
      expect(bad.status, JSON.stringify(q)).toBe(400);
      expect((await json(bad)).code).toBe("InvalidParameterValue");
    }
    expect((await get("/collections/roads/items?filter=TRUE&filter=TRUE")).status).toBe(400);
  });

  it("accepts crs and bbox-crs from the collection's list, and refuses others", async () => {
    const { get, calls } = setup();
    const res = await get(
      `/collections/roads/items?crs=${encodeURIComponent(EPSG(3857))}&bbox=1,2,3,4&bbox-crs=${encodeURIComponent(EPSG(4326))}`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-crs")).toBe(`<${EPSG(3857)}>`);
    expect(calls.at(-1)).toMatchObject({
      crs: { srid: 3857, latLon: false },
      bbox: { box: [1, 2, 3, 4], crs: { srid: 4326, latLon: true } },
    });
    // The safe CURIE names the same CRS; the header gives the listed URI.
    const curie = await get("/collections/roads/items?crs=%5BEPSG%3A2154%5D");
    expect(curie.status).toBe(200);
    expect(curie.headers.get("content-crs")).toBe(`<${EPSG(2154)}>`);
    for (const q of [
      `crs=${encodeURIComponent(EPSG(27700))}`,
      "crs=nonsense",
      `bbox=1,2,3,4&bbox-crs=${encodeURIComponent(EPSG(27700))}`,
    ]) {
      expect((await get(`/collections/roads/items?${q}`)).status, q).toBe(400);
    }
  });

  it("reads bbox as 4 or 6 numbers; antimeridian boxes pass, bad ones are 400", async () => {
    const { get, calls } = setup();
    expect((await get("/collections/roads/items?bbox=170,-10,-170,10")).status).toBe(200);
    expect(calls.at(-1)?.bbox?.box).toEqual([170, -10, -170, 10]);
    expect((await get("/collections/roads/items?bbox=1,2,0,3,4,100")).status).toBe(200);
    expect(calls.at(-1)?.bbox?.box).toEqual([1, 2, 3, 4]);
    // Past a pole is clamped to it; a box wholly beyond one is refused.
    expect((await get("/collections/roads/items?bbox=0,-91,1,0")).status).toBe(200);
    expect(calls.at(-1)?.bbox?.box).toEqual([0, -90, 1, 0]);
    for (const bad of ["1,2,3", "1,2,3,4,5", "a,b,c,d", "0,10,1,5", "0,91,1,95"]) {
      expect((await get(`/collections/roads/items?bbox=${bad}`)).status, bad).toBe(400);
    }
  });

  it("refuses a malformed cursor and passes a good one", async () => {
    const { get, calls } = setup();
    expect((await get("/collections/roads/items?cursor=!!")).status).toBe(400);
    const cursor = encodeCursor({ k: 5, d: "next" });
    const res = await get(`/collections/roads/items?cursor=${cursor}`);
    expect(res.status).toBe(200);
    expect(calls.at(-1)?.cursor).toEqual({ k: 5, d: "next" });
    const body = await json(res);
    expect(rel(body.links, "prev")).toHaveLength(1);
  });

  it("keeps the request's parameters and query credentials in links, never a header credential", async () => {
    const { get } = setup();
    const viaQuery = await json(
      await get("/collections/secret/items?limit=2&token=admin-q&name=A&map=city"),
    );
    const next = new URL(rel(viaQuery.links, "next")[0]?.href ?? "");
    expect(next.origin + next.pathname).toBe(`${BASE}/collections/secret/items`);
    expect(next.searchParams.get("limit")).toBe("2");
    expect(next.searchParams.get("name")).toBe("A");
    expect(next.searchParams.get("token")).toBe("admin-q");
    expect(next.searchParams.get("map")).toBe("city");
    expect(rel(viaQuery.links, "collection")[0]?.href).toBe(
      `${BASE}/collections/secret?map=city&token=admin-q`,
    );

    const viaHeader = await get("/collections/secret/items?limit=2", {
      Authorization: "Bearer admin-header",
    });
    expect(viaHeader.status).toBe(200);
    expect(viaHeader.headers.get("cache-control")).toBe("private, no-cache");
    const text = await viaHeader.text();
    expect(text).not.toContain("admin-header");
  });

  it("reads a private layer through a public map, and 404s without access", async () => {
    const { get } = setup();
    expect((await get("/collections/secret/items")).status).toBe(404);
    expect((await get("/collections/secret/items", { Authorization: "Bearer user" })).status).toBe(
      404,
    );
    const viaMap = await get("/collections/secret/items?map=city");
    expect(viaMap.status).toBe(200);
    expect(viaMap.headers.get("cache-control")).toBe("public, no-cache");
    expect((await get("/collections/nope/items")).status).toBe(404);
    expect((await get("/collections/roads/items", { Authorization: "Bearer bad" })).status).toBe(
      401,
    );
  });

  it("answers 304 to a matching If-None-Match: the ETag ignores timeStamp", async () => {
    const { get } = setup();
    const first = await get("/collections/roads/items");
    const etag = first.headers.get("etag") ?? "";
    expect(etag).toMatch(/^W\/"/);
    const again = await get("/collections/roads/items");
    expect(again.headers.get("etag")).toBe(etag);
    const cached = await get("/collections/roads/items", { "If-None-Match": etag });
    expect(cached.status).toBe(304);
    expect(cached.headers.get("content-crs")).toBe(`<${CRS84}>`);
    const other = await get("/collections/roads/items?limit=3", { "If-None-Match": etag });
    expect(other.status).toBe(200);
  });
});

describe("one item", () => {
  it("answers a Feature with self and collection links", async () => {
    const { get, itemCalls } = setup();
    const res = await get(`/collections/roads/items/1?crs=${encodeURIComponent(EPSG(4326))}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(GEOJSON);
    expect(res.headers.get("content-crs")).toBe(`<${EPSG(4326)}>`);
    const body = await json(res);
    expect(body).toMatchObject({ type: "Feature", id: 1, geometry: { type: "Point" } });
    expect(rel(body.links, "self")[0]?.href).toBe(
      `${BASE}/collections/roads/items/1?crs=${encodeURIComponent(EPSG(4326))}`,
    );
    expect(rel(body.links, "collection")[0]?.href).toBe(`${BASE}/collections/roads`);
    expect(itemCalls.at(-1)).toMatchObject({ id: "1", crs: { srid: 4326, latLon: true } });
  });

  it("answers 404 for a missing feature, 400 for unknown parameters or a bad crs", async () => {
    const { get } = setup();
    expect((await get("/collections/roads/items/2")).status).toBe(404);
    expect((await get("/collections/roads/items/1?limit=1")).status).toBe(400);
    expect((await get("/collections/roads/items/1?crs=nope")).status).toBe(400);
  });
});

describe("queryables", () => {
  it("is a JSON Schema of the queryable attributes and the geometry", async () => {
    const res = await setup().get("/collections/roads/queryables");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/schema+json");
    const body = await json(res);
    expect(body).toEqual({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: `${BASE}/collections/roads/queryables`,
      type: "object",
      title: "Roads",
      properties: {
        id: { title: "id", type: "integer" },
        name: { title: "name", type: "string" },
        width: { title: "width", type: "number" },
        toll: { title: "toll", type: "boolean" },
        opened: { title: "opened", type: "string", format: "date" },
        seen: { title: "seen", type: "string", format: "date-time" },
        ref: { title: "ref", type: "string", format: "uuid" },
        geom: {
          title: "geom",
          format: "geometry-multilinestring",
          "x-ogc-role": "primary-geometry",
        },
      },
      additionalProperties: false,
    });
  });

  it("has the labels and descriptions of the field settings (D-158)", () => {
    const doc = queryables(BASE, {
      ...ROADS,
      fields: [
        { name: "width", label: "Width (m)", description: "Kerb to kerb" },
        { name: "name", description: "Official name" },
        { name: "gone", label: "Gone" },
      ],
    });
    expect(doc.properties).toMatchObject({
      width: { title: "Width (m)", description: "Kerb to kerb", type: "number" },
      name: { title: "name", description: "Official name", type: "string" },
      toll: { title: "toll", type: "boolean" },
    });
    expect(doc.properties).not.toHaveProperty("gone");
  });

  it("refuses unknown parameters", async () => {
    expect((await setup().get("/collections/roads/queryables?x=1")).status).toBe(400);
  });
});
