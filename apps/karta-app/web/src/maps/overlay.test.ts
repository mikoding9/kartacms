import { validateStyleMin } from "karta-test-style-spec";
import { describe, expect, it, vi } from "vitest";
import type { Style } from "../api/types.ts";
import {
  applyOverlay,
  buildOverlay,
  type Overlay,
  type OverlayLayerInput,
  type SourceSpec,
} from "./overlay.ts";

function style(id: string, layers: Style["spec"]["layers"], isDefault = false): Style {
  return {
    id,
    layerId: "l",
    name: id,
    spec: { layers },
    isDefault,
    usedBy: 0,
    createdAt: "",
    updatedAt: "",
  };
}

const roadsStyles = [
  style("roads-default", [{ id: "line", type: "line", paint: { "line-color": "#333" } }], true),
  style("roads-wide", [
    { id: "casing", type: "line", paint: { "line-width": 6 } },
    { id: "line", type: "line", paint: { "line-width": 4 } },
  ]),
];
const parksStyles = [
  style("parks-default", [{ id: "fill", type: "fill", paint: { "fill-color": "#0a0" } }], true),
];

const source = (slug: string): SourceSpec => ({
  type: "vector",
  tiles: [`http://localhost/ogc/collections/${slug}/tiles/WebMercatorQuad/{z}/{y}/{x}`],
  minzoom: 0,
  maxzoom: 14,
});
const SOURCES = { "karta:roads": source("roads"), "karta:parks": source("parks") };

const input = (overrides: Partial<OverlayLayerInput> & { slug: string }): OverlayLayerInput => ({
  styleId: null,
  visible: true,
  opacity: 1,
  filter: null,
  styles: overrides.slug === "roads" ? roadsStyles : parksStyles,
  ...overrides,
});

describe("buildOverlay", () => {
  it("keeps the draft's order, bottom first, with namespaced ids and sources", () => {
    const overlay = buildOverlay([input({ slug: "parks" }), input({ slug: "roads" })], SOURCES);
    expect(overlay.layers.map((layer) => layer.id)).toEqual([
      "karta:parks:fill",
      "karta:roads:line",
    ]);
    expect(overlay.layers[1]).toMatchObject({ source: "karta:roads", "source-layer": "roads" });
    expect(Object.keys(overlay.sources)).toEqual(["karta:parks", "karta:roads"]);

    const reversed = buildOverlay([input({ slug: "roads" }), input({ slug: "parks" })], SOURCES);
    expect(reversed.layers.map((layer) => layer.id)).toEqual([
      "karta:roads:line",
      "karta:parks:fill",
    ]);
  });

  it("joins the map's filter to each style layer's own, but not to a background (D-175)", () => {
    const styles = [
      style(
        "s",
        [
          { id: "back", type: "background" },
          { id: "all", type: "line" },
          { id: "main", type: "line", filter: ["==", "kind", "main"] },
        ],
        true,
      ),
    ];
    const lanes = [">", ["get", "lanes"], 2];
    const { layers } = buildOverlay([input({ slug: "roads", styles, filter: lanes })], SOURCES);
    expect(layers.map((layer) => layer.filter)).toEqual([
      undefined,
      lanes,
      // In the deprecated syntax before: MapLibre takes no mix.
      ["all", ["==", ["get", "kind"], "main"], lanes],
    ]);
  });

  it("uses the chosen style, else the default", () => {
    const chosen = buildOverlay([input({ slug: "roads", styleId: "roads-wide" })], SOURCES);
    expect(chosen.layers.map((layer) => layer.id)).toEqual([
      "karta:roads:casing",
      "karta:roads:line",
    ]);
    const gone = buildOverlay([input({ slug: "roads", styleId: "deleted" })], SOURCES);
    expect(gone.layers.map((layer) => layer.id)).toEqual(["karta:roads:line"]);
    expect(gone.layers[0]?.paint).toEqual({ "line-color": "#333" });
  });

  it("falls back to the server's layers when the layer has no style", () => {
    const overlay = buildOverlay(
      [input({ slug: "parks", styles: [], fallback: [{ id: "start", type: "fill" }] })],
      SOURCES,
    );
    expect(overlay.layers.map((layer) => layer.id)).toEqual(["karta:parks:start"]);
  });

  it("hides every style layer of a hidden map layer", () => {
    const overlay = buildOverlay(
      [input({ slug: "roads", styleId: "roads-wide", visible: false })],
      SOURCES,
    );
    for (const layer of overlay.layers) expect(layer.layout).toEqual({ visibility: "none" });
  });

  it("multiplies the opacity into each style layer", () => {
    const overlay = buildOverlay(
      [input({ slug: "parks", opacity: 0.5 }), input({ slug: "roads", opacity: 0.25 })],
      SOURCES,
    );
    expect(overlay.layers[0]?.paint).toEqual({ "fill-color": "#0a0", "fill-opacity": 0.5 });
    expect(overlay.layers[1]?.paint).toEqual({ "line-color": "#333", "line-opacity": 0.25 });
  });

  it("reports layers without a source or a style, and draws the rest", () => {
    const overlay = buildOverlay(
      [input({ slug: "rivers", styles: parksStyles }), input({ slug: "parks", styles: [] })],
      SOURCES,
    );
    expect(overlay.layers).toEqual([]);
    expect(overlay.missing).toEqual(["rivers", "parks"]);
  });

  it("gives a style MapLibre accepts", () => {
    const overlay = buildOverlay(
      [
        input({ slug: "parks", opacity: 0.5, visible: false }),
        input({ slug: "roads", styleId: "roads-wide", opacity: 0.7 }),
      ],
      SOURCES,
    );
    expect(
      validateStyleMin({ version: 8, sources: overlay.sources, layers: overlay.layers }),
    ).toEqual([]);
  });
});

