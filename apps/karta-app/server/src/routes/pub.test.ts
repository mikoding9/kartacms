import type { StyleSpecification } from "@maplibre/maplibre-gl-style-spec";
import { describe, expect, it } from "vitest";
import { loadBundledGlyphs } from "../assets/glyphs.js";
import type { CachedLayer, CachedMap, CatalogSnapshot } from "../catalog/cache.js";
import type { Basemap } from "../styles/types.js";
import { snapshotOf } from "../testing/catalog.js";
import { type FakeObjects, glyphsDir, objectStore } from "../testing/pub.js";
import { createTileTokenService } from "../tiles/token.js";
import { pubRoutes } from "./pub.js";

const OGC = "http://maps.example/ogc";
const PUB = "http://maps.example/pub";
const tokens = createTileTokenService({ secret: "t".repeat(40), ttlSeconds: 300 });
const glyphs = loadBundledGlyphs(glyphsDir(["Noto Sans Regular", "Noto Sans Bold"]));

const layer = (slug: string, visibility: "public" | "private"): CachedLayer =>
  ({
    id: `id-${slug}`,
    slug,
    kind: "vector",
    title: slug.toUpperCase(),
    visibility,
    geometryType: "Point",
    minZoom: 0,
    maxZoom: 22,
    extent: [10, 50, 11, 51],
    attribution: null,
    geometryColumn: "geom",
    attributes: [],
    fields: [],
    popupTitle: null,
  }) as Partial<CachedLayer> as CachedLayer;

const liberty: Basemap = {
  id: "b-liberty",
  name: "Liberty",
  type: "vector_style",
  url: "https://tiles.example/styles/liberty",
  attribution: null,
  isDefault: true,
};
const osm: Basemap = {
  id: "b-raster",
  name: "Raster",
  type: "raster_tiles",
  url: "https://tile.example/{z}/{x}/{y}.png",
  attribution: "© example",
  isDefault: false,
};

const remoteStyle = {
  version: 8,
  glyphs: "https://tiles.example/fonts/{fontstack}/{range}.pbf",
  sources: { base: { type: "vector", url: "https://tiles.example/planet" } },
  layers: [{ id: "background", type: "background", paint: { "background-color": "#fff" } }],
} as StyleSpecification;

const DOT = { layers: [{ id: "dot", type: "circle", paint: { "circle-color": "#f00" } }] };
const LABELS = {
  layers: [
    {
      id: "label",
      type: "symbol",
      layout: { "text-field": ["get", "name"], "text-font": ["Noto Sans Regular"] },
    },
  ],
};

function app(
  options: { basemapUp?: boolean; snapshot?: Partial<CatalogSnapshot>; storage?: FakeObjects } = {},
) {
  const layers = [layer("parks", "public"), layer("secret", "private")];
  const snapshot: CatalogSnapshot = snapshotOf({
    layersById: new Map(layers.map((l) => [l.id, l])),
    layersBySlug: new Map(layers.map((l) => [l.slug, l])),
    defaultStyles: new Map([["id-parks", DOT]]),
    stylesByLayer: new Map([
      [
        "id-parks",
        [
          { id: "s-dot", name: "Dots", spec: DOT },
          { id: "s-label", name: "Labels", spec: LABELS },
        ],
      ],
    ]),
    basemaps: [liberty, osm],
    ...options.snapshot,
  });
  const fetched: string[] = [];
  const routes = pubRoutes({
    catalog: { listening: true, current: async () => snapshot },
    tokens,
    basemapStyles: {
      get: async (url) => {
        fetched.push(url);
        return options.basemapUp === false
          ? undefined
          : { style: structuredClone(remoteStyle), styleUrl: url };
      },
    },
    ogcBaseUrl: OGC,
    pubBaseUrl: PUB,
    glyphs,
    storage: objectStore(options.storage ?? new Map()),
  });
  return { routes, fetched };
}

const getStyle = async (routes: ReturnType<typeof pubRoutes>, path: string, init?: RequestInit) => {
  const res = await routes.request(path, init);
  return { res, style: res.ok ? ((await res.json()) as StyleSpecification) : undefined };
};

