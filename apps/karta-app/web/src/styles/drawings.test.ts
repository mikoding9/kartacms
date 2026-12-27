/** Several drawings in one style (D-229): version 2 of the form's model (styles/model.ts). */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HIDE_ALL, type MapFilterLayer, mapFilterExpression } from "@karta/job-types/map-filter";
import type { RowRule } from "@karta/job-types/row-rule";
import { validateStyleMin } from "karta-test-style-spec";
import { describe, expect, it } from "vitest";
import type { StyleLayer, StyleSpec } from "../api/types.ts";
import v1 from "./fixtures/v1-layers.json";
import {
  addDrawing,
  changeDrawing,
  DRAWING_NAME_KEY,
  type Drawing,
  defaultDrawing,
  defaultLabel,
  drawingOf,
  duplicateDrawing,
  EDITOR_KEY,
  type EditorModel,
  type GeometryFamily,
  hasOwnPlace,
  IN_LEGEND_KEY,
  inferModel,
  isFieldKey,
  type LabelSettings,
  layerId,
  MAX_DRAWINGS,
  modelFields,
  modelOf,
  modelToLayers,
  modelToSpec,
  moveDrawing,
  readModel,
  removeDrawing,
  visualState,
  withoutModel,
} from "./model.ts";
import { previewLayers } from "./preview.ts";

const FAMILIES: GeometryFamily[] = ["point", "line", "polygon", "geometry"];

/** Wraps layers the way the assembled style does and runs MapLibre's validation. */
function validate(layers: StyleLayer[]): string[] {
  const style = {
    version: 8,
    sources: { "karta:towns": { type: "vector", tiles: ["http://localhost/t/{z}/{x}/{y}"] } },
    glyphs: "http://localhost/pub/fonts/{fontstack}/{range}.pbf",
    layers: previewLayers("towns", layers),
  };
  return validateStyleMin(style).map((error) => error.message);
}

const towns: MapFilterLayer = {
  kind: "vector",
  sourceType: "upload",
  primaryKey: "id",
  attributes: [
    { name: "id", type: "integer" },
    { name: "name", type: "text" },
    { name: "capital", type: "boolean" },
    { name: "pop", type: "integer" },
  ],
};

const drawing = (family: GeometryFamily, id: string, change: Partial<Drawing> = {}): Drawing => ({
  ...defaultDrawing(family, id, id),
  ...change,
});

const ids = (layers: StyleLayer[]) => layers.map((layer) => layer.id);
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe("a model of version 1", () => {
  const cases = v1.cases as unknown as {
    name: string;
    family: GeometryFamily;
    model: Record<string, unknown>;
    layers: StyleLayer[];
  }[];

  it("has a fixture for every family and every setting of version 1", () => {
    expect(cases.length).toBeGreaterThan(60);
    expect(new Set(cases.map((item) => item.family))).toEqual(new Set(FAMILIES));
  });

  it.each(cases)("$name: is one drawing that writes the layers 0.9.0 wrote", (item) => {
    expect(item.model.version).toBe(1);
    const model = readModel({ [EDITOR_KEY]: item.model });
    expect(model?.version).toBe(2);
    expect(model?.drawings).toHaveLength(1);
    expect(model?.drawings[0]).toMatchObject({
      id: "main",
      mark: "shape",
      filter: null,
      legend: true,
    });
    expect(modelToLayers(model as EditorModel, item.family)).toEqual(item.layers);
    // Opening it in the form and saving writes version 2, and still the same layers.
    const saved = json(modelToSpec(model as EditorModel, item.family));
    expect(saved.metadata?.[EDITOR_KEY]).toMatchObject({ version: 2 });
    expect(saved.layers).toEqual(item.layers);
    expect(readModel(saved.metadata)).toEqual(model);
    expect(visualState(saved, item.family, item.model.sourceLayer ? [] : undefined)).toEqual({
      kind: "model",
      model,
      inferred: false,
    });
  });
});

