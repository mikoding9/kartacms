import type { MapGeoJSONFeature, Map as MapLibreMap, Point } from "maplibre-gl";
import { describe, expect, it, vi } from "vitest";
import { featuresAt } from "./featuresAt.ts";

const feature = (id: string, type: string, x = 0, radius = 5) =>
  ({
    id,
    layer: { id, type, paint: { "circle-radius": radius, "circle-stroke-width": 1 } },
    geometry: { type: "Point", coordinates: [x, 0] },
  }) as unknown as MapGeoJSONFeature;

/** One degree is one pixel. */
function fakeMap(projection: string, exact: MapGeoJSONFeature[], box: MapGeoJSONFeature[]) {
  const query = vi.fn((where: unknown) => (Array.isArray(where) ? box : exact));
  const map = {
    queryRenderedFeatures: query,
    getProjection: () => ({ type: projection }),
    getLayersOrder: () => ["land", "low", "top"],
    project: ([x, y]: [number, number]) => ({ x, y }),
  } as unknown as MapLibreMap;
  return { map, query };
}
const at = { x: 0, y: 0 } as Point;
const ids = (features: MapGeoJSONFeature[]) => features.map(({ id }) => id);

describe("featuresAt", () => {
  it("asks once on a flat map", () => {
    const { map, query } = fakeMap("mercator", [feature("low", "circle")], []);
    expect(ids(featuresAt(map, at))).toEqual(["low"]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("finds the outer part of a circle on the globe, in the order drawn", () => {
    const land = feature("land", "fill");
    const low = feature("low", "circle", 2);
    const top = feature("top", "circle", 20, 20);
    const { map } = fakeMap("globe", [low, land], [land, low, top]);
    expect(ids(featuresAt(map, at))).toEqual(["top", "low", "land"]);
  });

  it("leaves out what is only near", () => {
    const land = feature("land", "fill");
    const { map } = fakeMap("globe", [], [land, feature("top", "circle", 27, 20)]);
    expect(featuresAt(map, at)).toEqual([]);
  });
});
