import { type StyleSpecification, validateStyleMin } from "@maplibre/maplibre-gl-style-spec";
import { describe, expect, it } from "vitest";
import type { CachedLayer, CachedRemote } from "../catalog/cache.js";
import {
  rasterStartingStyle,
  remoteVectorStartingStyle,
  startingStyleFor,
} from "../registry/starting-styles.js";
import { assembleStyle } from "./assemble.js";
import { isRemote, proxyTilesUrl, remoteSource } from "./remote.js";
import { validateLayerStyle } from "./validate.js";

const PUB = "https://app.example.test/pub";

function remoteLayer(
  remote: Partial<CachedRemote> & Pick<CachedRemote, "protocol">,
  over: Partial<CachedLayer> = {},
): CachedLayer & { remote: CachedRemote } {
  return {
    id: "00000000-0000-4000-8000-0000000000aa",
    slug: "aerial",
    kind: "raster",
    sourceType: "remote",
    sourceSchema: null,
    sourceTable: null,
    geometryColumn: null,
    geometryType: null,
    srid: null,
    primaryKey: null,
    uploadId: null,
    attributes: [],
    mode: "live",
    cacheMaxAgeSeconds: null,
    visibility: "public",
    listed: true,
    title: "Aerial",
    description: null,
    attribution: null,
    licence: null,
    extent: null,
    minZoom: 0,
    maxZoom: 19,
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
    remote: {
      url: "https://tiles.example.test/{z}/{x}/{y}.png",
      urlTemplate: "https://tiles.example.test/{z}/{x}/{y}.png",
      options: {},
      proxy: false,
      headerRules: [],
      queryRules: [],
      hasSecret: false,
      ...remote,
    },
  };
}

const proxied = (slug: string) => proxyTilesUrl(PUB, slug, "?map=city&token=t");

describe("remote sources (D-095)", () => {
  it("points a proxied layer of any protocol at /pub, with the credentials", () => {
    for (const protocol of ["xyz", "wms", "vector_xyz", "tilejson", "pmtiles"] as const) {
      const vector = protocol === "vector_xyz";
      const layer = remoteLayer(
        { protocol, proxy: true, hasSecret: true, options: { tileSize: 512 } },
        {
          kind: vector ? "vector" : "raster",
          extent: [10, 50, 11, 51],
          attribution: "© Upstream",
        },
      );
      const source = remoteSource(layer, proxied(layer.slug));
      expect(source, protocol).toEqual({
        type: vector ? "vector" : "raster",
        tiles: ["https://app.example.test/pub/layers/aerial/tiles/{z}/{x}/{y}?map=city&token=t"],
        ...(vector ? {} : { tileSize: 512 }),
        minzoom: 0,
        maxzoom: 19,
        bounds: [10, 50, 11, 51],
        attribution: "© Upstream",
      });
    }
  });

  it("points an unproxied XYZ layer at the remote template, never with credentials", () => {
    const source = remoteSource(remoteLayer({ protocol: "xyz" }), proxied("aerial"));
    expect(source).toEqual({
      type: "raster",
      tiles: ["https://tiles.example.test/{z}/{x}/{y}.png"],
      tileSize: 256,
      minzoom: 0,
      maxzoom: 19,
    });
    expect(JSON.stringify(source)).not.toContain("token");
  });

  it("turns {-y} into scheme tms", () => {
    const source = remoteSource(
      remoteLayer({ protocol: "xyz", urlTemplate: "https://t.test/{z}/{x}/{-y}.png" }),
      proxied("aerial"),
    );
    expect(source).toMatchObject({ tiles: ["https://t.test/{z}/{x}/{y}.png"], scheme: "tms" });
  });

  it("keeps the WMS bbox placeholder for MapLibre", () => {
    const template =
      "https://wms.test/ows?SERVICE=WMS&REQUEST=GetMap&LAYERS=a&BBOX={bbox-epsg-3857}";
    const source = remoteSource(
      remoteLayer({ protocol: "wms", urlTemplate: template }),
      proxied("x"),
    );
    expect(source).toMatchObject({ type: "raster", tiles: [template], tileSize: 256 });
  });

  it("gives an unproxied vector template a vector source", () => {
    const source = remoteSource(
      remoteLayer(
        { protocol: "vector_xyz", urlTemplate: "https://v.test/{z}/{x}/{y}.pbf" },
        { kind: "vector" },
      ),
      proxied("x"),
    );
    expect(source).toEqual({
      type: "vector",
      tiles: ["https://v.test/{z}/{x}/{y}.pbf"],
      minzoom: 0,
      maxzoom: 19,
    });
  });

  it("points unproxied TileJSON at the document and PMTiles at pmtiles://", () => {
    expect(
      remoteSource(
        remoteLayer(
          {
            protocol: "tilejson",
            url: "https://v.test/tiles.json",
            urlTemplate: "https://v.test/{z}/{x}/{y}.pbf",
          },
          { kind: "vector" },
        ),
        proxied("x"),
      ),
    ).toEqual({ type: "vector", url: "https://v.test/tiles.json" });
    expect(
      remoteSource(
        remoteLayer({
          protocol: "pmtiles",
          url: "https://v.test/a.pmtiles",
          urlTemplate: "https://v.test/a.pmtiles",
        }),
        proxied("x"),
      ),
    ).toEqual({ type: "raster", url: "pmtiles://https://v.test/a.pmtiles" });
  });

  it("knows a remote layer", () => {
    expect(isRemote(remoteLayer({ protocol: "xyz" }))).toBe(true);
  });
});

