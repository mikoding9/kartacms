import { describe, expect, it } from "vitest";
import { clipToTile } from "./clipToTile.ts";

const box = (west: number, south: number, east: number, north: number) => [
  [west, south],
  [east, south],
  [east, north],
  [west, north],
  [west, south],
];
/** West, south, east and north of all points. */
function bounds(geometry: ReturnType<typeof clipToTile>) {
  if (geometry?.type !== "MultiPolygon") throw new Error("not areas");
  const points = geometry.coordinates.flat(2);
  const [xs, ys] = [points.map((p) => p[0] as number), points.map((p) => p[1] as number)];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(
    (n) => Math.round(n * 1e6) / 1e6,
  );
}

describe("an area cut at its tile's edge", () => {
  it("meets its other piece and doesn't lie over it", () => {
    // Zoom 1: the tiles meet at 0, 0. Each has a strip of the other's.
    const west = { type: "Polygon" as const, coordinates: [box(-20, 10, 5, 30)] };
    const east = { type: "Polygon" as const, coordinates: [box(-5, 10, 20, 30)] };
    expect(bounds(clipToTile(west, 1, 0, 0))).toEqual([-20, 10, 0, 30]);
    expect(bounds(clipToTile(east, 1, 1, 0))).toEqual([0, 10, 20, 30]);
    const across = { type: "Polygon" as const, coordinates: [box(10, -20, 20, 30)] };
    expect(bounds(clipToTile(across, 1, 1, 0))).toEqual([10, 0, 20, 30]);
    expect(bounds(clipToTile(across, 1, 1, 1))).toEqual([10, -20, 20, 0]);
  });

  it("follows a slanted edge as the map draws it, straight in Web Mercator", () => {
    const slanted = {
      type: "Polygon" as const,
      coordinates: [
        [
          [-10, 0],
          [10, 60],
          [10, 0],
          [-10, 0],
        ],
      ],
    };
    // Half way in Web Mercator lies north of half way in degrees.
    expect(bounds(clipToTile(slanted, 1, 0, 0))[3]).toBeCloseTo(35.264, 2);
  });

  it("keeps a hole, and drops a part that lies in the other tile", () => {
    const geometry = {
      type: "MultiPolygon" as const,
      coordinates: [[box(10, 10, 40, 40), box(20, 20, 30, 30)], [box(-9, 10, -3, 20)]],
    };
    const cut = clipToTile(geometry, 1, 1, 0);
    expect(cut?.type === "MultiPolygon" && cut.coordinates.map((rings) => rings.length)).toEqual([
      2,
    ]);
    expect(clipToTile({ type: "Polygon", coordinates: [box(-9, 10, -3, 20)] }, 1, 1, 0)).toBeNull();
  });

  it("leaves lines and points alone", () => {
    const line = {
      type: "LineString" as const,
      coordinates: [
        [-5, 1],
        [5, 1],
      ],
    };
    expect(clipToTile(line, 1, 0, 0)).toBe(line);
  });
});
