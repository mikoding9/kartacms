import { describe, expect, it } from "vitest";
import { type CheckedLayer, checkMap, contrast } from "./check.js";

const layer = (over: Partial<CheckedLayer> = {}): CheckedLayer => ({
  id: "a",
  title: "Trees",
  attributes: [],
  attribution: "The town",
  extent: [10, 50, 11, 51],
  spec: { layers: [{ id: "dots", type: "circle" }] },
  visible: true,
  opacity: 1,
  ...over,
});
const labels = (paint: object, layout: object = {}) =>
  layer({
    spec: {
      layers: [
        {
          id: "names",
          type: "symbol",
          layout: { "text-field": "x", "text-font": ["Noto Sans Regular"], ...layout },
          paint,
        },
      ],
    },
  });
const HALO = { "text-color": "#000", "text-halo-color": "#fff", "text-halo-width": 1 };
const check = (layers: CheckedLayer[], over: object = {}) =>
  checkMap({ view: null, design: null, layers, ...over }).map((f) => `${f.level}: ${f.message}`);

describe("check_map", () => {
  it("finds nothing wrong with a good map", () => {
    expect(check([layer(), labels(HALO)])).toEqual([]);
  });

  it("knows WCAG's contrast, and leaves expressions alone", () => {
    expect(contrast("#000", "white")).toBeCloseTo(21);
    expect(contrast("#777", "#fff")).toBeCloseTo(4.48, 1);
    expect(contrast(["get", "colour"], "#fff")).toBeUndefined();
    expect(contrast("transparent", "#fff")).toBeUndefined();
  });

  it.each([
    [[labels({ ...HALO, "text-color": "#eee" })], "problem", "colour of their halo"],
    [[labels(HALO, { "text-size": 7 })], "problem", "7 pixels"],
    [[labels({})], "hint", "no halo"],
    [[labels(HALO, { "text-font": undefined })], "hint", "no font"],
    [[layer({ attribution: null })], "hint", "names no source"],
    [[layer({ opacity: 0.1 })], "problem", "opacity"],
    [[layer({ visible: false })], "problem", "hidden"],
    [[], "problem", "no layers"],
  ])("finds what is hard to see or missing (%#)", (layers, level, message) => {
    const found = check(layers);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(new RegExp(`^${level}: .*${message}`));
  });

  it("finds a view far from the layers, and says nothing where a place is unknown", () => {
    const view = { center: [-70, -30], zoom: 8 };
    expect(check([layer()], { view }).join()).toContain("far from");
    expect(check([layer(), layer({ extent: null })], { view })).toEqual([]);
    expect(check([layer()], { view: { center: [12, 50], zoom: 8 } })).toEqual([]);
  });
});
