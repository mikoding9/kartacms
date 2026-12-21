import {
  type LayerSpecification,
  type StyleSpecification,
  validateStyleMin,
} from "@maplibre/maplibre-gl-style-spec";
import { describe, expect, it } from "vitest";
import { applyOpacity, multiplyOpacity, OPACITY_PROPERTIES } from "./opacity.js";

/** Errors MapLibre reports for a style holding these layers on one vector source. */
function validate(layers: unknown[]): string[] {
  const style = {
    version: 8,
    glyphs: "https://example.test/fonts/{fontstack}/{range}.pbf",
    sources: {
      v: { type: "vector", tiles: ["https://example.test/{z}/{x}/{y}.pbf"] },
      r: { type: "raster", tiles: ["https://example.test/{z}/{x}/{y}.png"] },
    },
    layers,
  } as StyleSpecification;
  return validateStyleMin(style).map((e) => e.message);
}

const on = (layer: Record<string, unknown>) =>
  ({
    ...layer,
    source: layer.type === "raster" ? "r" : "v",
    ...(layer.type === "raster" ? {} : { "source-layer": "x" }),
  }) as unknown as LayerSpecification;

describe("multiplyOpacity", () => {
  it("multiplies a number", () => {
    expect(multiplyOpacity(0.8, 0.5)).toBe(0.4);
    expect(multiplyOpacity(1, 0)).toBe(0);
    expect(multiplyOpacity(0, 0.5)).toBe(0);
  });

  it("uses the default of 1 when the property is absent", () => {
    expect(multiplyOpacity(undefined, 0.3)).toBe(0.3);
  });

  it("wraps a plain expression", () => {
    expect(multiplyOpacity(["get", "alpha"], 0.5)).toEqual(["*", ["get", "alpha"], 0.5]);
    const match = ["match", ["get", "kind"], "park", 0.9, 0.4];
    expect(multiplyOpacity(match, 0.5)).toEqual(["*", match, 0.5]);
  });

  it("wraps an interpolate whose input is not the zoom", () => {
    const byData = ["interpolate", ["linear"], ["get", "pop"], 0, 0.2, 1000, 1];
    expect(multiplyOpacity(byData, 0.5)).toEqual(["*", byData, 0.5]);
  });

  it("multiplies each output of a zoom interpolate, keeping it outermost", () => {
    expect(
      multiplyOpacity(["interpolate", ["linear"], ["zoom"], 5, 0.2, 10, 1, 15, 0.6], 0.5),
    ).toEqual(["interpolate", ["linear"], ["zoom"], 5, 0.1, 10, 0.5, 15, 0.3]);
    expect(
      multiplyOpacity(["interpolate", ["exponential", 2], ["zoom"], 0, 1, 22, 0.5], 0.5),
    ).toEqual(["interpolate", ["exponential", 2], ["zoom"], 0, 0.5, 22, 0.25]);
    expect(multiplyOpacity(["interpolate-hcl", ["linear"], ["zoom"], 0, 1, 10, 0.5], 0.5)).toEqual([
      "interpolate-hcl",
      ["linear"],
      ["zoom"],
      0,
      0.5,
      10,
      0.25,
    ]);
  });

  it("multiplies each output of a zoom step", () => {
    expect(multiplyOpacity(["step", ["zoom"], 0, 8, 0.5, 12, 1], 0.5)).toEqual([
      "step",
      ["zoom"],
      0,
      8,
      0.25,
      12,
      0.5,
    ]);
  });

  it("recurses into outputs that are expressions themselves", () => {
    const nested = [
      "interpolate",
      ["linear"],
      ["zoom"],
      5,
      ["interpolate", ["linear"], ["get", "rank"], 0, 1, 10, 0.2],
      10,
      ["step", ["zoom"], 0.4, 12, 0.8],
      14,
      ["get", "alpha"],
    ];
    expect(multiplyOpacity(nested, 0.5)).toEqual([
      "interpolate",
      ["linear"],
      ["zoom"],
      5,
      ["*", ["interpolate", ["linear"], ["get", "rank"], 0, 1, 10, 0.2], 0.5],
      10,
      ["step", ["zoom"], 0.2, 12, 0.4],
      14,
      ["*", ["get", "alpha"], 0.5],
    ]);
  });

  it("multiplies each stop of a legacy function, and its default", () => {
    expect(
      multiplyOpacity(
        {
          stops: [
            [5, 0.2],
            [10, 1],
          ],
        },
        0.5,
      ),
    ).toEqual({
      stops: [
        [5, 0.1],
        [10, 0.5],
      ],
    });
    expect(
      multiplyOpacity(
        {
          type: "exponential",
          base: 1.5,
          property: "rank",
          default: 0.8,
          stops: [
            [{ zoom: 0, value: 1 }, 0.4],
            [{ zoom: 10, value: 5 }, 1],
          ],
        },
        0.5,
      ),
    ).toEqual({
      type: "exponential",
      base: 1.5,
      property: "rank",
      default: 0.4,
      stops: [
        [{ zoom: 0, value: 1 }, 0.2],
        [{ zoom: 10, value: 5 }, 0.5],
      ],
    });
  });

  it("turns a legacy identity function into an expression", () => {
    expect(multiplyOpacity({ type: "identity", property: "alpha" }, 0.5)).toEqual([
      "*",
      ["to-number", ["get", "alpha"], 1],
      0.5,
    ]);
  });

  it("leaves what it does not understand alone", () => {
    expect(multiplyOpacity("half", 0.5)).toBe("half");
    expect(multiplyOpacity({ foo: 1 }, 0.5)).toEqual({ foo: 1 });
  });
});

