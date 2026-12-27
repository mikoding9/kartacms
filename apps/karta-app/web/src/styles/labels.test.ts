/** A drawing's label beyond its text and font (D-231): labels.ts, and what a new one starts with. */
import { createPropertyExpression, validateStyleMin } from "karta-test-style-spec";
import { describe, expect, it } from "vitest";
import type { StyleLayer } from "../api/types.ts";
import { makeLayer } from "../test/utils.tsx";
import { jsonOnlyReasons } from "./jsonOnly.ts";
import { firstLabelAttribute, labelAttributes, labelForMark, newLabel } from "./labelStart.ts";
import { type LabelOptions, placesFor } from "./labels.ts";
import {
  type Drawing,
  defaultDrawing,
  defaultLabel,
  EDITOR_KEY,
  type EditorModel,
  type GeometryFamily,
  inferModel,
  modelFields,
  modelOf,
  modelToLayers,
  modelToSpec,
  readModel,
  withoutModel,
} from "./model.ts";
import { previewLayers } from "./preview.ts";

const FAMILIES: GeometryFamily[] = ["point", "line", "polygon", "geometry"];

function validate(layers: StyleLayer[]): string[] {
  const style = {
    version: 8,
    sources: { "karta:towns": { type: "vector", tiles: ["http://localhost/t/{z}/{x}/{y}"] } },
    glyphs: "http://localhost/pub/fonts/{fontstack}/{range}.pbf",
    layers: previewLayers("towns", layers),
  };
  return validateStyleMin(style).map((error) => error.message);
}

const withLabel = (
  family: GeometryFamily,
  options: LabelOptions,
  more: Partial<Drawing> = {},
): Drawing => ({
  ...defaultDrawing(family),
  ...more,
  label: { ...defaultLabel("name", ["Noto Sans Regular"]), ...options },
});
const layersOf = (drawing: Drawing, family: GeometryFamily) =>
  modelToLayers(modelOf(drawing), family);
const layoutOf = (drawing: Drawing, family: GeometryFamily) =>
  (layersOf(drawing, family).find((layer) => layer.id === "label")?.layout ?? {}) as Record<
    string,
    unknown
  >;

/** An expression's value for a feature, as MapLibre works it out. */
function evaluated(
  expression: unknown,
  type: string,
  properties: Record<string, unknown>,
  zoom = 0,
): unknown {
  const made = createPropertyExpression(expression, "layers[0].layout.x", {
    type,
    "property-type": "data-driven",
    expression: { interpolated: true, parameters: ["zoom", "feature"] },
  });
  expect(made.result).toBe("success");
  return made.value.evaluate({ zoom }, { properties });
}

const ALL: LabelOptions[] = [
  {},
  { capitals: true },
  { letterSpacing: 0.15 },
  { secondAttribute: "kind" },
  { overlap: true },
  { sortAttribute: "pop" },
  { sortAttribute: "pop", sortOrder: "smallest" },
  { sortAttribute: "pop", overlap: true },
  { sortAttribute: "pop", sortOrder: "smallest", overlap: true },
  {
    capitals: true,
    letterSpacing: 0.1,
    secondAttribute: "kind",
    overlap: true,
    sortAttribute: "pop",
  },
];

