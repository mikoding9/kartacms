import { validateStyleMin } from "karta-test-style-spec";
import { describe, expect, it } from "vitest";
import geometryStyle from "../../../../../packages/schemas/styles/geometry.json";
import lineStyle from "../../../../../packages/schemas/styles/line.json";
import pointStyle from "../../../../../packages/schemas/styles/point.json";
import polygonStyle from "../../../../../packages/schemas/styles/polygon.json";
import type { StyleLayer, StyleSpec } from "../api/types.ts";
import { categoryColor, classColors } from "./colors.ts";
import {
  categoriesFromValues,
  type Drawing,
  defaultDrawing,
  EDITOR_KEY,
  type GeometryFamily,
  geometryFamily,
  inferModel,
  isNumericType,
  modelOf,
  modelToLayers,
  modelToSpec,
  readModel,
  visualState,
  withoutModel,
} from "./model.ts";
import { previewLayers, previewPlan } from "./preview.ts";

const paintOf = (layer: StyleLayer | undefined) => (layer?.paint ?? {}) as Record<string, unknown>;

const FAMILIES: GeometryFamily[] = ["point", "line", "polygon", "geometry"];
const STARTING: Record<GeometryFamily, StyleSpec> = {
  point: pointStyle as StyleSpec,
  line: lineStyle as StyleSpec,
  polygon: polygonStyle as StyleSpec,
  geometry: geometryStyle as StyleSpec,
};

/** Wraps layers the way the assembled style does and runs MapLibre's validation. */
function validate(layers: StyleLayer[]): string[] {
  const style = {
    version: 8,
    sources: { "karta:roads": { type: "vector", tiles: ["http://localhost/t/{z}/{x}/{y}"] } },
    sprite: [{ id: "karta-default", url: "http://localhost/pub/sprites/default/1/sprite" }],
    glyphs: "http://localhost/pub/fonts/{fontstack}/{range}.pbf",
    layers: previewLayers("roads", layers),
  };
  return validateStyleMin(style).map((error) => error.message);
}

const categorized = (family: GeometryFamily): Drawing => ({
  ...defaultDrawing(family),
  kind: "categorized",
  categorized: {
    attribute: "kind",
    categories: [
      { value: "road", color: "#ff0000" },
      { value: "path", color: "#00ff00" },
    ],
    otherColor: "#999999",
  },
});

const graduated = (family: GeometryFamily): Drawing => ({
  ...defaultDrawing(family),
  kind: "graduated",
  graduated: {
    attribute: "pop",
    method: "quantile",
    classes: 3,
    ramp: "blues",
    breaks: [10, 100],
    colors: ["#111111", "#222222", "#333333"],
    noDataColor: "#cccccc",
  },
});

const labelled = (model: Drawing): Drawing => ({
  ...model,
  label: {
    attribute: "name",
    font: "Noto Sans Bold",
    size: 13,
    color: "#000000",
    haloColor: "#ffffff",
    haloWidth: 2,
  },
});

describe("geometryFamily", () => {
  it("maps geometry types like the server", () => {
    expect(geometryFamily("MultiPointZ")).toBe("point");
    expect(geometryFamily("LineString")).toBe("line");
    expect(geometryFamily("MultiPolygon")).toBe("polygon");
    expect(geometryFamily("GeometryCollection")).toBe("geometry");
    expect(geometryFamily(null)).toBe("geometry");
  });
});

