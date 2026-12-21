import { type StyleSpecification, validateStyleMin } from "@maplibre/maplibre-gl-style-spec";
import { describe, expect, it } from "vitest";
import type { CachedLayer } from "../catalog/cache.js";
import { type LayerStyleSpec, startingStyle } from "../registry/starting-styles.js";
import { absoluteUrl, assembleStyle, fitExtent } from "./assemble.js";
import type { Basemap, BaseStyle, StyledLayer } from "./types.js";

function layer(over: Partial<CachedLayer>): CachedLayer {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    slug: "parcels",
    kind: "vector",
    sourceType: "postgis_table",
    sourceSchema: "public",
    sourceTable: "parcels",
    geometryColumn: "geom",
    geometryType: "MultiPolygon",
    srid: 4326,
    primaryKey: "id",
    uploadId: null,
    attributes: [],
    mode: "live",
    cacheMaxAgeSeconds: null,
    visibility: "public",
    title: "Parcels",
    description: null,
    attribution: null,
    licence: null,
    extent: null,
    minZoom: 0,
    maxZoom: 22,
    defaultStyleId: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...over,
  };
}

const tiles = (slug: string) =>
  `https://app.example.test/ogc/collections/${slug}/tiles/WebMercatorQuad/{z}/{y}/{x}`;

function styled(over: Partial<CachedLayer>, geometryType = "MultiPolygon"): StyledLayer {
  const l = layer({ geometryType, ...over });
  return { layer: l, spec: startingStyle(geometryType), tilesUrl: tiles(l.slug) };
}

const vectorBasemap: Basemap = {
  id: "bm-1",
  name: "Example vector",
  type: "vector_style",
  url: "https://basemaps.example.test/styles/streets/style.json",
  attribution: null,
  isDefault: true,
};
const rasterBasemap: Basemap = {
  id: "bm-2",
  name: "OSM",
  type: "raster_tiles",
  url: "https://tile.example.test/{z}/{x}/{y}.png",
  attribution: "© OpenStreetMap contributors",
  isDefault: false,
};

/** A small, realistic remote vector style with relative URLs. */
function remoteStyle(): StyleSpecification {
  return {
    version: 8,
    name: "Streets",
    metadata: { "maputnik:renderer": "mlgljs" },
    center: [0, 0],
    zoom: 1,
    sprite: "../sprites/streets",
    glyphs: "/fonts/{fontstack}/{range}.pbf",
    sources: {
      openmaptiles: { type: "vector", url: "../tiles.json" },
      hillshade: { type: "raster-dem", tiles: ["dem/{z}/{x}/{y}.webp"], tileSize: 256 },
      pois: { type: "geojson", data: "data/pois.geojson" },
      abs: { type: "vector", tiles: ["https://cdn.example.test/{z}/{x}/{y}.pbf"] },
    },
    light: { anchor: "viewport", intensity: 0.4 },
    projection: { type: "globe" },
    transition: { duration: 300, delay: 0 },
    layers: [
      { id: "background", type: "background", paint: { "background-color": "#f8f4f0" } },
      {
        id: "water",
        type: "fill",
        source: "openmaptiles",
        "source-layer": "water",
        paint: { "fill-color": "#a0c8f0" },
      },
      {
        id: "roads",
        type: "line",
        source: "openmaptiles",
        "source-layer": "transportation",
        paint: { "line-color": "#ffffff" },
      },
      {
        id: "place-labels",
        type: "symbol",
        source: "openmaptiles",
        "source-layer": "place",
        layout: { "text-field": ["get", "name"], "text-font": ["Noto Sans Regular"] },
      },
    ],
  };
}

const vectorBase = (style = remoteStyle()): BaseStyle => ({
  kind: "vector",
  basemap: vectorBasemap,
  style,
  styleUrl: vectorBasemap.url,
});