describe("a label's options (D-231)", () => {
  it.each(FAMILIES)("%s: MapLibre takes every one, and the form reads each back", (family) => {
    let count = 0;
    for (const place of [undefined, ...placesFor(family)]) {
      for (const distance of [undefined, 0, 3, 12.5]) {
        for (const options of ALL) {
          for (const mark of ["shape", "none"] as const) {
            const drawing = withLabel(
              family,
              {
                ...options,
                ...(place && { place }),
                ...(place && distance !== undefined && { distance }),
              },
              { mark },
            );
            const spec = JSON.parse(JSON.stringify(modelToSpec(modelOf(drawing), family)));
            expect(validate(spec.layers)).toEqual([]);
            expect(readModel(spec.metadata)).toEqual(modelOf(drawing));
            // From the layers alone: the very same layers, and the same settings.
            const bare = withoutModel(spec);
            const read = inferModel(bare, family) as EditorModel;
            expect(read, JSON.stringify(drawing.label)).not.toBeNull();
            expect(modelToLayers(read, family)).toEqual(spec.layers);
            expect(read.drawings).toHaveLength(1);
            expect(read.drawings[0]?.label).toMatchObject(options);
            if (place && distance !== undefined && place !== "center" && place !== "line")
              expect(read.drawings[0]?.label).toMatchObject({ place, distance });
            count += 1;
          }
        }
      }
    }
    expect(count).toBeGreaterThan(400);
  });

  it("writes nothing for a label without any", () => {
    const written = { "text-font": ["Noto Sans Regular"], "text-size": 12 };
    const text = { "text-field": ["to-string", ["get", "name"]] };
    expect(layoutOf(withLabel("polygon", {}), "polygon")).toEqual({ ...text, ...written });
    expect(JSON.stringify(layoutOf(withLabel("point", {}), "point"))).toBe(
      JSON.stringify({ ...text, ...written, "text-offset": [0, 1.2], "text-anchor": "top" }),
    );
    expect(JSON.stringify(layoutOf(withLabel("line", {}), "line"))).toBe(
      JSON.stringify({ ...text, ...written, "symbol-placement": "line" }),
    );
    // Off is as good as absent.
    const off = { capitals: false, letterSpacing: 0, overlap: false };
    expect(layoutOf(withLabel("polygon", off), "polygon")).toEqual({ ...text, ...written });
  });

  it("puts a place that the geometry doesn't have where that geometry's labels are", () => {
    expect(layoutOf(withLabel("polygon", { place: "line-above", distance: 9 }), "polygon")).toEqual(
      layoutOf(withLabel("polygon", {}), "polygon"),
    );
    expect(placesFor("point")).not.toContain("line");
    expect(placesFor("polygon")).not.toContain("line");
    expect(placesFor("geometry")).not.toContain("line");
  });

  it("leaves a stored style alone when an option is not one it can read", () => {
    const stored = (label: object) => ({
      [EDITOR_KEY]: JSON.parse(
        JSON.stringify(
          modelOf({ ...withLabel("point", {}), label: { ...defaultLabel("name", []), ...label } }),
        ),
      ),
    });
    expect(readModel(stored({}))).not.toBeNull();
    for (const label of [
      { place: "top" },
      { distance: "3" },
      { capitals: 1 },
      { letterSpacing: "wide" },
      { overlap: "yes" },
      { secondAttribute: 4 },
      { sortAttribute: ["pop"] },
      { sortOrder: "largest first" },
    ])
      expect(readModel(stored(label)), JSON.stringify(label)).toBeNull();
  });

  it("names the fields of the second line and of the order", () => {
    const drawing = withLabel("point", { secondAttribute: "kind", sortAttribute: "pop" });
    expect(modelFields(modelOf(drawing)).sort()).toEqual(["kind", "name", "pop"]);
  });
});

describe("the second line", () => {
  const text = (options: LabelOptions, properties: Record<string, unknown>, family = "point") =>
    String(
      evaluated(
        layoutOf(withLabel(family as GeometryFamily, options), family as GeometryFamily)[
          "text-field"
        ],
        "formatted",
        properties,
      ),
    );
  const second = { secondAttribute: "kind" };

  it("leaves no empty line where a value is missing", () => {
    expect(text(second, { name: "Bern", kind: "capital" })).toBe("Bern\ncapital");
    expect(text(second, { name: "Bern", kind: 7 })).toBe("Bern\n7");
    expect(text(second, { name: "Bern", kind: null })).toBe("Bern");
    expect(text(second, { name: "Bern", kind: "" })).toBe("Bern");
    expect(text(second, { name: "Bern" })).toBe("Bern");
    // Without the first there is no label, as with one line.
    expect(text(second, { kind: "capital" })).toBe("");
  });

  it("follows on the same line where the text runs along it", () => {
    const road = { name: "Main Road", kind: "A1" };
    expect(text(second, road, "line")).toBe("Main Road · A1");
    expect(text({ ...second, place: "line-above" }, road, "line")).toBe("Main Road · A1");
    expect(text({ ...second, place: "above" }, road, "line")).toBe("Main Road\nA1");
    expect(text(second, { name: "Main Road" }, "line")).toBe("Main Road");
  });
});