describe("/pub/layers/:slug/style.json", () => {
  it("puts the layer's default style over the default basemap", async () => {
    const { routes, fetched } = app();
    const { res, style } = await getStyle(routes, "/layers/parks/style.json");
    expect(res.status).toBe(200);
    expect(fetched).toEqual([liberty.url]);
    expect(style?.layers.map((l) => l.id)).toEqual(["background", "karta:parks:dot"]);
    expect(style?.sources["karta:parks"]).toMatchObject({
      type: "vector",
      tiles: [`${OGC}/collections/parks/tiles/WebMercatorQuad/{z}/{y}/{x}`],
    });
    expect(style?.glyphs).toBe(remoteStyle.glyphs);
    expect(res.headers.get("cache-control")).toBe("public, no-cache");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("uses another basemap on request, or none", async () => {
    const { routes, fetched } = app();
    const raster = await getStyle(routes, `/layers/parks/style.json?basemap=${osm.id}`);
    expect(raster.style?.layers[0]).toMatchObject({ type: "raster" });
    const none = await getStyle(routes, "/layers/parks/style.json?basemap=none");
    expect(none.style?.layers.map((l) => l.id)).toEqual(["karta:parks:dot"]);
    expect(fetched).toEqual([]);
    const unknownBasemap = await routes.request("/layers/parks/style.json?basemap=nope");
    expect(unknownBasemap.status).toBe(422);
    expect(await unknownBasemap.json()).toEqual({
      error: "basemap_not_found",
      message: "No basemap with id nope.",
    });
  });

  it("still serves the layer when the basemap cannot be fetched", async () => {
    const { routes } = app({ basemapUp: false });
    const { res, style } = await getStyle(routes, "/layers/parks/style.json");
    expect(res.status).toBe(200);
    expect(style?.layers.map((l) => l.id)).toEqual(["karta:parks:dot"]);
    expect(style?.metadata).toMatchObject({ "karta:basemapStatus": "unavailable" });
  });

  it("falls back to the starting style when a layer has no valid default", async () => {
    const { routes } = app();
    const token = (await tokens.issue({ sub: "u", teams: ["t"], admin: true })).token;
    const { style } = await getStyle(
      routes,
      `/layers/secret/style.json?basemap=none&token=${token}`,
    );
    expect(style?.layers.map((l) => l.type)).toEqual(["circle"]);
  });

  it("hides private layers: 404 without access, 401 for a bad token", async () => {
    const { routes } = app();
    const hidden = await routes.request("/layers/secret/style.json");
    const missing = await routes.request("/layers/missing/style.json");
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    // Unreadable and unknown answer the same code (D-111).
    expect(await hidden.json()).toMatchObject({ error: "layer_not_found" });
    expect(await missing.json()).toMatchObject({ error: "layer_not_found" });
    const editor = (await tokens.issue({ sub: "u", teams: ["t"], admin: false })).token;
    expect((await routes.request(`/layers/secret/style.json?token=${editor}`)).status).toBe(404);
    const bad = await routes.request("/layers/parks/style.json?token=nope");
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toContain("invalid_token");
    expect(await bad.json()).toEqual({
      error: "invalid_token",
      message: "The token is not valid; send none for public data.",
    });
  });

  it("carries a query token into the tile URL, but never a header token", async () => {
    const { routes } = app();
    const token = (await tokens.issue({ sub: "u", teams: ["t"], admin: true })).token;
    const viaQuery = await getStyle(routes, `/layers/secret/style.json?token=${token}`);
    expect(viaQuery.style?.sources["karta:secret"]).toMatchObject({
      tiles: [`${OGC}/collections/secret/tiles/WebMercatorQuad/{z}/{y}/{x}?token=${token}`],
    });
    expect(viaQuery.res.headers.get("cache-control")).toBe("private, no-cache");
    expect(viaQuery.res.headers.get("vary")).toBe("Authorization");
    const viaHeader = await getStyle(routes, "/layers/secret/style.json", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(JSON.stringify(viaHeader.style)).not.toContain(token);
  });
});

describe("/pub/layers/:slug/style.json: styles, sprites and glyphs (M3)", () => {
  const sets = {
    spriteSets: [
      { id: "set-1", slug: "default", revision: 4, storagePrefix: "sprites/set-1/builds/b4/" },
    ],
    fonts: [
      {
        id: "f",
        name: "Open Sans Semibold",
        sourceKey: "fonts/f/source.ttf",
        storagePrefix: "fonts/f1/builds/x",
      },
    ],
  };

  it("picks a style with ?style=, and 422s for one the layer does not have", async () => {
    const { routes } = app();
    const { style } = await getStyle(routes, "/layers/parks/style.json?style=s-label&basemap=none");
    expect(style?.layers.map((l) => l.id)).toEqual(["karta:parks:label"]);
    const unknown = await routes.request("/layers/parks/style.json?style=nope");
    expect(unknown.status).toBe(422);
    expect(await unknown.json()).toEqual({
      error: "style_not_found",
      message: "The layer has no style with id nope.",
    });
  });

  it("adds our sprites and glyphs, and lists the fonts kartaCMS serves", async () => {
    const { routes } = app({ snapshot: sets });
    const { style } = await getStyle(routes, "/layers/parks/style.json?basemap=none");
    expect(style?.sprite).toEqual([
      { id: "karta-default", url: `${PUB}/sprites/default/4/sprite` },
    ]);
    expect(style?.glyphs).toBe(`${PUB}/fonts/{fontstack}/{range}.pbf`);
    expect(style?.metadata).toMatchObject({
      "karta:fonts": ["Noto Sans Bold", "Noto Sans Regular", "Open Sans Semibold"],
    });
    // A vector basemap keeps its glyphs (D-028).
    const vector = await getStyle(routes, "/layers/parks/style.json");
    expect(vector.style?.glyphs).toBe(remoteStyle.glyphs);
  });

  it("answers with an ETag, and 304 when it still matches", async () => {
    const { routes } = app();
    const first = await routes.request("/layers/parks/style.json?basemap=none");
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^"[\w-]+"$/);
    const again = await routes.request("/layers/parks/style.json?basemap=none", {
      headers: { "If-None-Match": etag ?? "" },
    });
    expect(again.status).toBe(304);
    const other = await routes.request("/layers/parks/style.json?basemap=none&style=s-label");
    expect(other.headers.get("etag")).not.toBe(etag);
  });
});

describe("legend settings in karta:layers (D-161)", () => {
  const withLegend = (spec: typeof DOT | typeof LABELS, legend: unknown) => ({
    ...spec,
    metadata: { "karta:editor": { kind: "simple" }, "karta:legend": legend },
  });
  const dots = withLegend(DOT, { title: "Dots", labels: { "layer:dot": "Park" } });
  const labels = withLegend(LABELS, { hidden: true });
  const broken = withLegend(DOT, { title: 3 });
  const secret = withLegend(DOT, { title: "Secret" });
  const mapLayer = (layerId: string, styleId: string | null) => ({
    layerId,
    styleId,
    visible: true,
    opacity: 1,
  });
  const open = {
    id: "map-1",
    slug: "open",
    title: "Open",
    description: null,
    basemapId: null,
    noBasemap: true,
    visibility: "private",
    view: null,
    ownerId: "owner",
    openedLayerIds: new Set(),
    teams: new Map(),
    layers: [mapLayer("id-parks", "s-label"), mapLayer("id-secret", null)],
  } as CachedMap;
  const byDefault = { ...open, id: "map-2", slug: "plain", layers: [mapLayer("id-parks", null)] };
  const { routes } = app({
    snapshot: {
      defaultStyles: new Map([
        ["id-parks", dots],
        ["id-secret", secret],
      ]),
      stylesByLayer: new Map([
        [
          "id-parks",
          [
            { id: "s-dot", name: "Dots", spec: dots },
            { id: "s-label", name: "Labels", spec: labels },
            { id: "s-plain", name: "Plain", spec: DOT },
            { id: "s-broken", name: "Broken", spec: broken },
          ],
        ],
      ]),
      mapsById: new Map([open, byDefault].map((m) => [m.id, m])),
      mapsBySlug: new Map([open, byDefault].map((m) => [m.slug, m])),
    },
  });
  const entries = async (path: string) => {
    const { style } = await getStyle(routes, path);
    const metadata = style?.metadata as
      | { "karta:layers": { slug: string; legend: unknown }[] }
      | undefined;
    return metadata?.["karta:layers"] ?? [];
  };
  const token = async (sub: string, admin: boolean) =>
    (await tokens.issue({ sub, teams: ["t"], admin })).token;

  it("gives a single layer's style one entry, with the legend of the style drawn", async () => {
    expect(await entries("/layers/parks/style.json?basemap=none")).toEqual([
      {
        group: null,
        layerId: "id-parks",
        slug: "parks",
        title: "PARKS",
        styleLayerIds: ["karta:parks:dot"],
        visible: true,
        opacity: 1,
        searchable: false,
        popupTitle: null,
        fields: [],
        legend: { title: "Dots", labels: { "layer:dot": "Park" } },
      },
    ]);
    const chosen = async (id: string) =>
      (await entries(`/layers/parks/style.json?basemap=none&style=${id}`))[0]?.legend;
    expect(await chosen("s-label")).toEqual({ hidden: true });
    expect(await chosen("s-plain")).toBeNull();
    expect(await chosen("s-broken")).toBeNull();
  });

  it("uses the style each map chose, else the layer's default", async () => {
    const admin = await token("u", true);
    const legends = async (slug: string) =>
      (await entries(`/maps/${slug}/style.json?token=${admin}`)).map((l) => [l.slug, l.legend]);
    expect(await legends("open")).toEqual([
      ["parks", { hidden: true }],
      ["secret", { title: "Secret" }],
    ]);
    expect(await legends("plain")).toEqual([
      ["parks", { title: "Dots", labels: { "layer:dot": "Park" } }],
    ]);
  });

  it("leaves out the legend of a layer the caller cannot read", async () => {
    expect((await routes.request("/layers/secret/style.json")).status).toBe(404);
    // The map's owner reads the map, but not another's private layer (D-085).
    const res = await routes.request(`/maps/open/style.json?token=${await token("owner", false)}`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"slug":"parks"');
    expect(text).not.toContain("Secret");
  });
});

describe("/pub/sprites (D-063, D-065)", () => {
  const snapshot = {
    spriteSets: [
      { id: "set-1", slug: "default", revision: 4, storagePrefix: "sprites/set-1/builds/b4/" },
      { id: "set-2", slug: "parks", revision: 1, storagePrefix: "sprites/set-2/builds/b1" },
    ],
  };
  const storage = new Map([
    ["sprites/set-1/builds/b4/sprite.json", '{"bench":{}}'],
    ["sprites/set-1/builds/b4/sprite@2x.png", "PNG2x"],
    ["sprites/set-2/builds/b1/sprite.png", "PNG"],
  ]);

  it("streams the current build as immutable", async () => {
    const { routes } = app({ snapshot, storage });
    const res = await routes.request("/sprites/default/4/sprite.json");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"bench":{}}');
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("etag")).toBe('"etag-sprites/set-1/builds/b4/sprite.json"');
    const png = await routes.request("/sprites/default/4/sprite@2x.png");
    expect(png.headers.get("content-type")).toBe("image/png");
    expect(await png.text()).toBe("PNG2x");
    // A stored prefix without a trailing slash works the same.
    expect(await (await routes.request("/sprites/parks/1/sprite.png")).text()).toBe("PNG");
  });

  it("serves the current build for a stale revision, revalidated", async () => {
    const { routes } = app({ snapshot, storage });
    const res = await routes.request("/sprites/default/2/sprite.json");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"bench":{}}');
    expect(res.headers.get("cache-control")).toBe("no-cache");
  });

  it("404s for an unknown set, a set with no build, other files and bad revisions", async () => {
    const { routes } = app({ snapshot, storage });
    for (const path of [
      "/sprites/nope/1/sprite.json",
      "/sprites/default/4/sprite.svg",
      "/sprites/default/4/../sprite.json",
      "/sprites/default/x/sprite.json",
      "/sprites/default/4/sprite.png", // missing in storage
    ]) {
      const res = await routes.request(path);
      expect(res.status, path).toBe(404);
      // A dot segment is resolved away: no route of this group matches it.
      if (path.includes("..")) continue;
      expect(await res.json(), path).toMatchObject({
        error: path.startsWith("/sprites/nope/") ? "sprite_set_not_found" : "sprite_not_found",
        message: expect.any(String),
      });
    }
  });

  it("answers 304 to a matching If-None-Match", async () => {
    const { routes } = app({ snapshot, storage });
    const res = await routes.request("/sprites/default/4/sprite.json", {
      headers: { "If-None-Match": '"etag-sprites/set-1/builds/b4/sprite.json"' },
    });
    expect(res.status).toBe(304);
  });
});

