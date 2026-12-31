import type { MapGeoJSONFeature, Map as MapLibreMap, Popup } from "maplibre-gl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { beyondEdge, followPointer, HOVER_SOURCE } from "./interaction.ts";
import type { ViewerLayer } from "./style.ts";

describe("a popup at the edge of a phone", () => {
  it("says how far the map has to move for all of it to show", () => {
    const phone = { left: 0, right: 390 };
    expect(beyondEdge({ left: 40, right: 340 }, phone)).toBe(0);
    expect(beyondEdge({ left: 110, right: 410 }, phone)).toBe(28);
    expect(beyondEdge({ left: -60, right: 240 }, phone)).toBe(-68);
    // No room for all of it: from its beginning.
    expect(beyondEdge({ left: 100, right: 500 }, phone)).toBe(92);
  });
});

const layer = {
  layerId: "1",
  slug: "blocks",
  styleLayerIds: ["karta:blocks:raised", "karta:blocks:label"],
  interaction: { hover: "highlight" },
} as unknown as ViewerLayer;
const geometry = { type: "Polygon", coordinates: [] };
const feature = (id: number | undefined, type: string, paint: object = {}) =>
  ({
    id,
    properties: {},
    geometry,
    layer: { id: `karta:blocks:${type === "symbol" ? "label" : "raised"}`, type, paint },
  }) as unknown as MapGeoJSONFeature;

/** Points at `under` on a map that draws `drawn`; answers what is lit, which layers were added, and the lines' offset. */
function point(under: MapGeoJSONFeature[], drawn: MapGeoJSONFeature[]) {
  const on = new Map<string, (event: unknown) => void>();
  const setData = vi.fn();
  const setPaintProperty = vi.fn();
  const added: { id: string }[] = [];
  const container = document.createElement("div");
  const map = {
    getProjection: () => undefined,
    getLayersOrder: () => layer.styleLayerIds,
    getLayer: (id: string) =>
      layer.styleLayerIds.includes(id) || id === "viewer-hover-line"
        ? { id }
        : added.find((one) => one.id === id),
    setPaintProperty,
    addLayer: (one: { id: string }) => added.push(one),
    getSource: (id: string) => (id === HOVER_SOURCE ? { setData } : undefined),
    getCanvas: () => container,
    getCanvasContainer: () => container,
    queryRenderedFeatures: (first: { x?: number }) => (first.x === undefined ? drawn : under),
    on: (type: string, run: (event: unknown) => void) => on.set(type, run),
    off: () => {},
  } as unknown as MapLibreMap;
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => {
    run();
    return 1;
  });
  const stop = followPointer(
    // Never opened: the layer has no hover text.
    class {} as unknown as typeof Popup,
    map,
    () => [layer],
    () => false,
  );
  on.get("mousemove")?.({ point: { x: 1, y: 1 }, lngLat: { lng: 0, lat: 0 } });
  on.get("mousemove")?.({ point: { x: 2, y: 1 }, lngLat: { lng: 0, lat: 0 } });
  stop();
  expect(setData).toHaveBeenCalledTimes(1);
  return {
    lit: setData.mock.calls[0]?.[0].features,
    added: added.map(({ id }) => id),
    offset: setPaintProperty.mock.lastCall,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("what lights up under the pointer", () => {
  const paint = { "fill-extrusion-height": 12, "fill-extrusion-base": 3 };
  const raised = feature(7, "fill-extrusion", paint);
  const label = feature(7, "symbol");
  const high = { type: "Feature", properties: { base: 3, height: 12 }, geometry };

  it("is a raised shape as high as it is drawn (D-234)", () => {
    const { lit, added } = point([raised], [raised, label, feature(8, "fill-extrusion", paint)]);
    expect(lit).toEqual([high]);
    expect(added).toEqual(["viewer-hover-raised"]);
  });

  it("is the raised shape under its label too", () => {
    expect(point([label, raised], [label, raised]).lit).toEqual([high]);
  });

  it("is the shape that was found where the tiles have no ids", () => {
    expect(point([feature(undefined, "fill-extrusion", paint)], []).lit).toEqual([high]);
  });

  it("is flat for any other, without a 3D layer", () => {
    const land = feature(7, "fill");
    expect(point([land], [land])).toMatchObject({
      lit: [{ type: "Feature", properties: {}, geometry }],
      added: [],
    });
  });

  it("is lit once where a fill and its outline both draw it", () => {
    const outline = feature(7, "line");
    expect(point([feature(7, "fill")], [feature(7, "fill"), outline]).lit).toHaveLength(1);
  });

  it("lies beside a line's place, with the offset of the line under the pointer (D-232)", () => {
    const beside = feature(7, "line", { "line-offset": -6 });
    expect(point([beside], [beside]).offset).toEqual(["viewer-hover-line", "line-offset", -6]);
    // Set for each: another has none of its own.
    const plain = feature(7, "line", { "line-width": 2 });
    expect(point([plain], [plain]).offset).toEqual(["viewer-hover-line", "line-offset", 0]);
  });
});
