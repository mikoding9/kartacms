/** Size from a field and growth with zoom (styles/model.ts): what is written, and what MapLibre makes of it. */
import { createPropertyExpression, validateStyleMin } from "karta-test-style-spec";
import { describe, expect, it } from "vitest";
import type { StyleLayer } from "../api/types.ts";
import {
  circleRadius,
  type Drawing,
  defaultDrawing,
  defaultLabel,
  type EditorModel,
  type GeometryFamily,
  lineWidth,
  modelOf,
  modelToLayers,
  modelToSpec,
  readModel,
  type SizeSettings,
  visualState,
  type ZoomSettings,
} from "./model.ts";
import { previewLayers } from "./preview.ts";

const FAMILIES: GeometryFamily[] = ["point", "line", "polygon", "geometry"];
const SIZE: SizeSettings = { attribute: "mag", min: 4, max: 9, radius: [3, 16], width: [1, 8] };
const ZOOM: ZoomSettings = { from: 6, to: 14, factor: 3 };

const KINDS: Record<Drawing["kind"], Partial<Drawing>> = {
  simple: {},
  categorized: {
    kind: "categorized",
    categorized: {
      attribute: "kind",
      categories: [{ value: "a", color: "#ff0000" }],
      otherColor: "#999999",
    },
  },
  graduated: {
    kind: "graduated",
    graduated: {
      attribute: "depth",
      method: "quantile",
      classes: 3,
      ramp: "blues",
      breaks: [70, 300],
      colors: ["#111111", "#222222", "#333333"],
      noDataColor: "#cccccc",
    },
  },
};

/** Every colouring, with and without each control, a label and an icon. */
function combinations(family: GeometryFamily): [string, Drawing][] {
  const all: [string, Drawing][] = [];
  for (const [kind, colour] of Object.entries(KINDS)) {
    for (const size of [null, SIZE]) {
      for (const zoom of [null, ZOOM]) {
        for (const extra of ["plain", "label", "icon"]) {
          if (extra === "icon" && (kind !== "simple" || family === "line" || family === "polygon"))
            continue;
          const model: Drawing = {
            ...defaultDrawing(family),
            ...colour,
            ...(size ? { size } : {}),
            ...(zoom ? { zoom } : {}),
            ...(extra === "label" ? { label: defaultLabel("name", []) } : {}),
            ...(extra === "icon" ? { icon: { set: "default", name: "pin", size: 1 } } : {}),
          };
          all.push([`${kind}, ${size ? "size" : "-"}, ${zoom ? "zoom" : "-"}, ${extra}`, model]);
        }
      }
    }
  }
  return all;
}

function validate(layers: StyleLayer[]): string[] {
  const style = {
    version: 8,
    sources: { "karta:quakes": { type: "vector", tiles: ["http://localhost/t/{z}/{x}/{y}"] } },
    sprite: [{ id: "karta-default", url: "http://localhost/pub/sprites/default/1/sprite" }],
    glyphs: "http://localhost/pub/fonts/{fontstack}/{range}.pbf",
    layers: previewLayers("quakes", layers),
  };
  return validateStyleMin(style).map((error) => error.message);
}

const NUMBER = {
  type: "number",
  "property-type": "data-driven",
  expression: { interpolated: true, parameters: ["zoom", "feature"] },
};

/** The size MapLibre draws at a zoom for a feature's properties. */
function drawn(expression: unknown, zoom: number, properties: Record<string, unknown>) {
  const made = createPropertyExpression(expression, "layers[0].paint.size", NUMBER);
  expect(made.result).toBe("success");
  return made.value.evaluate({ zoom }, { properties });
}

const paintOf = (layers: StyleLayer[], id: string) =>
  (layers.find((layer) => layer.id === id)?.paint ?? {}) as Record<string, unknown>;
const layoutOf = (layers: StyleLayer[], id: string) =>
  (layers.find((layer) => layer.id === id)?.layout ?? {}) as Record<string, unknown>;