describe("several drawings", () => {
  const glow = (family: GeometryFamily) =>
    modelOf(
      drawing(family, "d2", { name: "Line", label: defaultLabel("name", []) }),
      drawing(family, "main", { name: "Glow", color: "#ffffff", lineWidth: 8 }),
    );

  it.each(FAMILIES)("%s: MapLibre takes them, and the form reads them back", (family) => {
    const model = modelOf(
      drawing(family, "d3", { mark: "none", label: defaultLabel("name", []), minZoom: 7 }),
      drawing(family, "d2", {
        filter: { attr: "capital", op: "eq", value: true },
        minZoom: 3,
        maxZoom: 12,
        legend: false,
        label: defaultLabel("name", []),
      }),
      drawing(family, "main"),
    );
    const spec = json(modelToSpec(model, family, { other: 1 }, towns));
    expect(validate(spec.layers)).toEqual([]);
    expect(spec.metadata?.other).toBe(1);
    expect(readModel(spec.metadata)).toEqual(model);
    expect(
      modelToLayers(readModel(spec.metadata) as EditorModel, family, { layer: towns }),
    ).toEqual(spec.layers);
    // No id twice, whatever the family draws.
    expect(new Set(ids(spec.layers)).size).toBe(spec.layers.length);
  });

  it("draws the first of the list on top, and every label above every shape", () => {
    expect(ids(modelToLayers(glow("line"), "line"))).toEqual(["line", "d2-line", "d2-label"]);
    const both = modelOf(
      drawing("polygon", "main", { label: defaultLabel("name", []) }),
      drawing("polygon", "d2", { label: defaultLabel("name", []) }),
    );
    expect(ids(modelToLayers(both, "polygon"))).toEqual([
      "d2-fill",
      "d2-outline",
      "fill",
      "outline",
      "d2-label",
      "label",
    ]);
  });

  it("gives each drawing ids of its own, which stay when the list changes", () => {
    expect(layerId({ id: "main" }, "circle")).toBe("circle");
    expect(layerId({ id: "d2" }, "circle")).toBe("d2-circle");
    const model = glow("line");
    const before = new Map(
      modelToLayers(model, "line").map((layer) => [layer.id, JSON.stringify(layer.paint)]),
    );
    const changed = moveDrawing(addDrawing(model, "line").model, "main", 0);
    for (const layer of modelToLayers(changed, "line")) {
      const paint = before.get(layer.id);
      if (paint !== undefined) expect(JSON.stringify(layer.paint)).toBe(paint);
    }
    expect(ids(modelToLayers(changed, "line"))).toEqual(["d2-line", "d3-line", "line", "d2-label"]);
  });

  it("names the layers of each drawing once there are several, and marks what the legend leaves out", () => {
    const one = modelToLayers(modelOf(drawing("point", "main")), "point");
    expect(one[0]).not.toHaveProperty("metadata");
    const out = modelToLayers(modelOf(drawing("point", "main", { legend: false })), "point");
    expect(out[0]?.metadata).toEqual({ [IN_LEGEND_KEY]: false });
    const two = modelToLayers(
      modelOf(drawing("point", "d2", { name: "Ring", legend: false }), drawing("point", "main")),
      "point",
    );
    expect(two.map((layer) => layer.metadata)).toEqual([
      { [DRAWING_NAME_KEY]: "main" },
      { [DRAWING_NAME_KEY]: "Ring", [IN_LEGEND_KEY]: false },
    ]);
  });

  it("writes a drawing's filter into each of its layers, beside the geometry's", () => {
    const capital = drawing("geometry", "main", {
      filter: { attr: "capital", op: "eq", value: true },
      label: defaultLabel("name", []),
    });
    const layers = modelToLayers(modelOf(capital), "geometry", { layer: towns });
    const own = [
      "all",
      ["==", ["typeof", ["get", "capital"]], "boolean"],
      ["==", ["get", "capital"], true],
    ];
    expect(layers.find((layer) => layer.id === "fill")?.filter).toEqual([
      "all",
      ["in", ["geometry-type"], ["literal", ["Polygon", "MultiPolygon"]]],
      own,
    ]);
    expect(layers.find((layer) => layer.id === "label")?.filter).toEqual(own);
    expect(validate(layers)).toEqual([]);
    // In a point layer there is no geometry filter to stand beside.
    const points = modelToLayers(modelOf({ ...capital, label: null }), "point", { layer: towns });
    expect(points.map((layer) => layer.filter)).toEqual([own]);
  });

  it("shows nothing for a filter the layer can't answer, as a map does", () => {
    const gone = drawing("point", "main", { filter: { attr: "gone", op: "eq", value: "a" } });
    expect(modelToLayers(modelOf(gone), "point", { layer: towns })[0]?.filter).toEqual(HIDE_ALL);
    expect(modelToLayers(modelOf(gone), "point")[0]?.filter).toEqual(HIDE_ALL);
    const remote = { ...towns, sourceType: "remote" };
    const named = drawing("point", "main", { filter: { attr: "name", op: "eq", value: "a" } });
    expect(modelToLayers(modelOf(named), "point", { layer: remote })[0]?.filter).toEqual(HIDE_ALL);
    expect(validate(modelToLayers(modelOf(gone), "point"))).toEqual([]);
  });

  it("draws from a zoom and until a zoom", () => {
    const zoomed = (change: Partial<Drawing>) =>
      modelToLayers(modelOf(drawing("polygon", "main", change)), "polygon");
    expect(
      zoomed({ minZoom: 3, maxZoom: 12 }).map(({ minzoom, maxzoom }) => [minzoom, maxzoom]),
    ).toEqual([
      [3, 12],
      [3, 12],
    ]);
    const open = zoomed({ minZoom: null, maxZoom: null })[0];
    expect(open).not.toHaveProperty("minzoom");
    expect(open).not.toHaveProperty("maxzoom");
    // From zoom 0 is from everywhere.
    expect(zoomed({ minZoom: 0 })[0]).not.toHaveProperty("minzoom");
  });

  it("draws labels only for a drawing that marks nothing", () => {
    const names = drawing("point", "d2", { mark: "none", label: defaultLabel("name", []) });
    expect(ids(modelToLayers(modelOf(names, drawing("point", "main")), "point"))).toEqual([
      "circle",
      "d2-label",
    ]);
    expect(modelToLayers(modelOf({ ...names, label: null }), "point")).toEqual([]);
  });

  it("leaves a drawing hidden in the form out of the preview, never out of what is saved", () => {
    const model = glow("line");
    expect(ids(modelToLayers(model, "line", { hidden: new Set(["d2"]) }))).toEqual(["line"]);
    expect(ids(modelToSpec(model, "line").layers)).toEqual(["line", "d2-line", "d2-label"]);
    expect(JSON.stringify(modelToSpec(model, "line"))).not.toContain("hidden");
  });

  it("writes the source layer of a remote layer into every layer of every drawing", () => {
    const model = { ...glow("line"), sourceLayer: "roads" };
    expect(modelToLayers(model, "line").map((layer) => layer["source-layer"])).toEqual([
      "roads",
      "roads",
      "roads",
    ]);
    expect(readModel(json(modelToSpec(model, "line")).metadata)?.sourceLayer).toBe("roads");
  });
});