describe("assembled styles with remote layers (D-095)", () => {
  const raster = remoteLayer({ protocol: "xyz", proxy: true }, { slug: "aerial" });
  const vector = remoteLayer(
    {
      protocol: "vector_xyz",
      urlTemplate: "https://v.test/{z}/{x}/{y}.pbf",
      options: { sourceLayers: ["roads", "water"] },
    },
    { slug: "osm", kind: "vector" },
  );

  function assemble(opacity = 1) {
    return assembleStyle({
      name: "Map",
      base: { kind: "none" },
      layers: [
        {
          layer: raster,
          spec: rasterStartingStyle(),
          tilesUrl: "unused",
          source: remoteSource(raster, proxied("aerial")),
          opacity,
        },
        {
          layer: vector,
          spec: startingStyleFor(vector),
          tilesUrl: "unused",
          source: remoteSource(vector, proxied("osm")),
        },
      ],
    });
  }

  it("gives raster layers a source only, and keeps the vector source layers", () => {
    const style = assemble();
    expect(Object.keys(style.sources)).toEqual(["karta:aerial", "karta:osm"]);
    expect(style.layers[0]).toEqual({
      id: "karta:aerial:raster",
      type: "raster",
      source: "karta:aerial",
      paint: { "raster-opacity": 1 },
    });
    const vectorLayers = style.layers.slice(1) as { id: string; "source-layer"?: string }[];
    expect(vectorLayers.map((l) => [l.id, l["source-layer"]])).toEqual([
      ["karta:osm:fill-roads", "roads"],
      ["karta:osm:line-roads", "roads"],
      ["karta:osm:circle-roads", "roads"],
      ["karta:osm:fill-water", "water"],
      ["karta:osm:line-water", "water"],
      ["karta:osm:circle-water", "water"],
    ]);
    expect(validateStyleMin(style as StyleSpecification)).toEqual([]);
  });

  it("multiplies the map opacity into raster-opacity", () => {
    const style = assemble(0.4);
    expect((style.layers[0] as { paint: Record<string, unknown> }).paint).toEqual({
      "raster-opacity": 0.4,
    });
  });
});

describe("starting styles and validation for remote and raster layers", () => {
  const glyphs = "https://app.example.test/pub/fonts/{fontstack}/{range}.pbf";

  it("suffixes ids by source layer", () => {
    const spec = remoteVectorStartingStyle(["a"]);
    expect(spec.layers.map((l) => [l.id, l["source-layer"]])).toEqual([
      ["fill-a", "a"],
      ["line-a", "a"],
      ["circle-a", "a"],
    ]);
  });

  it("accepts the raster starting style and raster paint properties", () => {
    const ctx = { slug: "aerial", kind: "raster" as const, sprites: [], glyphs };
    expect(validateLayerStyle(rasterStartingStyle(), ctx).ok).toBe(true);
    const full = {
      layers: [
        {
          id: "r",
          type: "raster",
          layout: { visibility: "visible" },
          paint: {
            "raster-opacity": 0.8,
            "raster-brightness-min": 0.1,
            "raster-brightness-max": 0.9,
            "raster-contrast": 0.2,
            "raster-saturation": -0.5,
            "raster-hue-rotate": 90,
            "raster-resampling": "nearest",
          },
        },
      ],
    };
    expect(validateLayerStyle(full, ctx)).toEqual({ ok: true, spec: full });
  });

  it("refuses vector layers, other properties and bad values on a raster layer", () => {
    const ctx = { slug: "aerial", kind: "raster" as const, sprites: [], glyphs };
    const r = validateLayerStyle(
      {
        layers: [
          { id: "f", type: "fill", paint: { "fill-color": "#000" } },
          { id: "r", type: "raster", paint: { "raster-fade-duration": 1 }, layout: { x: 1 } },
        ],
      },
      ctx,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.problems).toEqual([
        'layers[0].type: a raster layer\'s style has only "raster" layers.',
        "layers[0].paint.fill-color: not allowed here.",
        "layers[1].paint.raster-fade-duration: not allowed here.",
        "layers[1].layout.x: not allowed here.",
      ]);
    }
    const bad = validateLayerStyle(
      { layers: [{ id: "r", type: "raster", paint: { "raster-opacity": "lots" } }] },
      ctx,
    );
    expect(bad.ok).toBe(false);
  });

  it("requires a vector remote layer's source-layer to be one of its own", () => {
    const ctx = { slug: "osm", sourceLayers: ["roads"], sprites: [], glyphs };
    expect(validateLayerStyle(remoteVectorStartingStyle(["roads"]), ctx).ok).toBe(true);
    const missing = validateLayerStyle(
      {
        layers: [
          { id: "l", type: "line", "source-layer": "rivers" },
          { id: "x", type: "line" },
        ],
      },
      ctx,
    );
    expect(missing.ok ? [] : missing.problems).toEqual([
      "layers[0].source-layer: must be one of the source's layers (roads).",
      "layers[1].source-layer: must be one of the source's layers (roads).",
    ]);
  });

  it("still refuses source-layer on kartaCMS's own layers", () => {
    const r = validateLayerStyle(
      { layers: [{ id: "l", type: "line", "source-layer": "x" }] },
      { slug: "parks", sprites: [], glyphs },
    );
    expect(r.ok ? [] : r.problems).toEqual([
      "layers[0].source-layer: not allowed; Karta adds the layer's own source.",
    ]);
  });
});