describe.each(FAMILIES)("every combination for %s", (family) => {
  it.each(combinations(family))("%s: MapLibre takes it, and the form reads it back", (_, model) => {
    const spec = modelToSpec(modelOf(model), family);
    expect(validate(spec.layers)).toEqual([]);
    const stored = JSON.parse(JSON.stringify(spec));
    expect(readModel(stored.metadata)).toEqual(modelOf(model));
    const state = visualState(stored, family);
    expect(state).toEqual({ kind: "model", model: modelOf(model), inferred: false });
    // The same model writes the same layers again.
    expect(modelToLayers(readModel(stored.metadata) as EditorModel, family)).toEqual(stored.layers);
  });
});

describe("size from a field", () => {
  const model: Drawing = { ...defaultDrawing("geometry"), size: SIZE };

  it("writes the radius by area and the width in proportion", () => {
    const value = ["to-number", ["coalesce", ["get", "mag"], 4], 4];
    expect(circleRadius(model)).toEqual([
      "interpolate",
      ["linear"],
      ["sqrt", ["max", 0, ["/", ["-", value, 4], ["-", 9, 4]]]],
      0,
      3,
      1,
      16,
    ]);
    expect(lineWidth(model)).toEqual(["interpolate", ["linear"], value, 4, 1, 9, 8]);
  });

  it("draws the ends, the middle, and what lies outside or is missing", () => {
    const radius = (properties: Record<string, unknown>) =>
      drawn(circleRadius(model), 3, properties);
    expect(radius({ mag: 4 })).toBe(3);
    expect(radius({ mag: 9 })).toBe(16);
    // A quarter of the way has half the largest circle's extra radius: area follows the value.
    expect(radius({ mag: 5.25 })).toBeCloseTo(9.5);
    expect(radius({ mag: 2 })).toBe(3);
    expect(radius({ mag: 12 })).toBe(16);
    expect(radius({})).toBe(3);
    expect(radius({ mag: null })).toBe(3);
    expect(radius({ mag: "unknown" })).toBe(3);
    // Published tiles carry a `numeric` column as text.
    expect(radius({ mag: "9" })).toBe(16);

    const width = (properties: Record<string, unknown>) => drawn(lineWidth(model), 3, properties);
    expect(width({ mag: 4 })).toBe(1);
    expect(width({ mag: 6.5 })).toBeCloseTo(4.5);
    expect(width({ mag: 9 })).toBe(8);
    expect(width({ mag: -1 })).toBe(1);
    expect(width({ mag: 99 })).toBe(8);
    expect(width({})).toBe(1);
  });

  it("draws small circles over large ones, and only when the size varies", () => {
    const layers = modelToLayers(modelOf(model), "geometry");
    expect(layoutOf(layers, "circle")).toEqual({
      "circle-sort-key": ["-", ["to-number", ["coalesce", ["get", "mag"], 4], 4]],
    });
    const plain = modelToLayers(modelOf(defaultDrawing("point")), "point");
    expect(plain[0]?.layout).toBeUndefined();
  });

  it("keeps the one size while no field is chosen or the range has no width", () => {
    for (const size of [
      { ...SIZE, attribute: "" },
      { ...SIZE, min: 5, max: 5 },
      { ...SIZE, min: 9, max: 4 },
    ]) {
      const layers = modelToLayers(modelOf({ ...defaultDrawing("geometry"), size }), "geometry");
      expect(paintOf(layers, "circle")["circle-radius"]).toBe(5);
      expect(paintOf(layers, "line")["line-width"]).toBe(2);
      expect(layers.find((layer) => layer.id === "circle")?.layout).toBeUndefined();
    }
  });

  it("leaves an icon at its one size", () => {
    const icon = { set: "default", name: "pin", size: 1.5 };
    const layers = modelToLayers(
      modelOf({ ...defaultDrawing("point"), size: SIZE, icon }),
      "point",
    );
    const [layer] = layers;
    expect(layer?.type).toBe("symbol");
    expect(layoutOf(layers, "icon")["icon-size"]).toBe(1.5);
  });
});

