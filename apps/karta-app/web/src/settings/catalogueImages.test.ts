import { describe, expect, it } from "vitest";
import { fitInside } from "./catalogueImages.ts";

describe("the size of a catalogue picture (D-199)", () => {
  it("makes a photo smaller, never larger, and keeps its shape", () => {
    const box = { width: 1920, height: 1200 };
    expect(fitInside({ width: 6000, height: 4000 }, box, false)).toEqual({
      width: 1800,
      height: 1200,
    });
    expect(fitInside({ width: 300, height: 100 }, box, false)).toEqual({ width: 300, height: 100 });
  });

  it("draws an SVG as large as the box", () => {
    const box = { width: 800, height: 200 };
    expect(fitInside({ width: 40, height: 20 }, box, true)).toEqual({ width: 400, height: 200 });
  });
});