describe("reading version 2", () => {
  const stored = (drawings: unknown[]) => ({ [EDITOR_KEY]: { version: 2, drawings } });
  const one = json(defaultDrawing("point"));

  it("reads what it wrote, and a drawing without the optional settings", () => {
    expect(readModel(stored([one]))).toEqual(modelOf(defaultDrawing("point")));
    const { filter: _filter, ...bare } = one;
    expect(readModel(stored([bare]))?.drawings[0]?.filter).toBeNull();
  });

  it("leaves what it cannot read JSON-only, so that it is never rewritten", () => {
    for (const drawings of [
      [],
      "none",
      Array.from({ length: MAX_DRAWINGS + 1 }, (_, index) => ({ ...one, id: `d${index + 2}` })),
      [one, one],
      [{ ...one, id: "Not An Id" }],
      [{ ...one, id: undefined }],
      [{ ...one, name: 5 }],
      [{ ...one, name: "x".repeat(61) }],
      // A mark of a later version, and settings that are none.
      [{ ...one, mark: "raised", raised: { height: "10" } }],
      [{ ...one, mark: "heat", heat: { ramp: "rainbow" } }],
      [{ ...one, mark: "heatmap" }],
      [{ ...one, legend: "yes" }],
      [{ ...one, filter: "name = 'a'" }],
      [{ ...one, minZoom: "3" }],
      [{ ...one, maxZoom: 30 }],
      [{ ...one, color: "red" }],
      [{ ...one, kind: "graduated", graduated: null }],
    ]) {
      expect(readModel(stored(drawings as unknown[]))).toBeNull();
    }
    expect(readModel({ [EDITOR_KEY]: { version: 3, drawings: [one] } })).toBeNull();
    const spec: StyleSpec = { layers: [{ id: "circle", type: "circle" }], metadata: stored([]) };
    expect(visualState(spec, "point")).toEqual({ kind: "json-only" });
  });

  it("reads as many drawings as a style may have", () => {
    const most = Array.from({ length: MAX_DRAWINGS }, (_, index) => ({
      ...one,
      id: `d${index + 2}`,
    }));
    expect(readModel(stored(most))?.drawings).toHaveLength(MAX_DRAWINGS);
  });
});

