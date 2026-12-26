import { type StyleSpecification, validateStyleMin } from "@maplibre/maplibre-gl-style-spec";
import { describe, expect, it } from "vitest";
import type { CachedLayer } from "../catalog/cache.js";
import { type LayerStyleSpec, startingStyle } from "../registry/starting-styles.js";
import { absoluteUrl, assembleStyle, fitExtent } from "./assemble.js";
import { styleAssets } from "./assets.js";
import type { Basemap, BaseStyle, StyleAssets, StyledLayer } from "./types.js";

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
    listed: true,
    title: "Parcels",
    description: null,
    attribution: null,
    licence: null,
    extent: null,
    minZoom: 0,
    maxZoom: 22,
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
    // A single sprite URL becomes the multi-sprite entry "default" (D-063).
    expect(style.sprite).toEqual([
      { id: "default", url: "https://basemaps.example.test/styles/sprites/streets" },
    ]);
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
      // The fonts the basemap's own layers use: its glyph server has them.
      "karta:fonts": ["Noto Sans Regular"],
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

  it("vector base: nothing in the remote style can speak for Karta (D-223)", () => {
    const remote = remoteStyle();
    const says = {
      "karta:design": { version: 1, panels: [] },
      "karta:note": "hello",
      "karta:images": "https://basemaps.example.test/images/",
      "karta:draft": { unsaved: true },
      "karta:anything": 1,
    };
    remote.metadata = { ...says, "maputnik:renderer": "mlgljs" };
    remote.sources["karta:other"] = {
      type: "raster-dem",
      url: "https://x.example.test/t.json",
      bounds: [1, 2, 3, 4],
      metadata: { ...says, own: 1 },
    } as never;
    remote.terrain = { source: "karta:other" };
    remote.layers.push(
      { id: "karta:other:hills", type: "hillshade", source: "karta:other" },
      {
        id: "land",
        type: "background",
        metadata: { ...says, "mapbox:group": "g" },
      },
      { id: "sea", type: "background", metadata: "karta:note" },
    );
    const given = structuredClone(remote);

    const style = assembleStyle({ name: "x", base: vectorBase(remote), layers: [styled({})] });

    expect(remote).toEqual(given);
    expect(style.metadata).toEqual({
      "maputnik:renderer": "mlgljs",
      "karta:basemap": "bm-1",
      "karta:basemapStatus": "ok",
      "karta:fonts": ["Noto Sans Regular"],
    });
    // The viewer takes what is named `karta:` for a layer of the map.
    expect(Object.keys(style.sources).filter((id) => id.startsWith("karta:"))).toEqual([
      "karta:parcels",
    ]);
    expect(style.sources["basemap:karta:other"]).toMatchObject({ metadata: { own: 1 } });
    expect(JSON.stringify(style.sources)).not.toContain("karta:note");
    expect(style.terrain).toEqual({ source: "basemap:karta:other" });
    expect(style.layers.find((l) => l.id === "basemap:karta:other:hills")).toMatchObject({
      source: "basemap:karta:other",
    });
    expect(style.layers.find((l) => l.id === "land")?.metadata).toEqual({ "mapbox:group": "g" });
    expect(
      style.layers.filter((l) => l.id.startsWith("karta:") && !l.id.startsWith("karta:parcels:")),
    ).toEqual([]);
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
    expect(style.metadata).toEqual({
      "karta:basemap": "bm-2",
      "karta:basemapStatus": "ok",
      "karta:fonts": [],
    });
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
      "karta:fonts": [],
    });
    const none = assembleStyle({ name: "x", base: { kind: "none" }, layers: [] });
    expect(none).toEqual({
      version: 8,
      name: "x",
      sources: {},
      layers: [],
      metadata: { "karta:basemap": null, "karta:basemapStatus": "none", "karta:fonts": [] },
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
    expect(fitExtent([styled({ extent: [10, 20, 10, 20], maxZoom: 22 }).layer])).toEqual({
      center: [10, 20],
      zoom: 14,
    });
    expect(fitExtent([styled({ extent: [10, 20, 10, 20], maxZoom: 9 }).layer])?.zoom).toBe(9);
    const fit = fitExtent([styled({ extent: [170, -20, -170, -10] }).layer]);
    expect(Math.abs(fit?.center[0] ?? 0)).toBeCloseTo(180, 5);
    expect(fit?.zoom).toBeCloseTo(Math.log2((360 / 20) * 0.9), 1);
    expect(fitExtent([styled({ extent: [Number.NaN, 0, 1, 1] }).layer])).toBeUndefined();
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

describe("assembleStyle: sprites, glyphs and fonts (D-063, D-064)", () => {
  const PUB = "https://app.example.test/pub";
  const assets: StyleAssets = styleAssets(
    {
      spriteSets: [
        { id: "s1", slug: "default", revision: 3, storagePrefix: "sprites/s1/builds/a" },
        { id: "s2", slug: "parks", revision: 1, storagePrefix: "sprites/s2/builds/b/" },
      ],
      fonts: [
        {
          id: "f",
          name: "Open Sans Semibold",
          sourceKey: "fonts/f/source.ttf",
          storagePrefix: "fonts/f1/builds/x",
        },
        // An uploaded font cannot shadow a bundled one; it is listed once.
        {
          id: "f",
          name: "Noto Sans Regular",
          sourceKey: "fonts/f/source.ttf",
          storagePrefix: "fonts/f2/builds/y",
        },
      ],
    },
    { pubBaseUrl: `${PUB}/`, bundledFonts: ["Noto Sans Bold", "Noto Sans Regular"] },
  );
  const ours = [
    { id: "karta-default", url: `${PUB}/sprites/default/3/sprite` },
    { id: "karta-parks", url: `${PUB}/sprites/parks/1/sprite` },
  ];
  const labelled = (): StyledLayer => ({
    ...styled({}, "Point"),
    spec: {
      layers: [
        {
          id: "label",
          type: "symbol",
          layout: {
            "text-field": ["get", "name"],
            "text-font": ["Noto Sans Bold"],
            "icon-image": "karta-parks:bench",
          },
        },
      ],
    },
  });

  it("builds the assets from the snapshot: one sprite per built set, the glyph template, fonts", () => {
    expect(assets).toEqual({
      sprites: ours,
      glyphs: `${PUB}/fonts/{fontstack}/{range}.pbf`,
      fonts: ["Noto Sans Bold", "Noto Sans Regular", "Open Sans Semibold"],
    });
  });

  it("no basemap: our sprites and glyphs, and the fonts kartaCMS serves", () => {
    const style = assembleStyle({
      name: "x",
      base: { kind: "none" },
      layers: [labelled()],
      assets,
    });
    expect(style.sprite).toEqual(ours);
    expect(style.glyphs).toBe(`${PUB}/fonts/{fontstack}/{range}.pbf`);
    expect(style.metadata?.["karta:fonts" as keyof typeof style.metadata]).toEqual(assets.fonts);
    expect(validateStyleMin(style)).toEqual([]);
  });

  it("raster basemap: our glyphs too", () => {
    const style = assembleStyle({
      name: "x",
      base: { kind: "raster", basemap: rasterBasemap },
      layers: [labelled()],
      assets,
    });
    expect(style.glyphs).toBe(`${PUB}/fonts/{fontstack}/{range}.pbf`);
    expect(style.sprite).toEqual(ours);
    expect(validateStyleMin(style)).toEqual([]);
  });

  it("vector basemap with a sprite string: it becomes the entry default, ours follow", () => {
    const style = assembleStyle({ name: "x", base: vectorBase(), layers: [labelled()], assets });
    expect(style.sprite).toEqual([
      { id: "default", url: "https://basemaps.example.test/styles/sprites/streets" },
      ...ours,
    ]);
    // The basemap keeps its glyphs (D-028), and its fonts are the usable ones.
    expect(style.glyphs).toBe("https://basemaps.example.test/fonts/{fontstack}/{range}.pbf");
    expect(style.metadata).toMatchObject({ "karta:fonts": ["Noto Sans Regular"] });
    expect(validateStyleMin(style)).toEqual([]);
  });

  it("vector basemap with a sprite array: its entries stay; one with our id gives way", () => {
    const remote = remoteStyle();
    remote.sprite = [
      { id: "default", url: "https://b.example.test/a" },
      { id: "karta-parks", url: "https://b.example.test/clash" },
      { id: "extra", url: "https://b.example.test/b" },
    ];
    const style = assembleStyle({ name: "x", base: vectorBase(remote), layers: [], assets });
    expect(style.sprite).toEqual([
      { id: "default", url: "https://b.example.test/a" },
      { id: "extra", url: "https://b.example.test/b" },
      ...ours,
    ]);
  });

  it("no sprite at all: no sprite key", () => {
    const none = { ...assets, sprites: [] };
    const style = assembleStyle({ name: "x", base: { kind: "none" }, layers: [], assets: none });
    expect(style).not.toHaveProperty("sprite");
    const remote = remoteStyle();
    delete remote.sprite;
    const vector = assembleStyle({ name: "x", base: vectorBase(remote), layers: [], assets: none });
    expect(vector).not.toHaveProperty("sprite");
  });

  it("collects the basemap's fonts from lists, literals, stops and expressions", () => {
    const remote = remoteStyle();
    const symbol = (id: string, font: unknown) =>
      ({
        id,
        type: "symbol",
        source: "openmaptiles",
        "source-layer": "place",
        layout: { "text-field": "x", "text-font": font },
      }) as StyleSpecification["layers"][number];
    remote.layers.push(
      symbol("a", ["literal", ["Open Sans Bold", "Arial Unicode MS Bold"]]),
      symbol("b", {
        stops: [
          [5, ["Open Sans Italic"]],
          [10, ["Open Sans Regular"]],
        ],
      }),
      symbol("c", [
        "case",
        ["==", ["get", "class"], "city"],
        ["literal", ["Metropolis Black"]],
        ["literal", ["Noto Sans Regular"]],
      ]),
      symbol("d", ["step", ["zoom"], ["literal", ["Z Low"]], 8, ["literal", ["Z High"]]]),
    );
    const style = assembleStyle({ name: "x", base: vectorBase(remote), layers: [], assets });
    expect(style.metadata).toMatchObject({
      "karta:fonts": [
        "Arial Unicode MS Bold",
        "Metropolis Black",
        "Noto Sans Regular",
        "Open Sans Bold",
        "Open Sans Italic",
        "Open Sans Regular",
        "Z High",
        "Z Low",
      ],
    });
  });

  it("never copies the stored style's metadata (karta:editor) into the document", () => {
    const layerStyle = labelled();
    layerStyle.spec = { ...layerStyle.spec, metadata: { "karta:editor": { kind: "simple" } } };
    const style = assembleStyle({
      name: "x",
      base: { kind: "none" },
      layers: [layerStyle],
      assets,
    });
    expect(JSON.stringify(style)).not.toContain("karta:editor");
  });
});

describe("assembleStyle: map layers (D-068)", () => {
  const line = (over: Partial<CachedLayer>): StyledLayer => ({
    ...styled(over, "LineString"),
    spec: {
      layers: [
        { id: "casing", type: "line", paint: { "line-width": 4, "line-opacity": 0.8 } },
        {
          id: "label",
          type: "symbol",
          layout: { "text-field": ["get", "name"], "text-font": ["Noto Sans Regular"] },
        },
      ],
    },
  });

  it("switches off every style layer of a hidden map layer, keeping its layout", () => {
    const style = assembleStyle({
      name: "m",
      base: { kind: "none" },
      layers: [line({ slug: "roads" }), { ...line({ slug: "rails" }), visible: false }],
    });
    const byId = Object.fromEntries(style.layers.map((l) => [l.id, l]));
    expect(byId["karta:roads:casing"]).not.toHaveProperty("layout");
    expect(byId["karta:rails:casing"]).toMatchObject({ layout: { visibility: "none" } });
    expect(byId["karta:rails:label"]).toMatchObject({
      layout: { "text-field": ["get", "name"], visibility: "none" },
    });
    expect(validateStyleMin(style)).toEqual([]);
  });

  it("multiplies the opacity into each style layer, adding missing properties", () => {
    const style = assembleStyle({
      name: "m",
      base: { kind: "none" },
      layers: [{ ...line({ slug: "roads" }), opacity: 0.5 }],
    });
    expect(style.layers.map((l) => (l as { paint?: unknown }).paint)).toEqual([
      { "line-width": 4, "line-opacity": 0.4 },
      { "icon-opacity": 0.5, "text-opacity": 0.5 },
    ]);
    expect(validateStyleMin(style)).toEqual([]);
  });

  it("leaves the preview untouched when visible and opacity are the defaults", () => {
    const plain = line({ slug: "roads", extent: [0, 0, 1, 1] });
    const a = assembleStyle({ name: "m", base: vectorBase(), layers: [plain] });
    const b = assembleStyle({
      name: "m",
      base: vectorBase(),
      layers: [{ ...plain, visible: true, opacity: 1 }],
      view: null,
    });
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  });

  it("uses a saved view instead of fitting", () => {
    const style = assembleStyle({
      name: "m",
      base: vectorBase(),
      layers: [line({ slug: "roads", extent: [100, -10, 110, 5] })],
      view: { center: [7.5, 46.1], zoom: 9.5, bearing: 30, pitch: 45 },
    });
    expect(style).toMatchObject({ center: [7.5, 46.1], zoom: 9.5, bearing: 30, pitch: 45 });
  });

  it("fits the visible layers, or all of them when none is visible", () => {
    const layers = [
      { ...line({ slug: "a", extent: [100, -10, 110, 5] }), visible: false },
      line({ slug: "b", extent: [10, 50, 11, 51] }),
    ];
    const fit = assembleStyle({ name: "m", base: { kind: "none" }, layers });
    expect(fit.center?.[0]).toBeCloseTo(10.5, 5);
    const hidden = assembleStyle({
      name: "m",
      base: { kind: "none" },
      layers: layers.map((l) => ({ ...l, visible: false })),
    });
    expect(hidden.center?.[0]).toBeGreaterThan(50);
  });

  it("adds the caller's metadata after its own", () => {
    const style = assembleStyle({
      name: "m",
      base: { kind: "none" },
      layers: [],
      metadata: { "karta:map": "map-1", "karta:layers": [] },
    });
    expect(style.metadata).toEqual({
      "karta:basemap": null,
      "karta:basemapStatus": "none",
      "karta:fonts": [],
      "karta:map": "map-1",
      "karta:layers": [],
    });
  });

  it("turns a raster URL with {-y} into a TMS source", () => {
    const style = assembleStyle({
      name: "m",
      base: {
        kind: "raster",
        basemap: { ...rasterBasemap, url: "https://tms.example.test/{z}/{x}/{-y}.png" },
      },
      layers: [],
    });
    expect(style.sources.basemap).toMatchObject({
      tiles: ["https://tms.example.test/{z}/{x}/{y}.png"],
      scheme: "tms",
    });
    expect(validateStyleMin(style)).toEqual([]);
  });
});

describe("what a map changes in its basemap and scene (D-205)", () => {
  const remote = {
    version: 8,
    sources: { v: { type: "vector", tiles: ["https://t.example.test/{z}/{x}/{y}"] } },
    layers: [
      { id: "ground", type: "background", paint: { "background-color": "#eeeeee" } },
      {
        id: "river",
        type: "fill",
        source: "v",
        "source-layer": "water",
        paint: { "fill-color": "#88f" },
      },
      { id: "house", type: "fill", source: "v", "source-layer": "building", paint: {} },
      {
        id: "town",
        type: "symbol",
        source: "v",
        "source-layer": "place",
        layout: { "text-field": "x" },
      },
    ],
  } as unknown as StyleSpecification;
  const base: BaseStyle = {
    kind: "vector",
    basemap: vectorBasemap,
    style: remote,
    styleUrl: vectorBasemap.url,
  };

  it("draws layers under the names and the buildings, in their own order", () => {
    const at = (slug: string, below?: "names" | "buildings") => ({ ...styled({ slug }), below });
    const style = assembleStyle({
      name: "M",
      base,
      layers: [at("a"), at("b", "names"), at("c", "buildings"), at("d", "names")],
    });
    const order = style.layers.map((l) => (l.id.startsWith("karta:") ? l.id.split(":")[1] : l.id));
    expect([...new Set(order)]).toEqual(["ground", "river", "c", "house", "b", "d", "town", "a"]);
  });

  it("colours the basemap, and adds globe, sky, light and the ground's heights", () => {
    const before = structuredClone(remote);
    const style = assembleStyle({
      name: "M",
      base,
      layers: [],
      basemapLook: { groups: { water: { color: "#123456" }, names: { hidden: true } } },
      scene: { globe: true, light: { direction: 90 }, sky: { haze: 20 } },
      terrain: {
        source: { type: "raster-dem", tiles: ["https://t.example.test/{z}/{x}/{y}"] },
        exaggeration: 1.5,
      },
    });
    expect(validateStyleMin(style)).toEqual([]);
    expect(remote).toEqual(before);
    expect(style.layers[1]).toMatchObject({
      paint: { "fill-color": "hsla(210, 65.4%, 20.4%, 1)" },
    });
    expect(style.layers[3]).toMatchObject({ layout: { visibility: "none" } });
    expect(style.projection).toEqual({ type: "globe" });
    expect(style.terrain).toEqual({ source: "karta::terrain", exaggeration: 1.5 });
    expect(style.sources["karta::terrain"]).toBeDefined();
  });
});