describe("the distance", () => {
  const SIZE = 12;
  /** Pixels from the point to the text. */
  const gap = (drawing: Drawing, properties: Record<string, unknown> = {}, zoom = 0) =>
    (evaluated(
      layoutOf(drawing, "point")["text-radial-offset"],
      "number",
      properties,
      zoom,
    ) as number) * SIZE;
  const below: LabelOptions = { place: "below", distance: 4 };

  it("is counted from the circle's edge, its outline too", () => {
    expect(gap(withLabel("point", below, { radius: 10, strokeWidth: 2 }))).toBeCloseTo(16, 1);
    // A drawing of labels only has no circle.
    expect(gap(withLabel("point", below, { radius: 10, mark: "none" }))).toBeCloseTo(4, 1);
  });

  it("follows a circle whose size comes from a field", () => {
    const size = {
      attribute: "pop",
      min: 0,
      max: 100,
      radius: [3, 23] as [number, number],
      width: [1, 8] as [number, number],
    };
    const drawing = withLabel("point", below, { size, strokeWidth: 1 });
    expect(gap(drawing, { pop: 0 })).toBeCloseTo(8, 1);
    expect(gap(drawing, { pop: 25 })).toBeCloseTo(18, 1);
    expect(gap(drawing, { pop: 100 })).toBeCloseTo(28, 1);
    expect(gap(drawing, { pop: 900 })).toBeCloseTo(28, 1);
    expect(gap(drawing, {})).toBeCloseTo(8, 1);
  });

  it("is never on a circle that grows with the zoom, up to the next whole zoom", () => {
    const zoom = { from: 6, to: 14, factor: 3 };
    const drawing = withLabel("point", { place: "below", distance: 0 }, { radius: 8, zoom });
    for (let tile = 0; tile <= 20; tile += 1) {
      for (const at of [tile, tile + 0.5, tile + 0.99]) {
        const grown = Math.min(1, Math.max(0, (at - zoom.from) / (zoom.to - zoom.from)));
        const edge = (8 + drawing.strokeWidth) * (1 + 2 * grown);
        // MapLibre works the offset out for the tile's whole zoom.
        expect(gap(drawing, {}, tile)).toBeGreaterThanOrEqual(edge - 0.01);
      }
    }
  });

  it("is counted from a line's edge, and by the line height along it", () => {
    const line = (options: LabelOptions, more: Partial<Drawing> = {}) =>
      layoutOf(withLabel("line", options, { lineWidth: 6, ...more }), "line");
    expect(line({ place: "below", distance: 3 })).toMatchObject({
      "symbol-placement": "line-center",
      "text-rotation-alignment": "viewport",
      "text-anchor": "top",
      "text-radial-offset": 0.5,
    });
    const along = line({ place: "line-above", distance: 3 });
    expect(along).toMatchObject({
      "symbol-placement": "line",
      "text-anchor": "bottom",
      "text-line-height": 2,
    });
    // An offset would be on the other side of a line drawn from right to left.
    expect(along).not.toHaveProperty("text-offset");
    expect(along).not.toHaveProperty("text-radial-offset");
    // The widest, as a line height can't differ by feature.
    const size = { attribute: "pop", min: 0, max: 9, radius: [1, 2], width: [2, 18] } as const;
    expect(
      line(
        { place: "line-below", distance: 3 },
        { size: { ...size, radius: [1, 2], width: [2, 18] } },
      )["text-line-height"],
    ).toBe(3);
  });
});