describe("/pub/fonts (D-064, D-065)", () => {
  const snapshot = {
    fonts: [
      {
        id: "f1",
        name: "Open Sans Semibold",
        sourceKey: "fonts/f1/source.ttf",
        storagePrefix: "fonts/f1/builds/x/",
      },
    ],
  };
  const storage = new Map([["fonts/f1/builds/x/0-255.pbf", "uploaded/0-255"]]);
  const get = async (path: string) => {
    const { routes } = app({ snapshot, storage });
    const res = await routes.request(path);
    return { res, text: res.status === 200 ? await res.text() : undefined };
  };

  it("serves a bundled font from disk, cached for a day", async () => {
    const { res, text } = await get("/fonts/Noto%20Sans%20Regular/0-255.pbf");
    expect(res.status).toBe(200);
    expect(text).toBe("Noto Sans Regular/0-255");
    expect(res.headers.get("content-type")).toBe("application/x-protobuf");
    expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("uses the first font of the stack that exists, without merging", async () => {
    expect(
      (await get("/fonts/Arial%20Unicode%20MS%20Regular,Noto%20Sans%20Bold/256-511.pbf")).text,
    ).toBe("Noto Sans Bold/256-511");
    expect((await get("/fonts/Noto%20Sans%20Bold,Noto%20Sans%20Regular/0-255.pbf")).text).toBe(
      "Noto Sans Bold/0-255",
    );
    // A font that lacks the range gives way to the next one.
    expect(
      (await get("/fonts/Noto%20Sans%20Bold,Open%20Sans%20Semibold/512-767.pbf")).res.status,
    ).toBe(404);
  });

  it("streams an uploaded font from storage", async () => {
    const { res, text } = await get("/fonts/Nope,Open%20Sans%20Semibold/0-255.pbf");
    expect(res.status).toBe(200);
    expect(text).toBe("uploaded/0-255");
    expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
  });

  it("refuses ranges that are not one of the 256 standard ones", async () => {
    for (const range of ["0-256", "1-255", "abc", "0-255.0", "65536-65791", "-0-255"]) {
      const { res } = await get(`/fonts/Noto%20Sans%20Regular/${range}.pbf`);
      expect(res.status, range).toBe(400);
    }
    expect((await get("/fonts/Noto%20Sans%20Regular/0-255.json")).res.status).toBe(400);
    expect((await get("/fonts/Noto%20Sans%20Regular/65280-65535.pbf")).res.status).toBe(404);
  });

  it("404s when no font of the stack is known", async () => {
    expect((await get("/fonts/Comic%20Sans%20MS/0-255.pbf")).res.status).toBe(404);
    expect((await get("/fonts/%2C%20/0-255.pbf")).res.status).toBe(404);
  });

  it("never reads outside the glyphs dir", async () => {
    expect((await get("/fonts/..%2F..%2Fetc/0-255.pbf")).res.status).toBe(404);
  });
});

describe("/pub/maps/:slug/style.json (D-068)", () => {
  const map = (over: Partial<CachedMap> = {}): CachedMap => ({
    id: "map-1",
    slug: "city",
    title: "City",
    description: null,
    basemapId: null,
    noBasemap: false,
    visibility: "private",
    view: null,
    ownerId: null,
    openedLayerIds: new Set(["id-secret", "id-parks"]),
    teams: new Map(),
    layers: [
      { layerId: "id-secret", styleId: null, visible: true, opacity: 1 },
      { layerId: "id-parks", styleId: "s-label", visible: false, opacity: 0.5 },
    ],
    ...over,
  });
  const withMaps = (...maps: CachedMap[]) => ({
    snapshot: {
      mapsById: new Map(maps.map((m) => [m.id, m])),
      mapsBySlug: new Map(maps.map((m) => [m.slug, m])),
    },
  });
  const admin = async () => (await tokens.issue({ sub: "u", teams: ["t"], admin: true })).token;

  it("draws the layers in order over the default basemap, with visibility and opacity", async () => {
    const { routes, fetched } = app(withMaps(map()));
    const token = await admin();
    const { res, style } = await getStyle(routes, `/maps/city/style.json?token=${token}`);
    expect(res.status).toBe(200);
    expect(fetched).toEqual([liberty.url]);
    expect(style?.name).toBe("City");
    expect(style?.layers.map((l) => l.id)).toEqual([
      "background",
      "karta:secret:circle",
      "karta:parks:label",
    ]);
    expect(style?.layers[2]).toMatchObject({
      layout: { visibility: "none" },
      paint: { "icon-opacity": 0.5, "text-opacity": 0.5 },
    });
    expect(style?.sources["karta:secret"]).toMatchObject({
      tiles: [
        `${OGC}/collections/secret/tiles/WebMercatorQuad/{z}/{y}/{x}?map=city&token=${token}`,
      ],
    });
    expect(style?.sources["karta:parks"]).toMatchObject({
      tiles: [`${OGC}/collections/parks/tiles/WebMercatorQuad/{z}/{y}/{x}?map=city&token=${token}`],
    });
    expect(style?.metadata).toMatchObject({
      "karta:map": "map-1",
      "karta:mapSlug": "city",
      "karta:description": null,
      "karta:visibility": "private",
      "karta:basemap": liberty.id,
      "karta:basemapStatus": "ok",
      "karta:layers": [
        {
          layerId: "id-secret",
          slug: "secret",
          title: "SECRET",
          styleLayerIds: ["karta:secret:circle"],
          visible: true,
          opacity: 1,
        },
        {
          layerId: "id-parks",
          slug: "parks",
          title: "PARKS",
          styleLayerIds: ["karta:parks:label"],
          visible: false,
          opacity: 0.5,
        },
      ],
    });
    // Fitted: both layers share the extent [10, 50, 11, 51].
    expect(style?.center?.[0]).toBeCloseTo(10.5, 5);
    expect(res.headers.get("cache-control")).toBe("private, no-cache");
    expect(res.headers.get("vary")).toBe("Authorization");
  });

  it("uses the saved view, the chosen basemap, none, or the ?basemap override", async () => {
    const view = { center: [7, 46] as [number, number], zoom: 8, bearing: 10, pitch: 20 };
    const { routes, fetched } = app(
      withMaps(
        map({ view, basemapId: osm.id }),
        map({ id: "map-2", slug: "bare", noBasemap: true }),
        map({ id: "map-3", slug: "gone", basemapId: "deleted-basemap" }),
      ),
    );
    const token = await admin();
    const chosen = await getStyle(routes, `/maps/city/style.json?token=${token}`);
    expect(chosen.style).toMatchObject({ center: [7, 46], zoom: 8, bearing: 10, pitch: 20 });
    expect(chosen.style?.layers[0]).toMatchObject({ type: "raster" });
    const bare = await getStyle(routes, `/maps/bare/style.json?token=${token}`);
    expect(bare.style?.layers[0]?.id).toBe("karta:secret:circle");
    expect(bare.style?.metadata).toMatchObject({ "karta:basemapStatus": "none" });
    expect(fetched).toEqual([]);
    // A basemap gone from the catalog falls back to the instance default.
    const gone = await getStyle(routes, `/maps/gone/style.json?token=${token}`);
    expect(gone.style?.metadata).toMatchObject({ "karta:basemap": liberty.id });
    const none = await getStyle(routes, `/maps/city/style.json?basemap=none&token=${token}`);
    expect(none.style?.layers[0]?.id).toBe("karta:secret:circle");
    const other = await getStyle(routes, `/maps/bare/style.json?basemap=${osm.id}&token=${token}`);
    expect(other.style?.layers[0]).toMatchObject({ type: "raster" });
    const unknown = await routes.request(`/maps/city/style.json?basemap=nope&token=${token}`);
    expect(unknown.status).toBe(422);
    expect(await unknown.json()).toMatchObject({ error: "basemap_not_found" });
  });

  it("falls back to the default style, then the starting style, and skips unknown layers", async () => {
    const { routes } = app(
      withMaps(
        map({
          layers: [
            { layerId: "id-parks", styleId: "deleted-style", visible: true, opacity: 1 },
            { layerId: "id-secret", styleId: "deleted-style", visible: true, opacity: 1 },
            { layerId: "id-raster-or-gone", styleId: null, visible: true, opacity: 1 },
          ],
        }),
      ),
    );
    const { style } = await getStyle(routes, `/maps/city/style.json?token=${await admin()}`);
    expect(style?.layers.map((l) => l.id)).toEqual([
      "background",
      "karta:parks:dot",
      "karta:secret:circle",
    ]);
  });

  it("leaves out layers the token is not allowed to read", async () => {
    const { routes } = app(withMaps(map()));
    const limited = (
      await tokens.issue({ sub: "u", teams: ["t"], admin: true, layers: ["id-parks"] })
    ).token;
    const { style } = await getStyle(routes, `/maps/city/style.json?token=${limited}`);
    expect(Object.keys(style?.sources ?? {})).toEqual(["base", "karta:parks"]);
  });

  it("is private: 401 for a bad token, 404 for anonymous, non-admin and unknown maps", async () => {
    const { routes } = app(withMaps(map()));
    expect((await routes.request("/maps/city/style.json")).status).toBe(404);
    const editor = (await tokens.issue({ sub: "u", teams: ["t"], admin: false })).token;
    expect((await routes.request(`/maps/city/style.json?token=${editor}`)).status).toBe(404);
    const unknown = await routes.request(`/maps/nope/style.json?token=${await admin()}`);
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({
      error: "map_not_found",
      message: "No map with slug nope, or the caller cannot read it.",
    });
    const bad = await routes.request("/maps/city/style.json?token=nope");
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toContain("invalid_token");
  });

  it("answers with an ETag, and 304 when it still matches", async () => {
    const { routes } = app(withMaps(map()));
    const headers = { authorization: `Bearer ${await admin()}` };
    const first = await routes.request("/maps/city/style.json", { headers });
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^"[\w-]+"$/);
    const again = await routes.request("/maps/city/style.json", {
      headers: { ...headers, "If-None-Match": etag ?? "" },
    });
    expect(again.status).toBe(304);
    const other = await routes.request("/maps/city/style.json?basemap=none", { headers });
    expect(other.headers.get("etag")).not.toBe(etag);
  });
});

describe("styles for a caller under a row rule (D-113)", () => {
  // Private and live; team t1 reads it by a rule, so its extent stays hidden.
  const ruled = { ...layer("ruled", "private"), mode: "live" } as CachedLayer;
  const ownMap: CachedMap = {
    id: "map-r",
    slug: "mine",
    title: "Mine",
    description: null,
    basemapId: null,
    noBasemap: true,
    visibility: "private",
    view: null,
    ownerId: "u1",
    openedLayerIds: new Set(),
    teams: new Map(),
    layers: [{ layerId: ruled.id, styleId: null, visible: true, opacity: 1 }],
  };
  const setup = () =>
    app({
      snapshot: {
        layersById: new Map([[ruled.id, ruled]]),
        layersBySlug: new Map([[ruled.slug, ruled]]),
        defaultStyles: new Map([[ruled.id, DOT]]),
        mapsById: new Map([[ownMap.id, ownMap]]),
        mapsBySlug: new Map([[ownMap.slug, ownMap]]),
        permissionsByTeam: new Map([
          [
            "t1",
            new Map([
              [
                ruled.id,
                {
                  id: "p",
                  rowFilter: { attr: "name", op: "eq", value: "A" },
                  export: false,
                  write: false,
                  manage: false,
                },
              ],
            ]),
          ],
        ]),
      },
    });
  const user = async () => (await tokens.issue({ sub: "u1", teams: ["t1"], admin: false })).token;
  const admin = async () => (await tokens.issue({ sub: "u", teams: ["t"], admin: true })).token;

  it("leaves the layer's bounds out of its preview style; an admin gets them", async () => {
    const { routes } = setup();
    const mine = await getStyle(
      routes,
      `/layers/ruled/style.json?basemap=none&token=${await user()}`,
    );
    expect(mine.res.status).toBe(200);
    expect(mine.style?.sources["karta:ruled"]).toBeDefined();
    expect(mine.style?.sources["karta:ruled"]).not.toHaveProperty("bounds");
    const full = await getStyle(
      routes,
      `/layers/ruled/style.json?basemap=none&token=${await admin()}`,
    );
    expect(full.style?.sources["karta:ruled"]).toMatchObject({ bounds: [10, 50, 11, 51] });
  });

  it("neither bounds nor a view fitted to them in the owner's map style", async () => {
    const { routes } = setup();
    const mine = await getStyle(routes, `/maps/mine/style.json?token=${await user()}`);
    expect(mine.res.status).toBe(200);
    expect(mine.style?.sources["karta:ruled"]).not.toHaveProperty("bounds");
    expect(mine.style?.center).toBeUndefined();
    const full = await getStyle(routes, `/maps/mine/style.json?token=${await admin()}`);
    expect(full.style?.sources["karta:ruled"]).toMatchObject({ bounds: [10, 50, 11, 51] });
    expect(full.style?.center).toBeDefined();
  });
});