function fakeMap(layerIds: string[], sources: Record<string, unknown>) {
  const state = {
    layers: layerIds.map((id) => ({ id, type: id === "labels" ? "symbol" : "fill" })),
    sources: { ...sources },
  };
  return {
    state,
    getStyle: () => ({ layers: [...state.layers], sources: { ...state.sources } }),
    removeLayer: vi.fn((id: string) => {
      state.layers = state.layers.filter((layer) => layer.id !== id);
    }),
    addLayer: vi.fn((layer: { id: string }, before?: string) => {
      const at = state.layers.findIndex((item) => item.id === before);
      state.layers.splice(at === -1 ? state.layers.length : at, 0, { id: layer.id, type: "line" });
    }),
    removeSource: vi.fn((id: string) => {
      delete state.sources[id];
    }),
    addSource: vi.fn((id: string, spec: unknown) => {
      state.sources[id] = spec;
    }),
  };
}

describe("applyOverlay", () => {
  it("replaces the karta layers on top of the basemap and keeps unchanged sources", () => {
    const map = fakeMap(["background", "karta:roads:line", "karta:old:fill", "labels"], {
      basemap: { type: "vector" },
      "karta:roads": SOURCES["karta:roads"],
      "karta:old": source("old"),
    });
    const overlay: Overlay = buildOverlay(
      [input({ slug: "parks" }), input({ slug: "roads" })],
      SOURCES,
    );
    expect(applyOverlay(map, overlay)).toBe(0);
    expect(map.state.layers.map((layer) => layer.id)).toEqual([
      "background",
      "labels",
      "karta:parks:fill",
      "karta:roads:line",
    ]);
    expect(map.removeSource).toHaveBeenCalledTimes(1);
    expect(map.removeSource).toHaveBeenCalledWith("karta:old");
    expect(map.addSource).toHaveBeenCalledTimes(1);
    expect(map.addSource).toHaveBeenCalledWith("karta:parks", SOURCES["karta:parks"]);
    expect(Object.keys(map.state.sources).sort()).toEqual([
      "basemap",
      "karta:parks",
      "karta:roads",
    ]);
  });

  it("draws the map's own style of a layer, under the basemap's names", () => {
    const map = fakeMap(["background", "labels"], {});
    const own = { layers: [{ id: "dots", type: "circle" }] };
    const overlay = buildOverlay(
      [input({ slug: "parks", style: own, below: "names" }), input({ slug: "roads" })],
      SOURCES,
    );
    applyOverlay(map, overlay);
    expect(map.state.layers.map((layer) => layer.id)).toEqual([
      "background",
      "karta:parks:dots",
      "labels",
      "karta:roads:line",
    ]);
  });

  it("counts layers MapLibre refuses and adds the rest", () => {
    const map = fakeMap([], {});
    map.addLayer.mockImplementationOnce(() => {
      throw new Error("invalid");
    });
    const failed = applyOverlay(
      map,
      buildOverlay([input({ slug: "roads", styleId: "roads-wide" })], SOURCES),
    );
    expect(failed).toBe(1);
    expect(map.state.layers.map((layer) => layer.id)).toEqual(["karta:roads:line"]);
    expect(map.addLayer).toHaveBeenCalledTimes(2);
  });
});