describe("the list of drawings", () => {
  const start = modelOf(defaultDrawing("line"));

  it("adds a drawing on top, with an id and a name no other has", () => {
    const second = addDrawing(start, "line");
    expect(second.id).toBe("d2");
    expect(second.model.drawings.map(({ id, name }) => [id, name])).toEqual([
      ["d2", "Drawing 2"],
      ["main", "Drawing 1"],
    ]);
    const third = addDrawing(second.model, "line");
    expect(third.model.drawings.map((item) => item.id)).toEqual(["d3", "d2", "main"]);
    // A freed id and name are taken again; no two drawings ever share one.
    const again = addDrawing(removeDrawing(third.model, "d2"), "line");
    expect(again.model.drawings.map(({ id, name }) => [id, name])).toEqual([
      ["d2", "Drawing 2"],
      ["d3", "Drawing 3"],
      ["main", "Drawing 1"],
    ]);
    // The smallest free number, however many drawings there are.
    const named = modelOf({ ...defaultDrawing("line"), name: "Roads" });
    expect(addDrawing(named, "line").model.drawings[0]?.name).toBe("Drawing 1");
  });

  it(`stops at ${MAX_DRAWINGS}`, () => {
    let model = start;
    for (let count = 1; count < MAX_DRAWINGS; count += 1) model = addDrawing(model, "line").model;
    expect(model.drawings).toHaveLength(MAX_DRAWINGS);
    expect(addDrawing(model, "line")).toEqual({ model, id: null });
    expect(duplicateDrawing(model, "main")).toEqual({ model, id: null });
    expect(new Set(model.drawings.map((item) => item.id)).size).toBe(MAX_DRAWINGS);
  });

  it("copies a drawing above it, with all it has", () => {
    const filtered = changeDrawing(start, "main", {
      name: "Glow",
      color: "#ff0000",
      filter: { attr: "name", op: "eq", value: "a" },
    });
    const { model, id } = duplicateDrawing(filtered, "main");
    expect(id).toBe("d2");
    expect(model.drawings).toMatchObject([
      { id: "d2", name: "Glow copy", color: "#ff0000", filter: { attr: "name" } },
      { id: "main", name: "Glow" },
    ]);
    expect(model.drawings[0]?.filter).not.toBe(model.drawings[1]?.filter);
    expect(duplicateDrawing(model, "main").model.drawings[1]?.name).toBe("Glow copy 2");
    expect(duplicateDrawing(model, "gone")).toEqual({ model, id: null });
  });

  it("removes a drawing, but never the last", () => {
    const two = addDrawing(start, "line").model;
    expect(removeDrawing(two, "main").drawings.map((item) => item.id)).toEqual(["d2"]);
    expect(removeDrawing(start, "main")).toBe(start);
  });

  it("moves a drawing to a place in the list", () => {
    const three = addDrawing(addDrawing(start, "line").model, "line").model;
    const order = (model: EditorModel) => model.drawings.map((item) => item.id);
    expect(order(moveDrawing(three, "main", 0))).toEqual(["main", "d3", "d2"]);
    expect(order(moveDrawing(three, "d3", 1))).toEqual(["d2", "d3", "main"]);
    expect(order(moveDrawing(three, "d3", 99))).toEqual(["d2", "main", "d3"]);
    expect(moveDrawing(three, "d3", 0)).toBe(three);
    expect(moveDrawing(three, "gone", 0)).toBe(three);
  });

  it("shows the first drawing until one is chosen, or once the chosen one is gone", () => {
    const two = addDrawing(start, "line").model;
    expect(drawingOf(two, null).id).toBe("d2");
    expect(drawingOf(two, "main").id).toBe("main");
    expect(drawingOf(two, "gone").id).toBe("d2");
  });

  it("knows a drawing that has more than version 1 had", () => {
    const plain = defaultDrawing("point");
    expect(hasOwnPlace(plain)).toBe(false);
    expect(hasOwnPlace({ ...plain, minZoom: null, maxZoom: null })).toBe(false);
    for (const change of [
      { filter: { attr: "name", op: "eq", value: "a" } },
      { minZoom: 3 },
      { maxZoom: 9 },
      { legend: false },
      { mark: "none" },
    ] as Partial<Drawing>[]) {
      expect(hasOwnPlace({ ...plain, ...change })).toBe(true);
    }
  });
});