describe("modelToLayers", () => {
  it("is checked by a validation that does catch mistakes", () => {
    expect(validate([{ id: "x", type: "line", paint: { "line-color": 5 } }])).not.toEqual([]);
  });

  it.each(FAMILIES)("writes valid layers for every kind, with labels, for %s", (family) => {
    for (const model of [defaultDrawing(family), categorized(family), graduated(family)]) {
      expect(validate(modelToLayers(modelOf(model), family))).toEqual([]);
      expect(validate(modelToLayers(modelOf(labelled(model)), family))).toEqual([]);
    }
  });

  it("draws points as a circle, lines as a line, polygons as fill and outline", () => {
    const ids = (family: GeometryFamily) =>
      modelToLayers(modelOf(defaultDrawing(family)), family).map(
        (layer) => `${layer.id}:${layer.type}`,
      );
    expect(ids("point")).toEqual(["circle:circle"]);
    expect(ids("line")).toEqual(["line:line"]);
    expect(ids("polygon")).toEqual(["fill:fill", "outline:line"]);
    expect(ids("geometry")).toEqual(["fill:fill", "outline:line", "line:line", "circle:circle"]);
  });

  it("filters by geometry type for mixed geometry", () => {
    const layers = modelToLayers(modelOf(defaultDrawing("geometry")), "geometry");
    expect(layers.find((layer) => layer.id === "fill")?.filter).toEqual([
      "in",
      ["geometry-type"],
      ["literal", ["Polygon", "MultiPolygon"]],
    ]);
    expect(layers.find((layer) => layer.id === "line")?.filter).toEqual([
      "in",
      ["geometry-type"],
      ["literal", ["LineString", "MultiLineString"]],
    ]);
    expect(layers.find((layer) => layer.id === "circle")?.filter).toEqual([
      "in",
      ["geometry-type"],
      ["literal", ["Point", "MultiPoint"]],
    ]);
    expect(modelToLayers(modelOf(defaultDrawing("polygon")), "polygon")[0]?.filter).toBeUndefined();
  });

  it("writes the simple colours as constants", () => {
    const model = { ...defaultDrawing("polygon"), color: "#abcdef", opacity: 0.5 };
    const [fill, outline] = modelToLayers(modelOf(model), "polygon");
    expect(fill?.paint).toEqual({ "fill-color": "#abcdef", "fill-opacity": 0.5 });
    expect(outline?.paint).toEqual({ "line-color": "#1d4ed8", "line-width": 1 });
  });

  it("colours categories with match and an other colour", () => {
    const [line] = modelToLayers(modelOf(categorized("line")), "line");
    expect(paintOf(line)["line-color"]).toEqual([
      "match",
      ["to-string", ["get", "kind"]],
      "road",
      "#ff0000",
      "path",
      "#00ff00",
      "#999999",
    ]);
  });

  it("matches integer categories as numbers and others as text", () => {
    const model: Drawing = {
      ...categorized("point"),
      categorized: {
        attribute: "lanes",
        categories: [
          { value: 1, color: "#ff0000" },
          { value: 2, color: "#00ff00" },
          { value: 2, color: "#0000ff" },
        ],
        otherColor: "#999999",
      },
    };
    const [circle] = modelToLayers(modelOf(model), "point");
    expect(paintOf(circle)["circle-color"]).toEqual([
      "match",
      ["get", "lanes"],
      1,
      "#ff0000",
      2,
      "#00ff00",
      "#999999",
    ]);
    const mixed: Drawing = {
      ...model,
      categorized: {
        attribute: "lanes",
        categories: [
          { value: 1.5, color: "#ff0000" },
          { value: "x", color: "#00ff00" },
        ],
        otherColor: "#999999",
      },
    };
    const [mixedCircle] = modelToLayers(modelOf(mixed), "point");
    expect(paintOf(mixedCircle)["circle-color"]).toEqual([
      "match",
      ["to-string", ["get", "lanes"]],
      "1.5",
      "#ff0000",
      "x",
      "#00ff00",
      "#999999",
    ]);
    expect(validate(modelToLayers(modelOf(mixed), "point"))).toEqual([]);
  });

  it("uses the other colour alone when there are no categories", () => {
    const model: Drawing = {
      ...categorized("polygon"),
      categorized: { attribute: "kind", categories: [], otherColor: "#999999" },
    };
    const [fill] = modelToLayers(modelOf(model), "polygon");
    expect(paintOf(fill)["fill-color"]).toBe("#999999");
  });

  it("colours classes with step over the breaks, and no value with the no-data colour", () => {
    const [fill] = modelToLayers(modelOf(graduated("polygon")), "polygon");
    expect(paintOf(fill)["fill-color"]).toEqual([
      "case",
      ["==", ["get", "pop"], null],
      "#cccccc",
      ["step", ["to-number", ["get", "pop"]], "#111111", 10, "#222222", 100, "#333333"],
    ]);
  });

  it("skips breaks that do not increase (a skewed quantile)", () => {
    const model = graduated("point");
    const skewed: Drawing = {
      ...model,
      graduated: {
        ...(model.graduated as NonNullable<Drawing["graduated"]>),
        classes: 4,
        breaks: [0, 0, 5],
        colors: ["#111111", "#222222", "#333333", "#444444"],
      },
    };
    const layers = modelToLayers(modelOf(skewed), "point");
    expect(paintOf(layers[0])["circle-color"]).toEqual([
      "case",
      ["==", ["get", "pop"], null],
      "#cccccc",
      ["step", ["to-number", ["get", "pop"]], "#111111", 0, "#222222", 5, "#444444"],
    ]);
    expect(validate(layers)).toEqual([]);
  });

  it("adds a symbol layer for labels, placed along lines", () => {
    const line = modelToLayers(modelOf(labelled(defaultDrawing("line"))), "line");
    const label = line.at(-1);
    expect(label?.id).toBe("label");
    expect(label?.type).toBe("symbol");
    expect(label?.layout).toMatchObject({
      "text-field": ["to-string", ["get", "name"]],
      "text-font": ["Noto Sans Bold"],
      "text-size": 13,
      "symbol-placement": "line",
    });
    expect(label?.paint).toEqual({
      "text-color": "#000000",
      "text-halo-color": "#ffffff",
      "text-halo-width": 2,
    });
    const polygon = modelToLayers(modelOf(labelled(defaultDrawing("polygon"))), "polygon").at(-1);
    expect(polygon?.layout).not.toHaveProperty("symbol-placement");
  });

  it("draws points with an icon from a sprite set in a simple style", () => {
    const model: Drawing = {
      ...defaultDrawing("point"),
      icon: { set: "pois", name: "cafe", size: 1.5 },
    };
    const layers = modelToLayers(modelOf(model), "point");
    expect(layers).toHaveLength(1);
    expect(layers[0]).toMatchObject({
      id: "icon",
      type: "symbol",
      layout: { "icon-image": "karta-pois:cafe", "icon-size": 1.5, "icon-allow-overlap": true },
      paint: { "icon-color": model.color, "icon-opacity": model.opacity },
    });
    expect(validate(layers)).toEqual([]);
    const geometry = modelToLayers(modelOf(model), "geometry");
    expect(geometry.at(-1)).toMatchObject({ id: "icon", type: "symbol" });
    expect(validate(geometry)).toEqual([]);
  });

  it("draws circles while no icon is chosen, or when colours vary", () => {
    const noName: Drawing = {
      ...defaultDrawing("point"),
      icon: { set: "pois", name: "", size: 1 },
    };
    expect(modelToLayers(modelOf(noName), "point")[0]?.type).toBe("circle");
    const withCategories: Drawing = {
      ...categorized("point"),
      icon: { set: "pois", name: "cafe", size: 1 },
    };
    expect(modelToLayers(modelOf(withCategories), "point")[0]?.type).toBe("circle");
  });
});