describe("which label wins", () => {
  const order = (options: LabelOptions) => {
    const key = layoutOf(withLabel("point", options), "point")["symbol-sort-key"];
    const towns = [{ pop: 5 }, { pop: null }, { pop: -3 }, { pop: 900 }, {}, { pop: 0 }];
    return towns
      .map((town) => ({ pop: town.pop ?? null, key: evaluated(key, "number", town) as number }))
      .sort((a, b) => a.key - b.key)
      .map((town) => town.pop);
  };

  it("places the winner first, and those without a value last", () => {
    expect(order({ sortAttribute: "pop" })).toEqual([900, 5, 0, -3, null, null]);
    expect(order({ sortAttribute: "pop", sortOrder: "smallest" })).toEqual([
      -3,
      0,
      5,
      900,
      null,
      null,
    ]);
  });

  it("draws the winner last, on top, where labels may overlap", () => {
    expect(order({ sortAttribute: "pop", overlap: true })).toEqual([null, null, -3, 0, 5, 900]);
    expect(order({ sortAttribute: "pop", overlap: true, sortOrder: "smallest" })).toEqual([
      null,
      null,
      900,
      5,
      0,
      -3,
    ]);
  });
});

describe("reading a label from layers", () => {
  it("counts the distance from the drawing's shape, or from the point where it is nearer", () => {
    const [circle, label] = layersOf(
      withLabel("point", { place: "above", distance: 6 }, { radius: 9 }),
      "point",
    );
    const near = {
      ...label,
      layout: { ...(label?.layout as object), "text-radial-offset": 0.25 },
    } as StyleLayer;
    const layers = [circle as StyleLayer, near];
    const read = inferModel({ layers }, "point");
    expect(read?.drawings).toMatchObject([
      { mark: "none", label: { place: "above", distance: 3 } },
      { mark: "shape", label: null },
    ]);
    expect(
      modelToLayers(read as EditorModel, "point").map(({ layout, paint }) => ({ layout, paint })),
    ).toEqual(layers.map(({ layout, paint }) => ({ layout, paint })));
  });

  it("leaves JSON-only what the form could not have written, and says why", () => {
    const [circle, label] = layersOf(withLabel("point", { place: "above" }), "point");
    const reasons = (layout: object) => {
      const layers = [
        circle as StyleLayer,
        { ...label, layout: { ...(label?.layout as object), ...layout } } as StyleLayer,
      ];
      expect(inferModel({ layers }, "point")).toBeNull();
      return jsonOnlyReasons({ layers }, "point");
    };
    expect(reasons({ "text-anchor": "top-left" })).toEqual([
      "A label here stands where the visual editor could not have put it, by its “text-anchor”.",
    ]);
    expect(reasons({ "text-field": ["concat", ["get", "name"], "!"] })).toEqual([
      "A label here is more than the values of one or two fields.",
    ]);
    expect(reasons({ "text-transform": "lowercase" })).toEqual([
      "The visual editor writes labels as they are or in capitals, not with “text-transform” “lowercase”.",
    ]);
    expect(reasons({ "text-padding": 9 })).toEqual([
      "The visual editor has no setting for “text-padding”.",
    ]);
    expect(reasons({ "symbol-sort-key": 4 })).toEqual([]);
  });

  it("blames the circle, not its label, for a size that can't be read back", () => {
    const layers = layersOf(
      withLabel("point", { place: "below", distance: 4 }, { zoom: { from: 6, to: 14, factor: 3 } }),
      "point",
    );
    expect(inferModel({ layers }, "point")).toBeNull();
    expect(jsonOnlyReasons({ layers }, "point")).toHaveLength(1);
    expect(jsonOnlyReasons({ layers }, "point")[0]).toContain("sizes that grow with the zoom");
  });
});