const bases: [string, BaseStyle][] = [
  ["vector", vectorBase()],
  ["raster", { kind: "raster", basemap: rasterBasemap }],
  ["none", { kind: "none", reason: "not_requested" }],
];

describe("assembleStyle", () => {
  it("namespaces sources and layers", () => {
    const style = assembleStyle({
      name: "Parcels",
      base: { kind: "none" },
      layers: [styled({ slug: "parcels", extent: [100, -10, 110, 5], attribution: "© City" })],
    });
    expect(style.sources["karta:parcels"]).toEqual({
      type: "vector",
      tiles: [tiles("parcels")],
      minzoom: 0,
      maxzoom: 22,
      bounds: [100, -10, 110, 5],
      attribution: "© City",
    });
    expect(style.layers).toEqual([
      {
        id: "karta:parcels:fill",
        type: "fill",
        source: "karta:parcels",
        "source-layer": "parcels",
        paint: { "fill-color": "#2563eb", "fill-opacity": 0.25 },
      },
      {
        id: "karta:parcels:outline",
        type: "line",
        source: "karta:parcels",
        "source-layer": "parcels",
        paint: { "line-color": "#1d4ed8", "line-width": 1 },
      },
    ]);
  });

  it("omits bounds and attribution when unknown", () => {
    const style = assembleStyle({ name: "x", base: { kind: "none" }, layers: [styled({})] });
    const src = style.sources["karta:parcels"] as Record<string, unknown>;
    expect(src).not.toHaveProperty("bounds");
    expect(src).not.toHaveProperty("attribution");
    expect(style).not.toHaveProperty("center");
    expect(style).not.toHaveProperty("zoom");
  });

  it("keeps the style layers' own zooms and filters, and never lets them pick the source", () => {
    const spec = {
      layers: [
        {
          id: "big",
          type: "circle",
          minzoom: 4,
          maxzoom: 12,
          filter: [">", ["get", "pop"], 1000],
          paint: { "circle-radius": 3 },
          source: "evil",
          "source-layer": "other",
        },
      ],
    } as unknown as LayerStyleSpec;
    const style = assembleStyle({
      name: "x",
      base: { kind: "none" },
      layers: [{ layer: layer({ slug: "towns" }), spec, tilesUrl: tiles("towns") }],
    });
    expect(style.layers[0]).toEqual({
      id: "karta:towns:big",
      type: "circle",
      minzoom: 4,
      maxzoom: 12,
      filter: [">", ["get", "pop"], 1000],
      paint: { "circle-radius": 3 },
      source: "karta:towns",
      "source-layer": "towns",
    });
  });

  it("keeps the order of several layers, above the basemap", () => {
    const style = assembleStyle({
      name: "x",
      base: vectorBase(),
      layers: [
        styled({ slug: "a" }, "Point"),
        styled({ slug: "b" }, "LineString"),
        styled({ slug: "c" }, "Polygon"),
      ],
    });
    expect(style.layers.map((l) => l.id)).toEqual([
      "background",
      "water",
      "roads",
      "place-labels",
      "karta:a:circle",
      "karta:b:line",
      "karta:c:fill",
      "karta:c:outline",
    ]);
  });

  it("vector base: resolves relative URLs and keeps the rest", () => {
    const style = assembleStyle({ name: "Preview", base: vectorBase(), layers: [styled({})] });
    expect(style.sprite).toBe("https://basemaps.example.test/styles/sprites/streets");
    expect(style.glyphs).toBe("https://basemaps.example.test/fonts/{fontstack}/{range}.pbf");
    expect(style.sources.openmaptiles).toEqual({
      type: "vector",
      url: "https://basemaps.example.test/styles/tiles.json",
    });
    expect((style.sources.hillshade as { tiles: string[] }).tiles).toEqual([
      "https://basemaps.example.test/styles/streets/dem/{z}/{x}/{y}.webp",
    ]);
    expect((style.sources.pois as { data: string }).data).toBe(
      "https://basemaps.example.test/styles/streets/data/pois.geojson",
    );
    expect((style.sources.abs as { tiles: string[] }).tiles).toEqual([
      "https://cdn.example.test/{z}/{x}/{y}.pbf",
    ]);
    expect(style.light).toEqual({ anchor: "viewport", intensity: 0.4 });
    expect(style.projection).toEqual({ type: "globe" });
    expect(style.transition).toEqual({ duration: 300, delay: 0 });
    expect(style.name).toBe("Preview");
    expect(style.metadata).toEqual({
      "maputnik:renderer": "mlgljs",
      "karta:basemap": "bm-1",
      "karta:basemapStatus": "ok",
    });
    // No extent: the basemap's view is kept.
    expect(style.center).toEqual([0, 0]);
    expect(style.zoom).toBe(1);
  });

  it("vector base: resolves the sprite array form", () => {
    const remote = remoteStyle();
    remote.sprite = [
      { id: "default", url: "sprites/a" },
      { id: "extra", url: "https://other.example.test/sprites/b" },
    ];
    const style = assembleStyle({ name: "x", base: vectorBase(remote), layers: [] });
    expect(style.sprite).toEqual([
      { id: "default", url: "https://basemaps.example.test/styles/streets/sprites/a" },
      { id: "extra", url: "https://other.example.test/sprites/b" },
    ]);
  });

  it("vector base: resolves against the final URL after redirects", () => {
    const style = assembleStyle({
      name: "x",
      base: {
        kind: "vector",
        basemap: vectorBasemap,
        style: remoteStyle(),
        styleUrl: "https://moved.example.test/v2/style.json",
      },
      layers: [],
    });
    expect(style.glyphs).toBe("https://moved.example.test/fonts/{fontstack}/{range}.pbf");
  });

  it("vector base: renames basemap ids that collide with ours", () => {
    const remote = remoteStyle();
    remote.sources["karta:parcels"] = { type: "vector", url: "https://x.example.test/t.json" };
    remote.layers.push(
      { id: "karta:parcels:fill", type: "fill", source: "karta:parcels", "source-layer": "p" },
      {
        id: "basemap:karta:parcels:fill",
        type: "fill",
        source: "openmaptiles",
        "source-layer": "q",
      },
    );
    const style = assembleStyle({ name: "x", base: vectorBase(remote), layers: [styled({})] });

    expect(style.sources["basemap:karta:parcels"]).toEqual({
      type: "vector",
      url: "https://x.example.test/t.json",
    });
    expect((style.sources["karta:parcels"] as { tiles: string[] }).tiles).toEqual([
      tiles("parcels"),
    ]);
    const ids = style.layers.map((l) => l.id);
    expect(new Set(ids).size).toBe(ids.length);
    const renamed = style.layers.find((l) => l.id === "basemap:karta:parcels:fill~2");
    expect(renamed).toMatchObject({ source: "basemap:karta:parcels", "source-layer": "p" });
    expect(style.layers.find((l) => l.id === "karta:parcels:fill")).toMatchObject({
      source: "karta:parcels",
    });
    expect(validateStyleMin(style)).toEqual([]);
  });

  it("raster base: a raster source and layer at the bottom", () => {
    const style = assembleStyle({
      name: "x",
      base: { kind: "raster", basemap: rasterBasemap },
      layers: [styled({})],
    });
    expect(style.sources.basemap).toEqual({
      type: "raster",
      tiles: ["https://tile.example.test/{z}/{x}/{y}.png"],
      tileSize: 256,
      attribution: "© OpenStreetMap contributors",
    });
    expect(style.layers[0]).toEqual({ id: "basemap", type: "raster", source: "basemap" });
    expect(style.layers).toHaveLength(3);
    expect(style.metadata).toEqual({ "karta:basemap": "bm-2", "karta:basemapStatus": "ok" });
  });

  it("none base: only ours, with the status", () => {
    const unavailable = assembleStyle({
      name: "x",
      base: { kind: "none", reason: "unavailable" },
      layers: [styled({})],
    });
    expect(Object.keys(unavailable.sources)).toEqual(["karta:parcels"]);
    expect(unavailable.metadata).toEqual({
      "karta:basemap": null,
      "karta:basemapStatus": "unavailable",
    });
    const none = assembleStyle({ name: "x", base: { kind: "none" }, layers: [] });
    expect(none).toEqual({
      version: 8,
      name: "x",
      sources: {},
      layers: [],
      metadata: { "karta:basemap": null, "karta:basemapStatus": "none" },
    });
  });

  it("fits the view to the layers' extent, overriding the basemap's", () => {
    const style = assembleStyle({
      name: "x",
      base: vectorBase(),
      layers: [
        styled({ extent: [100, -10, 110, 5] }),
        styled({ slug: "b", extent: [105, 0, 120, 10] }),
      ],
    });
    expect(style.center?.[0]).toBeCloseTo(110, 5);
    expect(style.center?.[1]).toBeGreaterThan(-0.1);
    expect(style.center?.[1]).toBeLessThan(0.1);
    // 20° of longitude: log2(360 / 20 * 0.9) ≈ 4.02
    expect(style.zoom).toBeCloseTo(4.02, 1);
  });

  it("caps the zoom for a point extent and handles the antimeridian", () => {
    expect(fitExtent([styled({ extent: [10, 20, 10, 20], maxZoom: 22 })])).toEqual({
      center: [10, 20],
      zoom: 14,
    });
    expect(fitExtent([styled({ extent: [10, 20, 10, 20], maxZoom: 9 })])?.zoom).toBe(9);
    const fit = fitExtent([styled({ extent: [170, -20, -170, -10] })]);
    expect(Math.abs(fit?.center[0] ?? 0)).toBeCloseTo(180, 5);
    expect(fit?.zoom).toBeCloseTo(Math.log2((360 / 20) * 0.9), 1);
    expect(fitExtent([styled({ extent: [Number.NaN, 0, 1, 1] })])).toBeUndefined();
  });

  it("does not mutate its input", () => {
    const base = vectorBase();
    const layers = [styled({ extent: [0, 0, 1, 1] })];
    const before = structuredClone({ base, layers });
    const style = assembleStyle({ name: "x", base, layers });
    expect({ base, layers }).toEqual(before);
    (style.layers[0] as { id: string }).id = "changed";
    expect((base as { style: StyleSpecification }).style.layers[0]?.id).toBe("background");
  });

  for (const [kind, base] of bases) {
    it(`passes validateStyleMin on a ${kind} base with every starting style`, () => {
      const layers = (["Point", "LineString", "Polygon", "Geometry"] as const).map((g, i) =>
        styled({ slug: `l${i}`, extent: [-1, -1, 1, 1], attribution: "© x" }, g),
      );
      const style = assembleStyle({ name: "All", base, layers });
      expect(validateStyleMin(style)).toEqual([]);
    });
  }
});

describe("absoluteUrl", () => {
  const base = "https://h.example.test/a/b/style.json";
  it("leaves absolute and scheme URLs alone", () => {
    for (const u of [
      "https://x.example.test/{z}",
      "http://x/y",
      "mapbox://styles/x",
      "pmtiles://https://x/y.pmtiles",
    ]) {
      expect(absoluteUrl(u, base)).toBe(u);
    }
  });
  it("resolves relative, root-relative and protocol-relative URLs, keeping placeholders", () => {
    expect(absoluteUrl("t/{z}/{x}/{y}.pbf", base)).toBe(
      "https://h.example.test/a/b/t/{z}/{x}/{y}.pbf",
    );
    expect(absoluteUrl("/f/{fontstack}/{range}.pbf", base)).toBe(
      "https://h.example.test/f/{fontstack}/{range}.pbf",
    );
    expect(absoluteUrl("//cdn.example.test/s", base)).toBe("https://cdn.example.test/s");
  });
});