describe("the stored model", () => {
  it("saves the model under karta:editor beside other metadata, and reads it back", () => {
    const model = labelled(categorized("polygon"));
    const spec = modelToSpec(modelOf(model), "polygon", { note: "kept" });
    expect(spec.metadata?.note).toBe("kept");
    expect(spec.metadata?.[EDITOR_KEY]).toEqual(modelOf(model));
    expect(readModel(JSON.parse(JSON.stringify(spec)).metadata)).toEqual(modelOf(model));
  });

  it("refuses a model it cannot read", () => {
    expect(readModel(undefined)).toBeNull();
    expect(readModel({ [EDITOR_KEY]: { version: 2 } })).toBeNull();
    expect(
      readModel({
        [EDITOR_KEY]: { ...defaultDrawing("line"), version: 1, kind: "graduated", graduated: null },
      }),
    ).toBeNull();
    expect(
      readModel({ [EDITOR_KEY]: { ...defaultDrawing("line"), version: 1, color: "red" } }),
    ).toBeNull();
  });

  it("drops karta:editor for a JSON save", () => {
    const spec = modelToSpec(modelOf(defaultDrawing("line")), "line");
    expect(withoutModel(spec)).toEqual({ layers: spec.layers });
    const withOther = modelToSpec(modelOf(defaultDrawing("line")), "line", { other: 1 });
    expect(withoutModel(withOther).metadata).toEqual({ other: 1 });
  });
});