describe("reading several layers without a model", () => {
  const line = (id: string, color: string, width: number, rest: Record<string, unknown> = {}) => ({
    id,
    type: "line",
    paint: { "line-color": color, "line-width": width },
    ...rest,
  });

  it("reads a line on its glow as two drawings, the top one first", () => {
    const spec: StyleSpec = {
      layers: [
        line("glow", "#ffffff", 8, { maxzoom: 10 }),
        line("road", "#ff0000", 2, { minzoom: 4 }),
      ],
    };
    const model = inferModel(spec, "line");
    expect(model?.drawings).toMatchObject([
      { id: "main", name: "Drawing 1", color: "#ff0000", lineWidth: 2, minZoom: 4 },
      { id: "d2", name: "Drawing 2", color: "#ffffff", lineWidth: 8, maxZoom: 10 },
    ]);
    expect(model?.drawings[0]).not.toHaveProperty("maxZoom");
    expect(visualState(spec, "line")).toMatchObject({ kind: "model", inferred: true });
    // What it writes draws the same, under ids of its own.
    const written = modelToLayers(model as EditorModel, "line");
    expect(written.map((layer) => layer.paint)).toMatchObject(
      spec.layers.map((layer) => layer.paint),
    );
    expect(written.map(({ minzoom, maxzoom }) => [minzoom, maxzoom])).toEqual([
      [undefined, 10],
      [4, undefined],
    ]);
  });

  it("reads two circles, and a label of one field for the drawing below it", () => {
    const spec: StyleSpec = {
      layers: [
        { id: "ring", type: "circle", paint: { "circle-radius": 9, "circle-color": "#ffffff" } },
        { id: "dot", type: "circle", paint: { "circle-radius": 4, "circle-color": "#DC2626" } },
        {
          id: "names",
          type: "symbol",
          layout: {
            "text-field": ["get", "name"],
            "text-font": ["Noto Sans Bold"],
            "text-size": 14,
            "text-offset": [0, 1.2],
            "text-anchor": "top",
          },
          paint: { "text-color": "#111111" },
        },
        {
          id: "capitals",
          type: "symbol",
          minzoom: 3,
          layout: {
            "text-field": "{name}",
            "text-font": ["Noto Sans Bold"],
            "text-offset": [0, 1.2],
            "text-anchor": "top",
          },
        },
      ],
    };
    expect(inferModel(spec, "point")?.drawings).toMatchObject([
      { name: "Drawing 1", mark: "none", minZoom: 3, label: { attribute: "name", size: 16 } },
      {
        name: "Drawing 2",
        mark: "shape",
        radius: 4,
        color: "#dc2626",
        label: {
          attribute: "name",
          font: "Noto Sans Bold",
          size: 14,
          color: "#111111",
          haloWidth: 0,
        },
      },
      { name: "Drawing 3", radius: 9, color: "#ffffff", label: null },
    ]);
  });

  it("reads a fill with its outline, a fill alone and an outline alone", () => {
    const spec: StyleSpec = {
      layers: [
        { id: "land", type: "fill", paint: { "fill-color": "#00ff00", "fill-opacity": 0.5 } },
        { id: "parks", type: "fill", paint: { "fill-color": "#008800" } },
        line("parks-edge", "#004400", 2),
        line("border", "#000000", 3),
      ],
    };
    expect(inferModel(spec, "polygon")?.drawings).toMatchObject([
      { name: "Drawing 1", opacity: 0, strokeColor: "#000000", strokeWidth: 3 },
      { name: "Drawing 2", color: "#008800", opacity: 1, strokeColor: "#004400", strokeWidth: 2 },
      { name: "Drawing 3", color: "#00ff00", opacity: 0.5, strokeWidth: 0 },
    ]);
  });

  it("leaves a style JSON-only when one layer is more than the form writes", () => {
    const plain = line("road", "#ff0000", 2);
    for (const other of [
      line("glow", "#ffffff", 8, { filter: ["==", ["get", "kind"], "road"] }),
      line("glow", "#ffffff", 8, { layout: { "line-miter-limit": 3 } }),
      { id: "glow", type: "line", paint: { "line-color": ["get", "colour"] } },
      { id: "glow", type: "line", paint: { "line-gap-width": 2 } },
      { id: "area", type: "fill", paint: { "fill-color": "#ff0000" } },
      { id: "names", type: "symbol", layout: { "text-field": ["concat", ["get", "a"], "!"] } },
      {
        id: "names",
        type: "symbol",
        layout: {
          "text-field": ["get", "name"],
          "text-font": ["A", "B"],
          "symbol-placement": "line",
        },
      },
      // Placed where the form would not put a line's label.
      {
        id: "names",
        type: "symbol",
        layout: { "text-field": ["get", "name"], "text-font": ["A"] },
      },
      line("glow", "#ffffff", 8, { minzoom: "3" }),
    ] as StyleLayer[]) {
      expect(inferModel({ layers: [other, plain] }, "line")).toBeNull();
    }
    const many = Array.from({ length: MAX_DRAWINGS + 1 }, (_, index) =>
      line(`l${index}`, "#ff0000", 1),
    );
    expect(inferModel({ layers: many }, "line")).toBeNull();
    expect(inferModel({ layers: many.slice(1) }, "line")?.drawings).toHaveLength(MAX_DRAWINGS);
    // Mixed geometry is read as the layers the form writes for it only.
    expect(inferModel({ layers: [plain, plain] }, "geometry")).toBeNull();
  });
});