describe("applyOpacity", () => {
  it("multiplies every opacity property of each layer type, adding missing ones", () => {
    const cases: [Record<string, unknown>, Record<string, unknown>][] = [
      [
        { id: "f", type: "fill", paint: { "fill-color": "#f00", "fill-opacity": 0.8 } },
        { "fill-color": "#f00", "fill-opacity": 0.4 },
      ],
      [{ id: "e", type: "fill-extrusion" }, { "fill-extrusion-opacity": 0.5 }],
      [
        { id: "l", type: "line", paint: { "line-width": 2 } },
        { "line-width": 2, "line-opacity": 0.5 },
      ],
      [
        { id: "c", type: "circle", paint: { "circle-opacity": 0.6 } },
        { "circle-opacity": 0.3, "circle-stroke-opacity": 0.5 },
      ],
      [
        {
          id: "s",
          type: "symbol",
          layout: { "text-field": "x", "text-font": ["Noto Sans Regular"] },
          paint: { "text-opacity": ["step", ["zoom"], 0, 10, 1] },
        },
        { "text-opacity": ["step", ["zoom"], 0, 10, 0.5], "icon-opacity": 0.5 },
      ],
      [{ id: "h", type: "heatmap" }, { "heatmap-opacity": 0.5 }],
      [{ id: "r", type: "raster" }, { "raster-opacity": 0.5 }],
    ];
    for (const [layer, paint] of cases) {
      const result = applyOpacity(layer as { type: string }, 0.5) as Record<string, unknown>;
      expect(result.paint, String(layer.type)).toEqual(paint);
      expect(Object.keys(paint).sort()).toEqual(
        expect.arrayContaining([...(OPACITY_PROPERTIES[layer.type as string] ?? [])].sort()),
      );
    }
  });

  it("leaves layers without opacity properties, and an opacity of 1, unchanged", () => {
    const bg = { id: "b", type: "background", paint: { "background-color": "#fff" } };
    expect(applyOpacity(bg, 0.5)).toBe(bg);
    const fill = { id: "f", type: "fill", paint: { "fill-opacity": 0.8 } };
    expect(applyOpacity(fill, 1)).toBe(fill);
  });

  it("never mutates its input", () => {
    const layer = { id: "f", type: "fill", paint: { "fill-opacity": ["get", "a"] } };
    const before = structuredClone(layer);
    applyOpacity(layer, 0.5);
    expect(layer).toEqual(before);
  });

  it("gives results the MapLibre style spec accepts", () => {
    const layers = [
      { id: "f", type: "fill", paint: { "fill-opacity": 0.8 } },
      {
        id: "f2",
        type: "fill",
        paint: { "fill-opacity": ["interpolate", ["linear"], ["zoom"], 5, 0.2, 10, 1] },
      },
      { id: "f3", type: "fill", paint: { "fill-opacity": ["get", "alpha"] } },
      {
        id: "f4",
        type: "fill",
        paint: {
          "fill-opacity": [
            "interpolate",
            ["linear"],
            ["zoom"],
            5,
            ["match", ["get", "kind"], "park", 0.9, 0.4],
            10,
            ["step", ["get", "rank"], 0.2, 5, 1],
          ],
        },
      },
      {
        id: "f5",
        type: "fill",
        paint: {
          "fill-opacity": {
            stops: [
              [5, 0.2],
              [10, 1],
            ],
          },
        },
      },
      {
        id: "f6",
        type: "fill",
        paint: { "fill-opacity": { type: "identity", property: "alpha" } },
      },
      { id: "e", type: "fill-extrusion", paint: { "fill-extrusion-opacity": 0.9 } },
      {
        id: "l",
        type: "line",
        paint: { "line-opacity": ["case", ["has", "a"], 1, 0.5] },
      },
      { id: "c", type: "circle", paint: { "circle-stroke-opacity": ["step", ["zoom"], 0, 8, 1] } },
      {
        id: "s",
        type: "symbol",
        layout: { "text-field": ["get", "name"], "text-font": ["Noto Sans Regular"] },
        paint: { "icon-opacity": { stops: [[0, 1]] } },
      },
      { id: "h", type: "heatmap" },
      { id: "r", type: "raster", paint: { "raster-opacity": 0.7 } },
      { id: "b", type: "background" },
    ];
    expect(validate(layers.map(on))).toEqual([]);
    // The check is real: wrapping a zoom curve, the naive way, is refused.
    const zoomCurve = ["interpolate", ["linear"], ["zoom"], 5, 0.2, 10, 1];
    expect(
      validate([on({ id: "bad", type: "fill", paint: { "fill-opacity": ["*", zoomCurve, 0.5] } })]),
    ).not.toEqual([]);
    for (const o of [0, 0.35, 0.5]) {
      expect(validate(layers.map((l) => on(applyOpacity(l, o))))).toEqual([]);
    }
  });
});