describe("inferModel", () => {
  it.each(FAMILIES)("reads a simple model from the %s starting style", (family) => {
    const model = inferModel(STARTING[family], family);
    expect(model).not.toBeNull();
    expect(model?.drawings).toHaveLength(1);
    expect(model?.drawings[0]?.kind).toBe("simple");
    expect(model?.drawings[0]?.color).toBe("#2563eb");
  });

  it("reads the starting styles' values", () => {
    const inferred = (family: GeometryFamily) => inferModel(STARTING[family], family)?.drawings[0];
    expect(inferred("point")).toMatchObject({
      radius: 5,
      opacity: 0.85,
      strokeWidth: 1,
      strokeColor: "#ffffff",
    });
    expect(inferred("line")).toMatchObject({ lineWidth: 2, opacity: 1 });
    expect(inferred("polygon")).toMatchObject({
      opacity: 0.25,
      strokeColor: "#1d4ed8",
      strokeWidth: 1,
    });
    expect(inferred("geometry")).toMatchObject({
      opacity: 0.25,
      strokeColor: "#1d4ed8",
      lineWidth: 1.5,
      radius: 5,
    });
  });

  it("reads changed colours of a starting shape", () => {
    const spec: StyleSpec = {
      layers: [
        {
          id: "line",
          type: "line",
          layout: { "line-cap": "round", "line-join": "round" },
          paint: { "line-color": "#FF0000", "line-width": 4 },
        },
      ],
    };
    expect(inferModel(spec, "line")?.drawings).toMatchObject([{ color: "#ff0000", lineWidth: 4 }]);
  });

  it("leaves anything else JSON-only", () => {
    const expression: StyleSpec = {
      layers: [
        {
          id: "line",
          type: "line",
          paint: { "line-color": ["get", "colour"], "line-width": 2 },
        },
      ],
    };
    expect(inferModel(expression, "line")).toBeNull();
    const filtered: StyleSpec = {
      layers: [
        {
          id: "line",
          type: "line",
          filter: ["==", ["get", "kind"], "road"],
          paint: { "line-color": "#ff0000" },
        },
      ],
    };
    expect(inferModel(filtered, "line")).toBeNull();
    const extra: StyleSpec = { layers: [...STARTING.polygon.layers, { id: "x", type: "raster" }] };
    expect(inferModel(extra, "polygon")).toBeNull();
    const sourced: StyleSpec = {
      layers: [{ id: "line", type: "line", source: "other", paint: { "line-color": "#ff0000" } }],
    };
    expect(inferModel(sourced, "line")).toBeNull();
    // A starting style of another family does not fit.
    expect(inferModel(STARTING.polygon, "line")).toBeNull();
    expect(inferModel(STARTING.point, "geometry")).toBeNull();
  });

  it("prefers the stored model and marks a broken one JSON-only", () => {
    const model = graduated("polygon");
    expect(visualState(modelToSpec(modelOf(model), "polygon"), "polygon")).toEqual({
      kind: "model",
      model: modelOf(model),
      inferred: false,
    });
    expect(visualState(STARTING.polygon, "polygon")).toMatchObject({
      kind: "model",
      inferred: true,
    });
    expect(
      visualState({ ...STARTING.polygon, metadata: { [EDITOR_KEY]: { version: 9 } } }, "polygon"),
    ).toEqual({ kind: "json-only" });
  });
});

describe("helpers", () => {
  it("makes categories from stats values, most common first, without nulls", () => {
    const categories = categoriesFromValues(
      [{ value: "a" }, { value: null }, { value: true }, { value: 3 }],
      categoryColor,
      2,
    );
    expect(categories).toEqual([
      { value: "a", color: categoryColor(0) },
      { value: "true", color: categoryColor(1) },
    ]);
  });

  it("spreads ramp colours from the first to the last anchor", () => {
    const colors = classColors("blues", 5);
    expect(colors).toHaveLength(5);
    expect(colors[0]).toBe("#eff6ff");
    expect(colors[4]).toBe("#1e3a8a");
    expect(classColors("viridis", 2)).toEqual(["#440154", "#fde725"]);
    expect(classColors("reds", 10).every((color) => /^#[0-9a-f]{6}$/.test(color))).toBe(true);
  });

  it("knows numeric attribute types", () => {
    expect(isNumericType("integer")).toBe(true);
    expect(isNumericType("double precision")).toBe(true);
    expect(isNumericType("numeric(10,2)")).toBe(true);
    expect(isNumericType("text")).toBe(false);
    expect(isNumericType("timestamp with time zone")).toBe(false);
  });
});

describe("preview", () => {
  it("namespaces edited layers with the layer's source", () => {
    expect(previewLayers("roads", [{ id: "line", type: "line" }])).toEqual([
      { id: "karta:roads:line", type: "line", source: "karta:roads", "source-layer": "roads" },
    ]);
  });

  it("replaces the layer's own layers at the same position", () => {
    expect(
      previewPlan(["bg", "karta:roads:fill", "karta:roads:outline", "labels"], "roads"),
    ).toEqual({ remove: ["karta:roads:fill", "karta:roads:outline"], beforeId: "labels" });
    expect(previewPlan(["bg", "karta:roads:line"], "roads")).toEqual({
      remove: ["karta:roads:line"],
      beforeId: undefined,
    });
    expect(previewPlan(["bg", "karta:roads-2:line"], "roads")).toEqual({
      remove: [],
      beforeId: undefined,
    });
  });
});
