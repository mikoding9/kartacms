import type { MapGeoJSONFeature } from "maplibre-gl";
import { describe, expect, it } from "vitest";
import { nearestFirst } from "./nearestFirst.ts";

const feature = (id: string, type: string, ...places: number[]) =>
  ({
    id,
    layer: { type },
    geometry:
      places.length === 1
        ? { type: "Point", coordinates: [places[0], 0] }
        : { type: "MultiPoint", coordinates: places.map((x) => [x, 0]) },
  }) as unknown as MapGeoJSONFeature;
/** One degree is one pixel. */
const map = { project: ([x, y]: [number, number]) => ({ x, y }) } as never;

describe("nearestFirst (D-234)", () => {
  it("puts the point of a heat map that is nearest first, and leaves the rest where it was", () => {
    const found = [
      feature("circle", "circle", 9),
      feature("far", "heatmap", 20),
      feature("near", "heatmap", -2),
      feature("many", "heatmap", 40, 5),
      feature("land", "fill", 0),
    ];
    expect(nearestFirst(map, { x: 0, y: 0 }, found).map(({ id }) => id)).toEqual([
      "circle",
      "near",
      "many",
      "far",
      "land",
    ]);
  });

  it("changes nothing without a heat map", () => {
    const found = [feature("b", "circle", 9), feature("a", "circle", 1)];
    expect(nearestFirst(map, { x: 0, y: 0 }, found)).toBe(found);
  });
});