describe("reading back what the form wrote (D-229)", () => {
  const layer: MapFilterLayer = {
    kind: "vector",
    sourceType: "upload",
    primaryKey: "id",
    attributes: [
      { name: "id", type: "integer" },
      { name: "kind", type: "text" },
      { name: "name", type: "character varying(80)" },
      { name: "floors", type: "integer" },
      { name: "height", type: "double precision" },
      { name: "built", type: "date" },
      { name: "seen", type: "timestamp with time zone" },
      { name: "open", type: "boolean" },
    ],
  };
  const label = (attribute: string): LabelSettings => ({
    attribute,
    font: "Noto Sans Regular",
    size: 13,
    color: "#112233",
    haloColor: "#ffffff",
    haloWidth: 1.5,
  });
  /** Every filter the form's chips write, one or several of them. */
  const rules: RowRule[] = [
    { attr: "kind", op: "eq", value: "road" },
    { attr: "kind", op: "ne", value: "path" },
    // "Contains" looks without the case of letters, so its text comes back in small ones.
    { attr: "name", op: "contains", value: "main st" },
    { attr: "kind", op: "in", values: ["a", "b", "c"] },
    { attr: "kind", op: "is_null" },
    { attr: "kind", op: "not_null" },
    { attr: "floors", op: "gt", value: 3 },
    { attr: "floors", op: "lt", value: 10 },
    { attr: "floors", op: "ge", value: 3 },
    { attr: "floors", op: "le", value: 10 },
    { attr: "floors", op: "eq", value: 5 },
    { attr: "floors", op: "in", values: [1, 2, 3] },
    { attr: "height", op: "gt", value: 2.5 },
    { attr: "height", op: "le", value: 12 },
    { attr: "open", op: "eq", value: true },
    { attr: "id", op: "eq", value: 7 },
    { attr: "id", op: "in", values: [4, 5] },
    { attr: "built", op: "ge", value: "2020-01-31" },
    { attr: "seen", op: "lt", value: "2024-05-06T07:08:09Z" },
    {
      all: [
        { attr: "floors", op: "ge", value: 2 },
        { attr: "floors", op: "le", value: 8 },
      ],
    },
    {
      all: [
        { attr: "kind", op: "eq", value: "road" },
        {
          all: [
            { attr: "height", op: "ge", value: 1 },
            { attr: "height", op: "le", value: 4.5 },
          ],
        },
        { attr: "name", op: "not_null" },
      ],
    },
    {
      any: [
        { attr: "kind", op: "eq", value: "a" },
        { attr: "floors", op: "gt", value: 1 },
      ],
    },
  ];
  const families = ["point", "line", "polygon", "geometry"] as const;
  /** Lists of drawings of one colour, as the form writes them. */
  const casesOf = (family: GeometryFamily): Drawing[][] => {
    const one = (id: string, name: string, more: Partial<Drawing> = {}): Drawing => ({
      ...defaultDrawing(family, id, name),
      ...more,
    });
    return [
      [one("main", "Roads")],
      [one("main", "Roads", { label: label("name") })],
      [
        one("main", "Line", { color: "#ff0000" }),
        one("d2", "Glow", {
          color: "#ffffff",
          // What its shape has: a size the family does not draw is not in the layers.
          ...(family === "line"
            ? { lineWidth: 9 }
            : family === "point"
              ? { radius: 11 }
              : { strokeWidth: 3 }),
        }),
      ],
      // The same name twice, an empty one, and one out of the legend.
      [
        one("d3", "Glow", { minZoom: 4 }),
        one("main", "Glow", { maxZoom: 12, legend: false }),
        one("d2", "", { minZoom: 2, maxZoom: 9, color: "#00aa00" }),
      ],
      // Labels alone above and between, and labels of drawings.
      [
        one("d4", "Names", { mark: "none", label: label("name"), minZoom: 8 }),
        one("d2", "Big", { label: label("kind"), filter: rules[6] ?? null }),
        one("d3", "Only names", { mark: "none", label: label("kind"), legend: false }),
        one("main", "All", { label: label("name") }),
      ],
      // Two drawings alike in all but their ids.
      [one("d2", "Twin", { label: label("name") }), one("main", "Twin", { label: label("name") })],
      ...rules.map((filter, index) => [
        one("d2", `Some ${index}`, { filter, color: "#123456", minZoom: 3 }),
        one("main", "Rest"),
      ]),
      Array.from({ length: MAX_DRAWINGS }, (_, index) =>
        one(index === 0 ? "main" : `d${index + 1}`, `Drawing ${index}`, {
          filter: rules[index] ?? null,
          ...(index % 2 === 0 && { label: label("name") }),
        }),
      ),
    ];
  };

  it("gives the same drawings from the layers alone: names, order, filters, zooms and legend", () => {
    let count = 0;
    for (const family of families) {
      for (const drawings of casesOf(family)) {
        const model = modelOf(...drawings);
        const spec = withoutModel(modelToSpec(model, family, undefined, layer));
        expect(readModel(spec.metadata)).toBeNull();
        const read = inferModel(spec, family, layer);
        const several = drawings.length > 1;
        expect(read?.drawings, `${family}: ${drawings.map((d) => d.name).join(", ")}`).toEqual(
          drawings.map((drawing) => ({
            ...drawing,
            // One drawing has no name in its layers.
            name: several ? drawing.name : "Drawing 1",
          })),
        );
        // And what is read is written as the very same layers.
        const again = modelToSpec(read as EditorModel, family, undefined, layer);
        expect(withoutModel(again).layers).toEqual(spec.layers);
        expect(visualState(spec, family, undefined, layer)).toMatchObject({
          kind: "model",
          inferred: true,
        });
        count += 1;
      }
    }
    expect(count).toBeGreaterThan(100);
  });

  it("reads back the shared fixture of several drawings, but for what is more than one colour", () => {
    // Categories, classes and icons are not read from layers (as before): such a style keeps its model.
    const simple = modelOf(
      { ...defaultDrawing("point", "d2", "Names"), mark: "none", label: label("name") },
      {
        ...defaultDrawing("point", "main", "Dots"),
        filter: { attr: "kind", op: "eq", value: "a" },
      },
    );
    const spec = withoutModel(modelToSpec(simple, "point", undefined, layer));
    expect(inferModel(spec, "point", layer)?.drawings).toEqual(simple.drawings);
  });

  it("leaves JSON-only what the filter builder could not have written", () => {
    const base = modelOf(
      { ...defaultDrawing("line", "d2", "Top") },
      { ...defaultDrawing("line", "main", "Under") },
    );
    const layers = modelToLayers(base, "line", { layer });
    const withFilter = (filter: unknown, metadata?: unknown) => ({
      layers: layers.map((item, index) =>
        index === 0
          ? ({ ...item, filter, ...(metadata !== undefined && { metadata }) } as StyleLayer)
          : item,
      ),
    });
    expect(inferModel(withFilter(["==", ["get", "kind"], "road"]), "line", layer)).toBeNull();
    expect(
      inferModel(withFilter([">", ["get", "floors"], ["get", "height"]]), "line", layer),
    ).toBeNull();
    expect(inferModel(withFilter(["==", ["get", "nothing"], "x"]), "line", layer)).toBeNull();
    expect(inferModel(withFilter(["has", "kind"]), "line", layer)).toBeNull();
    expect(inferModel(withFilter(["literal", false]), "line", layer)).toBeNull();
    // The value comes back as it was written, capitals and all.
    const road = mapFilterExpression({ attr: "kind", op: "eq", value: "Main Road" }, layer);
    if (!road.ok) throw new Error("no filter");
    expect(inferModel(withFilter(road.expression), "line", layer)?.drawings[1]?.filter).toEqual({
      attr: "kind",
      op: "eq",
      value: "Main Road",
    });
    const part = mapFilterExpression({ attr: "name", op: "contains", value: "Main St" }, layer);
    if (!part.ok) throw new Error("no filter");
    expect(inferModel(withFilter(part.expression), "line", layer)?.drawings[1]?.filter).toEqual({
      attr: "name",
      op: "contains",
      value: "main st",
    });
    // A filter is not read without the layer's fields.
    const one = mapFilterExpression({ attr: "floors", op: "gt", value: 3 }, layer);
    if (!one.ok) throw new Error("no filter");
    expect(inferModel(withFilter(one.expression), "line", layer)).not.toBeNull();
    expect(inferModel(withFilter(one.expression), "line")).toBeNull();
    // Other metadata of a layer is somebody's own, and is kept by leaving the style alone.
    expect(inferModel(withFilter(one.expression, { note: "mine" }), "line", layer)).toBeNull();
    expect(
      inferModel(withFilter(one.expression, { "karta:in-legend": true }), "line", layer),
    ).toBeNull();
  });
});

