import { describe, expect, it } from "vitest";
import { loadBundledGlyphs } from "../assets/glyphs.js";
import type { CachedLayer, CachedMap } from "../catalog/cache.js";
import type { FeatureQuery } from "../data/query.js";
import { searchMap } from "../data/search.js";
import type { ItemsPage } from "../data/service.js";
import { type Geocoder, GeocoderError } from "../geocode/geocoder.js";
import { fixedWindowLimiter } from "../net/rate-limit.js";
import { snapshotOf } from "../testing/catalog.js";
import { glyphsDir, objectStore } from "../testing/pub.js";
import { createTileTokenService } from "../tiles/token.js";
import { pubRoutes } from "./pub.js";

const tokens = createTileTokenService({ secret: "t".repeat(40), ttlSeconds: 300 });
const glyphs = loadBundledGlyphs(glyphsDir(["Noto Sans Regular"]));

const layer = (
  slug: string,
  visibility: "public" | "private",
  searchAttributes: string[],
): CachedLayer =>
  ({
    id: `id-${slug}`,
    slug,
    kind: "vector",
    sourceType: "postgis_table",
    sourceSchema: "public",
    sourceTable: slug,
    geometryColumn: "geom",
    srid: 4326,
    mode: "live",
    title: slug.toUpperCase(),
    visibility,
    geometryType: "Point",
    minZoom: 0,
    maxZoom: 22,
    extent: [10, 50, 11, 51],
    attribution: null,
    attributes: [
      { name: "name", type: "text" },
      { name: "code", type: "character varying(10)" },
      { name: "n", type: "integer" },
    ],
    searchAttributes,
    fields: [],
    popupTitle: null,
  }) as unknown as CachedLayer;

const parks = layer("parks", "public", ["code", "name"]);
const secret = layer("secret", "private", ["name"]);
const plain = layer("plain", "public", []);
const DOT = { layers: [{ id: "dot", type: "circle", paint: {} }] };

const map = (over: Partial<CachedMap> = {}): CachedMap => ({
  id: "map-1",
  slug: "city",
  title: "City",
  description: null,
  basemapId: null,
  noBasemap: true,
  visibility: "public",
  view: null,
  ownerId: null,
  openedLayerIds: new Set([parks.id, secret.id, plain.id]),
  teams: new Map(),
  layers: [parks, secret, plain].map((l) => ({
    layerId: l.id,
    styleId: null,
    visible: true,
    opacity: 1,
  })),
  ...over,
});

const RULE = { attr: "n", op: "lt", value: 10 } as const;

function app(
  options: { maps?: CachedMap[]; geocoder?: Geocoder; limit?: number; data?: boolean } = {},
) {
  const layers = [parks, secret, plain];
  const maps = options.maps ?? [map()];
  const snapshot = snapshotOf({
    layersById: new Map(layers.map((l) => [l.id, l])),
    layersBySlug: new Map(layers.map((l) => [l.slug, l])),
    defaultStyles: new Map(layers.map((l) => [l.id, DOT])),
    mapsById: new Map(maps.map((m) => [m.id, m])),
    mapsBySlug: new Map(maps.map((m) => [m.slug, m])),
    permissionsByTeam: new Map([
      [
        "t1",
        new Map([
          [secret.id, { id: "p", rowFilter: RULE, export: false, write: false, manage: false }],
        ]),
      ],
    ]),
  });
  const queries: FeatureQuery[] = [];
  const data = {
    async items(q: FeatureQuery): Promise<ItemsPage> {
      queries.push(q);
      return {
        rows: [
          {
            id: 7,
            properties: { name: `North ${q.layer.slug}`, code: "AB-1", n: 3 },
            geometryType: "Point",
            bbox: [10, 50, 10, 50],
            etag: "e",
            editable: false,
          },
        ],
      };
    },
  };
  const routes = pubRoutes({
    catalog: { listening: true, current: async () => snapshot },
    tokens,
    basemapStyles: { get: async () => undefined },
    ogcBaseUrl: "http://maps.example/ogc",
    pubBaseUrl: "http://maps.example/pub",
    glyphs,
    storage: objectStore(new Map()),
    search: {
      ...(options.data === false ? {} : { data }),
      geocoder: options.geocoder,
      limits: {
        features: fixedWindowLimiter({ limit: options.limit ?? 100, windowMs: 60_000 }),
        places: fixedWindowLimiter({ limit: options.limit ?? 100, windowMs: 60_000 }),
      },
      clientAddress: () => "198.51.100.7",
    },
  });
  return { routes, queries };
}

