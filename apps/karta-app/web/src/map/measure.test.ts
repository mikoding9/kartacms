import { describe, expect, it } from "vitest";
import { formatMeasure, measure } from "./measure.ts";

describe("measure (D-153)", () => {
  it("measures a polygon's area without its holes", () => {
    // About 111 km × 111 km at the equator.
    const square = [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
      [0, 0],
    ];
    const area = measure({ type: "Polygon", coordinates: [square] });
    expect(area?.kind).toBe("area");
    expect((area?.value ?? 0) / 1e6).toBeCloseTo(12364, -2);
    const hole = [
      [0.25, 0.25],
      [0.75, 0.25],
      [0.75, 0.75],
      [0.25, 0.75],
      [0.25, 0.25],
    ];
    const holed = measure({ type: "Polygon", coordinates: [square, hole] });
    expect(holed?.value).toBeLessThan(area?.value ?? 0);
  });

  it("measures a line's length", () => {
    const line = measure({
      type: "LineString",
      coordinates: [
        [0, 0],
        [0, 1],
      ],
    });
    expect(line?.kind).toBe("length");
    expect((line?.value ?? 0) / 1000).toBeCloseTo(111.2, 0);
  });

  it("has nothing to say about points, and words sizes by scale", () => {
    expect(measure({ type: "Point", coordinates: [1, 2] })).toBeNull();
    expect(measure(null)).toBeNull();
    expect(formatMeasure({ kind: "area", value: 79.04 })).toBe("79 m²");
    expect(formatMeasure({ kind: "area", value: 3_210_000 })).toBe("3.21 km²");
    expect(formatMeasure({ kind: "length", value: 850 })).toBe("850 m");
    expect(formatMeasure({ kind: "length", value: 12_400 })).toBe("12.4 km");
    expect(formatMeasure(null)).toBeNull();
  });
});
