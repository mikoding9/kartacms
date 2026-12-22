import { describe, expect, it } from "vitest";
import {
  distance,
  formatArea,
  formatDistance,
  lineLength,
  measureGeoJson,
  measureText,
  ringArea,
} from "./measure.ts";

describe("measuring (D-136)", () => {
  it("measures great-circle distances", () => {
    // A degree of latitude, and of longitude on the equator: 2πR / 360.
    expect(distance([0, 0], [0, 1])).toBeCloseTo(111_195, 0);
    expect(distance([0, 0], [1, 0])).toBeCloseTo(111_195, 0);
    // Berlin to Paris, about 877.5 km on the sphere (878 km on the ellipsoid).
    expect(distance([13.405, 52.52], [2.3522, 48.8566]) / 1000).toBeCloseTo(877.5, 0);
    expect(
      lineLength([
        [0, 0],
        [0, 1],
        [0, 2],
      ]),
    ).toBeCloseTo(222_390, 0);
    expect(lineLength([[0, 0]])).toBe(0);
  });

  it("measures spherical areas, whichever way round", () => {
    const square: [number, number][] = [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ];
    // About 12 364 km² near the equator.
    expect(ringArea(square) / 1e6).toBeCloseTo(12_364, -1);
    expect(ringArea([...square].reverse())).toBeCloseTo(ringArea(square), 3);
    expect(ringArea(square.slice(0, 2))).toBe(0);
  });

  it("formats in m and km, m², ha and km²", () => {
    expect(formatDistance(4.25)).toBe("4.3 m");
    expect(formatDistance(850.4)).toBe("850 m");
    expect(formatDistance(1240)).toBe("1.24 km");
    expect(formatDistance(152_340)).toBe("152.3 km");
    expect(formatArea(450)).toBe("450 m²");
    expect(formatArea(23_500)).toBe("2.35 ha");
    expect(formatArea(12_400_000)).toBe("12.40 km²");
  });

  it("says nothing until there is something to measure", () => {
    expect(measureText("distance", [[0, 0]])).toBeNull();
    expect(
      measureText("area", [
        [0, 0],
        [1, 0],
      ]),
    ).toBeNull();
    expect(
      measureText("distance", [
        [0, 0],
        [0, 1],
      ]),
    ).toBe("111.2 km");
  });

  it("draws the points with a line, or a closed polygon for an area", () => {
    const types = (fc: GeoJSON.FeatureCollection) => fc.features.map((f) => f.geometry.type);
    expect(
      types(
        measureGeoJson("distance", [
          [0, 0],
          [1, 1],
        ]),
      ),
    ).toEqual(["LineString", "Point", "Point"]);
    expect(
      types(
        measureGeoJson("area", [
          [0, 0],
          [1, 1],
        ]),
      ),
    ).toEqual(["LineString", "Point", "Point"]);
    const area = measureGeoJson("area", [
      [0, 0],
      [1, 0],
      [1, 1],
    ]);
    expect(area.features[0]?.geometry).toEqual({
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 0],
        ],
      ],
    });
  });
});