describe("a new label", () => {
  const layerWith = (attributes: [string, string][], more = {}) =>
    makeLayer({
      geometryType: "Point",
      primaryKey: "karta_fid",
      attributes: [
        { name: "karta_fid", type: "bigint" },
        { name: "geom", type: "geometry" },
        ...attributes.map(([name, type]) => ({ name, type })),
      ],
      ...more,
    });

  it("starts on the first sensible text, never on the feature id", () => {
    expect(firstLabelAttribute(layerWith([["pop", "integer"]]))).toBe("pop");
    expect(
      firstLabelAttribute(
        layerWith([
          ["pop", "integer"],
          ["code", "text"],
          ["name", "text"],
        ]),
      ),
    ).toBe("name");
    expect(
      firstLabelAttribute(
        layerWith([
          ["code", "text"],
          ["name_en", "text"],
        ]),
      ),
    ).toBe("name_en");
    // A picture's address is no name.
    expect(
      firstLabelAttribute(
        layerWith(
          [
            ["photo", "text"],
            ["town", "text"],
          ],
          { fields: [{ name: "photo", display: "image" }] },
        ),
      ),
    ).toBe("town");
    expect(
      firstLabelAttribute(
        layerWith(
          [
            ["name", "text"],
            ["code", "text"],
          ],
          { popupTitle: "code" },
        ),
      ),
    ).toBe("code");
    expect(firstLabelAttribute(layerWith([]))).toBe("");
    expect(labelAttributes(layerWith([]))).toEqual([]);
    // A text key is one of the tiles' properties; a number key is not.
    const keyed = (type: string) =>
      labelAttributes(makeLayer({ primaryKey: "id", attributes: [{ name: "id", type }] }));
    expect(keyed("integer")).toEqual([]);
    expect(keyed("text")).toHaveLength(1);
  });

  it("has the same font every time, and stands off the circle", () => {
    const layer = layerWith([["name", "text"]]);
    const start = (family: GeometryFamily, more: Partial<Drawing> = {}, ...others: Drawing[]) => {
      const drawing = { ...defaultDrawing(family), ...more };
      return newLabel(layer, family, drawing, [drawing, ...others]);
    };
    expect(start("point")).toMatchObject({
      attribute: "name",
      font: "Noto Sans Regular",
      place: "below",
      distance: 4,
    });
    expect(start("geometry")).toMatchObject({ place: "below", distance: 4 });
    expect(start("line")).toMatchObject({ place: "line-above", distance: 2 });
    expect(start("polygon")).not.toHaveProperty("place");
    // Labels only: just outside the largest circle of another drawing.
    const only = { mark: "none" } as const;
    const other = (id: string, more: Partial<Drawing> = {}): Drawing => ({
      ...defaultDrawing("point", id),
      ...more,
    });
    const zoom = { from: 6, to: 14, factor: 3 };
    expect(start("point", only).distance).toBe(10);
    expect(start("point", only, other("d2", { radius: 20 }), other("d3")).distance).toBe(25);
    expect(start("point", only, other("d2", { radius: 20, zoom })).distance).toBe(10);
    expect(start("point", only, other("d2", { radius: 20, mark: "none" })).distance).toBe(10);
  });

  it("starts again where its drawing draws labels only, unless someone changed it", () => {
    const circles = { ...defaultDrawing("point", "d2"), radius: 20 };
    const switched = (options: LabelOptions, mark: Drawing["mark"] = "none") => {
      const drawing = withLabel("point", options, { mark: mark === "none" ? "shape" : "none" });
      return labelForMark([drawing, circles], drawing, mark, "point");
    };
    expect(switched({ place: "right", distance: 4 })).toMatchObject({ distance: 25 });
    expect(switched({ place: "right", distance: 7 })).toMatchObject({ distance: 7 });
    expect(switched({ place: "right", distance: 25 }, "shape")).toMatchObject({ distance: 4 });
    // An earlier version's label, 14 px from the point, would be on the circle.
    expect(switched({})).toMatchObject({ place: "below", distance: 25 });
  });
});
