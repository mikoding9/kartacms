import { validateStyleMin } from "karta-test-style-spec";
import { describe, expect, it } from "vitest";
import type { StyleLayer } from "../api/types.ts";
import { applyOpacity, multiplyOpacity } from "./opacity.ts";

/** Validates layers in a minimal style with one vector source. */
function validate(layers: StyleLayer[]) {
  return validateStyleMin({
    version: 8,
    sources: { s: { type: "vector", tiles: ["https://example.org/{z}/{x}/{y}"] } },
    layers: layers.map((layer) => ({ ...layer, source: "s", "source-layer": "l" })),
  });
}

describe("multiplyOpacity", () => {
  it("multiplies a number", () => {
    expect(multiplyOpacity(0.8, 0.5)).toBeCloseTo(0.4);
  });

  it("wraps a plain expression", () => {
    const expr = ["get", "alpha"];
    expect(multiplyOpacity(expr, 0.5)).toEqual(["*", ["get", "alpha"], 0.5]);
  });

  it("wraps an interpolate whose input is not the zoom", () => {
    const expr = ["interpolate", ["linear"], ["get", "n"], 0, 0.2, 10, 1];
    expect(multiplyOpacity(expr, 0.5)).toEqual(["*", expr, 0.5]);
  });

  it("multiplies each output of a zoom interpolate", () => {
    expect(multiplyOpacity(["interpolate", ["linear"], ["zoom"], 5, 0.2, 12, 0.8], 0.5)).toEqual([
      "interpolate",
      ["linear"],
      ["zoom"],
      5,
      0.1,
      12,
      0.4,
    ]);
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

  it("multiplies each output of a zoom step, keeping the stops", () => {
    expect(multiplyOpacity(["step", ["zoom"], 0.2, 8, 0.6, 12, 1], 0.5)).toEqual([
      "step",
      ["zoom"],
      0.1,
      8,
      0.3,
      12,
      0.5,
    ]);
  });

  it("recurses into outputs that are expressions", () => {
    const nested = [
      "interpolate",
      ["linear"],
      ["zoom"],
      5,
      ["case", ["has", "a"], 0.4, 0.8],
      12,
      ["step", ["get", "n"], 0.2, 10, 0.6],
    ];
    expect(multiplyOpacity(nested, 0.5)).toEqual([
      "interpolate",
      ["linear"],
      ["zoom"],
      5,
      ["*", ["case", ["has", "a"], 0.4, 0.8], 0.5],
      12,
      ["*", ["step", ["get", "n"], 0.2, 10, 0.6], 0.5],
    ]);
  });

  it("multiplies each stop of a legacy function", () => {
    expect(
      multiplyOpacity(
        {
          base: 1,
          stops: [
            [5, 0.2],
            [10, 1],
          ],
        },
        0.5,
      ),
    ).toEqual({
      base: 1,
      stops: [
        [5, 0.1],
        [10, 0.5],
      ],
    });
    expect(
      multiplyOpacity(
        { property: "n", type: "interval", stops: [[{ zoom: 1, value: 0 }, 0.4]], default: 1 },
        0.5,
      ),
    ).toEqual({
      property: "n",
      type: "interval",
      stops: [[{ zoom: 1, value: 0 }, 0.2]],
      default: 0.5,
    });
  });
});

describe("applyOpacity", () => {
  it("changes nothing at opacity 1", () => {
    const layer = { id: "f", type: "fill", paint: { "fill-opacity": 0.5 } };
    expect(applyOpacity(layer, 1)).toBe(layer);
  });

  it("adds missing properties as the default 1 × opacity", () => {
    expect(applyOpacity({ id: "f", type: "fill", paint: { "fill-color": "#f00" } }, 0.5)).toEqual({
      id: "f",
      type: "fill",
      paint: { "fill-color": "#f00", "fill-opacity": 0.5 },
    });
    expect(applyOpacity({ id: "l", type: "line" }, 0.3)).toEqual({
      id: "l",
      type: "line",
      paint: { "line-opacity": 0.3 },
    });
  });

  it("touches only the properties of the layer's type", () => {
    const circle = applyOpacity({ id: "c", type: "circle", paint: { "circle-opacity": 0.8 } }, 0.5);
    expect(circle.paint).toEqual({ "circle-opacity": 0.4, "circle-stroke-opacity": 0.5 });
    const symbol = applyOpacity(
      { id: "s", type: "symbol", layout: { "text-field": ["get", "name"] } },
      0.5,
    );
    expect(symbol.paint).toEqual({ "icon-opacity": 0.5, "text-opacity": 0.5 });
    expect(applyOpacity({ id: "x", type: "fill-extrusion" }, 0.5).paint).toEqual({
      "fill-extrusion-opacity": 0.5,
    });
    expect(applyOpacity({ id: "h", type: "heatmap" }, 0.5).paint).toEqual({
      "heatmap-opacity": 0.5,
    });
    const background = { id: "b", type: "background" };
    expect(applyOpacity(background, 0.5)).toBe(background);
  });

  it("does not mutate its input", () => {
    const layer = { id: "f", type: "fill", paint: { "fill-opacity": 0.5 } };
    applyOpacity(layer, 0.5);
    expect(layer.paint).toEqual({ "fill-opacity": 0.5 });
  });

  it("gives layers MapLibre accepts", () => {
    const layers: StyleLayer[] = [
      { id: "n", type: "fill", paint: { "fill-opacity": 0.6 } },
      {
        id: "z",
        type: "line",
        paint: { "line-opacity": ["interpolate", ["linear"], ["zoom"], 5, 0.2, 12, 1] },
      },
      { id: "st", type: "circle", paint: { "circle-opacity": ["step", ["zoom"], 0, 10, 1] } },
      {
        id: "d",
        type: "circle",
        paint: { "circle-stroke-opacity": ["match", ["get", "k"], "a", 1, 0.5] },
      },
      {
        id: "nested",
        type: "fill",
        paint: {
          "fill-opacity": [
            "interpolate",
            ["linear"],
            ["zoom"],
            5,
            ["case", ["has", "a"], 0.4, 0.8],
            12,
            1,
          ],
        },
      },
      {
        id: "legacy",
        type: "line",
        paint: {
          "line-opacity": {
            stops: [
              [5, 0.2],
              [10, 1],
            ],
          },
        },
      },
      { id: "sym", type: "symbol", layout: { "text-field": ["get", "name"] } },
    ];
    const result = layers.map((layer) => applyOpacity(layer, 0.4));
    expect(validate(result)).toEqual([]);
  });
});