describe("growing with zoom", () => {
  it("multiplies every size at the second zoom", () => {
    const layers = modelToLayers(
      modelOf({ ...defaultDrawing("geometry"), strokeWidth: 1.5, zoom: ZOOM }),
      "geometry",
    );
    const curve = (from: number, to: number) => [
      "interpolate",
      ["linear"],
      ["zoom"],
      6,
      from,
      14,
      to,
    ];
    expect(paintOf(layers, "circle")["circle-radius"]).toEqual(curve(5, 15));
    expect(paintOf(layers, "circle")["circle-stroke-width"]).toEqual(curve(1.5, 4.5));
    expect(paintOf(layers, "line")["line-width"]).toEqual(curve(2, 6));
    expect(paintOf(layers, "outline")["line-width"]).toEqual(curve(1.5, 4.5));
    const icon = { set: "default", name: "pin", size: 1 };
    const symbols = modelToLayers(
      modelOf({ ...defaultDrawing("point"), zoom: ZOOM, icon }),
      "point",
    );
    expect(layoutOf(symbols, "icon")["icon-size"]).toEqual(curve(1, 3));
  });

  it("holds the sizes below the first zoom and above the second", () => {
    const radius = circleRadius({ ...defaultDrawing("point"), zoom: ZOOM });
    expect(drawn(radius, 2, {})).toBe(5);
    expect(drawn(radius, 6, {})).toBe(5);
    expect(drawn(radius, 10, {})).toBe(10);
    expect(drawn(radius, 14, {})).toBe(15);
    expect(drawn(radius, 20, {})).toBe(15);
  });

  it("puts the zoom curve outside the size from a field", () => {
    const model = { ...defaultDrawing("geometry"), size: SIZE, zoom: ZOOM };
    const radius = circleRadius(model) as unknown[];
    expect(radius.slice(0, 3)).toEqual(["interpolate", ["linear"], ["zoom"]]);
    // No zoom anywhere deeper: MapLibre refuses it there.
    expect(JSON.stringify(radius.slice(3))).not.toContain("zoom");
    expect(drawn(radius, 6, { mag: 4 })).toBe(3);
    expect(drawn(radius, 6, { mag: 9 })).toBe(16);
    expect(drawn(radius, 14, { mag: 4 })).toBe(9);
    expect(drawn(radius, 14, { mag: 9 })).toBe(48);
    expect(drawn(radius, 10, { mag: 9 })).toBe(32);
    expect(drawn(radius, 14, {})).toBe(9);
    const width = lineWidth(model);
    expect(drawn(width, 6, { mag: 9 })).toBe(8);
    expect(drawn(width, 14, { mag: 9 })).toBe(24);
    expect(drawn(width, 14, { mag: 99 })).toBe(24);
  });

  it("writes plain numbers while the zooms are not in order or nothing grows", () => {
    for (const zoom of [
      { from: 10, to: 10, factor: 3 },
      { from: 12, to: 8, factor: 3 },
      { from: 6, to: 14, factor: 1 },
    ]) {
      expect(circleRadius({ ...defaultDrawing("point"), zoom })).toBe(5);
    }
  });
});

describe("the stored settings", () => {
  it("reads a model from before these controls", () => {
    const old = { ...defaultDrawing("point"), version: 1 };
    const read = modelOf(defaultDrawing("point"));
    expect(readModel({ "karta:editor": old })).toEqual(read);
    expect(readModel({ "karta:editor": { ...old, size: null, zoom: null } })).toEqual(read);
  });

  it("refuses settings it cannot read, so the style stays JSON-only", () => {
    const base = defaultDrawing("point");
    for (const broken of [
      { size: { ...SIZE, radius: [3] } },
      { size: { ...SIZE, min: "4" } },
      { size: "mag" },
      { zoom: { from: 6, to: 14 } },
      { zoom: [6, 14, 3] },
    ]) {
      const spec = {
        layers: modelToLayers(modelOf(base), "point"),
        metadata: { "karta:editor": { ...base, version: 1, ...broken } },
      };
      expect(readModel(spec.metadata)).toBeNull();
      expect(visualState(spec, "point")).toEqual({ kind: "json-only" });
    }
  });

  it("leaves a hand-written size the form cannot express JSON-only", () => {
    const layers = [
      {
        id: "circle",
        type: "circle",
        paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 4, 2, 12, 9] },
      },
    ];
    expect(visualState({ layers }, "point")).toEqual({ kind: "json-only" });
  });
});