describe("the fields a model names", () => {
  // Read as the server's and the worker's tests read it: the image's build has no such file to type-check against.
  const { from, to, cases } = JSON.parse(
    readFileSync(
      join(import.meta.dirname, "../../../../../packages/schemas/rules/fixtures/style_fields.json"),
      "utf8",
    ),
  ) as {
    from: string;
    to: string;
    cases: { name: string; columns: string[]; spec: StyleSpec; renamed: StyleSpec }[];
  };
  const found = cases.find((item) => item.name.startsWith("several drawings"));
  if (!found) throw new Error("The shared fixture has no case for several drawings.");
  const layerWith = (field: string): MapFilterLayer => ({
    kind: "vector",
    sourceType: "upload",
    primaryKey: "id",
    attributes: [
      { name: "id", type: "integer" },
      { name: field, type: "text" },
      { name: "floors", type: "integer" },
    ],
  });

  it("is what the server and the worker walk: the shared fixture is the form's own writing", () => {
    for (const [spec, field] of [
      [found.spec, from],
      [found.renamed, to],
    ] as const) {
      const model = readModel(spec.metadata);
      expect(model).not.toBeNull();
      // After a rename on the server's side, the model still writes the layers stored beside it.
      expect(
        json(modelToSpec(model as EditorModel, "geometry", undefined, layerWith(field))),
      ).toEqual(spec);
    }
    expect(modelFields(readModel(found.spec.metadata) as EditorModel).sort()).toEqual(
      [...found.columns].sort(),
    );
  });

  it("has every place a drawing can name a field in that fixture", () => {
    const drawings = (readModel(found.spec.metadata) as EditorModel).drawings;
    // Each optional setting is filled in by some drawing: a new one must be added to the fixture.
    const settings = Object.keys({
      ...defaultDrawing("geometry"),
      size: null,
      zoom: null,
      line: null,
      outline: null,
      order: null,
      minZoom: null,
      maxZoom: null,
      raised: null,
      heat: null,
    } satisfies Required<Drawing>) as (keyof Drawing)[];
    for (const key of settings) {
      const filled = drawings.some((item) => item[key] !== null && item[key] !== undefined);
      expect([key, filled]).toEqual([key, true]);
    }
    expect(new Set(drawings.map((item) => item.kind))).toEqual(
      new Set(["simple", "categorized", "graduated"]),
    );

    // Wherever the field's name stands in the model, its key says that it is a field.
    const places: string[] = [];
    const walk = (node: unknown, path: string, key: string): void => {
      if (node === from) {
        places.push(path);
        expect([path, isFieldKey(key)]).toEqual([path, true]);
      } else if (Array.isArray(node)) {
        for (const [index, item] of node.entries()) walk(item, `${path}[${index}]`, key);
      } else if (typeof node === "object" && node !== null) {
        for (const [name, value] of Object.entries(node)) walk(value, `${path}.${name}`, name);
      }
    };
    walk(found.spec.metadata?.[EDITOR_KEY], "", "");
    // Categories, classes, label, size, draw order, and a filter's conditions at every depth.
    expect(places.map((path) => path.replace(/^\.drawings\[\d+\]\./, "")).sort()).toEqual([
      "categorized.attribute",
      "filter.all[0].attr",
      "filter.any[0].attr",
      "filter.any[1].not.attr",
      "filter.attr",
      "graduated.attribute",
      "heat.weightAttribute",
      "label.attribute",
      "label.attribute",
      "label.secondAttribute",
      "label.sortAttribute",
      "order.attribute",
      "raised.baseAttribute",
      "raised.heightAttribute",
      "size.attribute",
    ]);
  });

  it("knows a field by its key", () => {
    expect(["attribute", "attr", "sortAttribute", "heightAttribute"].every(isFieldKey)).toBe(true);
    expect(["name", "value", "attributes", "font", "id"].some(isFieldKey)).toBe(false);
  });
});