const user = async () => (await tokens.issue({ sub: "u1", teams: ["t1"], admin: false })).token;

describe("a closed layer in a map's style (D-170, D-174, D-175)", () => {
  it("leaves no trace of its group or its filter", async () => {
    const [first, second] = map().layers;
    if (!first || !second) throw new Error("The map has no layers.");
    const { routes } = app({
      maps: [
        map({
          openedLayerIds: new Set(),
          groups: [
            { id: "g-secret", title: "Hush", folded: false },
            { id: "g-parks", title: "Green", folded: true },
          ],
          layers: [
            { ...first, groupId: "g-parks" },
            {
              ...second,
              groupId: "g-secret",
              filter: {
                rule: { attr: "name", op: "eq", value: "whisper" },
                expression: ["==", ["get", "name"], "whisper"],
              },
            },
          ],
        }),
      ],
    });
    const anonymous = await (await routes.request("/maps/city/style.json")).text();
    expect(JSON.parse(anonymous).metadata["karta:groups"]).toEqual([
      { id: "g-parks", title: "Green", folded: true },
    ]);
    for (const word of ["Hush", "g-secret", "whisper"]) expect(anonymous).not.toContain(word);
    const token = (await tokens.issue({ sub: "a", teams: [], admin: true })).token;
    const admin = await (await routes.request(`/maps/city/style.json?token=${token}`)).text();
    for (const word of ["Hush", "g-secret", "whisper"]) expect(admin).toContain(word);
  });
});

describe("GET /pub/maps/:slug/search (D-134)", () => {
  it("finds only what the map shows of a layer (D-175)", async () => {
    const shown = { attr: "n", op: "gt", value: 2 } as const;
    const filtered = map();
    const [first, second] = filtered.layers;
    if (!first || !second) throw new Error("The map has no layers.");
    const { routes, queries } = app({
      maps: [
        map({
          layers: [
            { ...first, filter: { rule: shown, expression: ["literal", true] } },
            // Its filter names an attribute that is gone: the map shows nothing of it.
            { ...second, filter: "invalid" },
          ],
        }),
      ],
    });
    expect((await routes.request("/maps/city/search?q=north")).status).toBe(200);
    expect(queries.map((q) => q.layer.slug)).toEqual(["parks"]);
    expect(queries[0]?.filters).toHaveLength(2);
    expect(queries[0]?.filters?.[1]).toEqual(shown);
    const style = (await (await routes.request("/maps/city/style.json")).json()) as {
      metadata: Record<string, unknown>;
    };
    expect(style.metadata).toMatchObject({
      "karta:search": { features: true },
      "karta:layers": [
        { slug: "parks", searchable: true, filtered: true },
        { slug: "secret", searchable: false, filtered: true },
      ],
    });
  });

  it("searches a public map's searchable layers, private ones through it (D-071)", async () => {
    const { routes, queries } = app();
    const res = await routes.request("/maps/city/search?q=%20north%20");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toEqual({
      results: [
        {
          layerId: "id-parks",
          layerSlug: "parks",
          layerTitle: "PARKS",
          featureId: 7,
          attribute: "name",
          value: "North parks",
          bbox: [10, 50, 10, 50],
        },
        {
          layerId: "id-secret",
          layerSlug: "secret",
          layerTitle: "SECRET",
          featureId: 7,
          attribute: "name",
          value: "North secret",
          bbox: [10, 50, 10, 50],
        },
      ],
    });
    // Not the layer without searchable attributes; the public map reads the private one whole.
    expect(queries.map((q) => [q.layer.slug, q.rowFilter])).toEqual([
      ["parks", null],
      ["secret", null],
    ]);
    expect(queries[0]).toMatchObject({
      rowFilter: null,
      limit: 5,
      filters: [
        {
          any: [
            { attr: "code", op: "contains", value: "north" },
            { attr: "name", op: "contains", value: "north" },
          ],
        },
      ],
    });
  });

  it("reads a private map's layer as the reader's teams do, row rule included", async () => {
    const { routes, queries } = app({ maps: [map({ visibility: "private", ownerId: "u1" })] });
    const res = await routes.request(`/maps/city/search?q=ab-&token=${await user()}`);
    expect(res.status).toBe(200);
    const { results } = (await res.json()) as {
      results: { layerSlug: string; attribute: string }[];
    };
    expect(results.map((r) => [r.layerSlug, r.attribute])).toEqual([
      ["parks", "code"],
      ["secret", "name"],
    ]);
    expect(queries.find((q) => q.layer.slug === "secret")?.rowFilter).toEqual(RULE);
  });

  it("answers 404 for a map the caller can't read, and 400 for a bad q", async () => {
    const { routes } = app({ maps: [map({ visibility: "private" })] });
    expect((await routes.request("/maps/city/search?q=north")).status).toBe(404);
    expect((await routes.request("/maps/nowhere/search?q=north")).status).toBe(404);
    const open = app().routes;
    for (const q of ["", "a", "x".repeat(101)]) {
      const res = await open.request(`/maps/city/search?q=${q}`);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_query");
    }
  });

  it("limits searches per client address", async () => {
    const { routes } = app({ limit: 1 });
    expect((await routes.request("/maps/city/search?q=north")).status).toBe(200);
    const again = await routes.request("/maps/city/search?q=north");
    expect(again.status).toBe(429);
    expect(again.headers.get("retry-after")).toMatch(/^\d+$/);
  });

  it("says in the map style what the search box offers", async () => {
    const style = async (routes: ReturnType<typeof pubRoutes>) =>
      (await (await routes.request("/maps/city/style.json")).json()) as {
        metadata: Record<string, unknown>;
      };
    const on = await style(app().routes);
    expect(on.metadata["karta:search"]).toEqual({ features: true, places: false });
    expect(
      (on.metadata["karta:layers"] as { slug: string; searchable: boolean }[]).map((l) => [
        l.slug,
        l.searchable,
      ]),
    ).toEqual([
      ["parks", true],
      ["secret", true],
      ["plain", false],
    ]);
    const off = await style(app({ data: false, geocoder: { search: async () => [] } }).routes);
    expect(off.metadata["karta:search"]).toEqual({ features: false, places: true });
  });
});

describe("GET /pub/geocode (D-135)", () => {
  it("is 404 without a geocoder", async () => {
    const res = await app().routes.request("/geocode?q=berlin");
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toBe("geocoder_off");
  });

  it("answers the geocoder's places in the reader's language", async () => {
    const asked: [string, string][] = [];
    const geocoder: Geocoder = {
      async search(q, lang) {
        asked.push([q, lang]);
        return [{ label: "Berlin, Germany", point: [13.4, 52.5], bbox: null }];
      },
    };
    const res = await app({ geocoder }).routes.request("/geocode?q=Berlin", {
      headers: { "Accept-Language": "de-DE,de;q=0.9,en;q=0.5" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      places: [{ label: "Berlin, Germany", point: [13.4, 52.5], bbox: null }],
    });
    expect(asked).toEqual([["Berlin", "de"]]);
    expect(res.headers.get("cache-control")).toBe("public, max-age=600");
  });

  it("answers 502 when the geocoder fails", async () => {
    const geocoder: Geocoder = {
      search: async () => {
        throw new GeocoderError("down");
      },
    };
    const res = await app({ geocoder }).routes.request("/geocode?q=Berlin");
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe("geocoder_failed");
  });
});

describe("a search of many layers (D-223)", () => {
  it("reads two of them at a time, and answers in the map's order", async () => {
    const layers = Array.from({ length: 7 }, (_, i) => layer(`l${i}`, "public", ["name"]));
    let running = 0;
    let most = 0;
    const data = {
      async items(q: FeatureQuery): Promise<ItemsPage> {
        most = Math.max(most, ++running);
        await new Promise((resolve) => setTimeout(resolve, 2));
        running--;
        const properties = { name: `North ${q.layer.slug}` };
        return {
          rows: [{ id: 1, properties, geometryType: null, bbox: null, etag: "e", editable: false }],
        };
      },
    };
    const found = await searchMap(
      data,
      { kind: "anonymous" },
      map({
        layers: layers.map((l) => ({ layerId: l.id, styleId: null, visible: true, opacity: 1 })),
      }),
      snapshotOf({ layersById: new Map(layers.map((l) => [l.id, l])) }),
      "north",
    );
    expect(most).toBe(2);
    expect(found.map((f) => f.layerSlug)).toEqual(layers.map((l) => l.slug));
  });
});
