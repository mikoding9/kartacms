/** Line patterns and draw order (D-232): what is written, what MapLibre makes of it, what is read back. */
import type { MapFilterLayer } from "@karta/job-types/map-filter";
import { createPropertyExpression, validateStyleMin } from "karta-test-style-spec";
import { describe, expect, it } from "vitest";
import type { StyleLayer } from "../api/types.ts";
import { jsonOnlyReasons } from "./jsonOnly.ts";
import {
  DASH_PATTERNS,
  dashFor,
  type LineLook,
  type OrderSettings,
  orderAlong,
  parseDash,
  patternDash,
  patternOf,
  reachOf,
  tidyLook,
} from "./lines.ts";
import {
  type Drawing,
  defaultDrawing,
  type EditorModel,
  type GeometryFamily,
  inferModel,
  modelOf,
  modelToLayers,
  modelToSpec,
  readModel,
  withoutModel,
} from "./model.ts";
import { previewLayers } from "./preview.ts";

const FAMILIES: GeometryFamily[] = ["point", "line", "polygon", "geometry"];
const layer: MapFilterLayer = {
  kind: "vector",
  sourceType: "upload",
  primaryKey: "id",
  attributes: [
    { name: "id", type: "integer" },
    { name: "kind", type: "text" },
    { name: "pop", type: "integer" },
  ],
};

function validate(layers: StyleLayer[]): string[] {
  const style = {
    version: 8,
    sources: { "karta:roads": { type: "vector", tiles: ["http://localhost/t/{z}/{x}/{y}"] } },
    layers: previewLayers("roads", layers),
  };
  return validateStyleMin(style).map((error) => error.message);
}

const one = (family: GeometryFamily, change: Partial<Drawing>): Drawing => ({
  ...defaultDrawing(family),
  ...change,
});
const write = (family: GeometryFamily, change: Partial<Drawing>) =>
  modelToLayers(modelOf(one(family, change)), family);
const layerOf = (layers: StyleLayer[], id: string) =>
  layers.find((item) => item.id === id) as StyleLayer & {
    paint: Record<string, unknown>;
    layout?: Record<string, unknown>;
  };

const LOOKS: LineLook[] = [
  { dash: [4, 2] },
  { dash: [0, 2.5] },
  { cap: "square" },
  { join: "bevel" },
  { blur: 4 },
  { offset: -3 },
  { dash: [4, 2, 1, 2], cap: "square", join: "bevel", blur: 1.5, offset: 2.5 },
];
const ORDERS: OrderSettings[] = [
  { attribute: "pop", top: "small" },
  { attribute: "pop", top: "large" },
];

describe("what a look writes", () => {
  it("writes nothing for a drawing without these settings", () => {
    for (const family of FAMILIES) {
      const plain = JSON.stringify(write(family, {}));
      expect(JSON.stringify(write(family, { line: null, outline: null, order: null }))).toBe(plain);
      expect(plain).not.toMatch(/dasharray|blur|offset|sort-key/);
    }
  });

  it("gives lines and outlines each their own", () => {
    const layers = write("geometry", {
      line: { dash: [2, 1], cap: "butt", blur: 2 },
      outline: { dash: [1, 1], join: "round", offset: 3 },
    });
    expect(layerOf(layers, "line")).toMatchObject({
      layout: { "line-cap": "butt", "line-join": "round" },
      paint: { "line-dasharray": [2, 1], "line-blur": 2 },
    });
    expect(layerOf(layers, "outline").layout).toEqual({ "line-join": "round" });
    expect(layerOf(layers, "outline").paint).toMatchObject({
      "line-dasharray": [1, 1],
      "line-offset": 3,
    });
    // An outline is a line layer of its own; the fill has nothing of it.
    expect(layerOf(layers, "fill").paint).toEqual({
      "fill-color": "#2563eb",
      "fill-opacity": 0.25,
    });
  });

  it("lets blur and offset grow with the width by zoom, and keeps the dash in line widths", () => {
    const [line] = write("line", {
      line: { dash: [4, 2], blur: 2, offset: -3 },
      zoom: { from: 6, to: 14, factor: 3 },
      size: { attribute: "pop", min: 0, max: 9, radius: [1, 2], width: [1, 8] },
    });
    const curve = (from: number, to: number) => [
      ...["interpolate", ["linear"], ["zoom"]],
      ...[6, from, 14, to],
    ];
    expect(line?.paint).toMatchObject({
      "line-blur": curve(2, 6),
      "line-offset": curve(-3, -9),
      "line-dasharray": [4, 2],
    });
    expect(validate(line ? [line] : [])).toEqual([]);
  });
});

describe("what an order writes", () => {
  const keyOf = (order: OrderSettings, properties: Record<string, unknown>) => {
    const key = layerOf(write("line", { order }), "line").layout?.["line-sort-key"];
    const made = createPropertyExpression(key, "layers[0].layout.line-sort-key", {
      type: "number",
      "property-type": "data-driven",
      expression: { interpolated: false, parameters: ["zoom", "feature"] },
    });
    expect(made.result).toBe("success");
    return made.value.evaluate({ zoom: 3 }, { properties }) as number;
  };

  it("draws the wanted end last, and what has no value first", () => {
    for (const top of ["small", "large"] as const) {
      const order = { attribute: "pop", top };
      const [small, large] = [keyOf(order, { pop: -5 }), keyOf(order, { pop: 900 })];
      expect(top === "small" ? small > large : large > small).toBe(true);
      for (const none of [{}, { pop: null }, { pop: "unknown" }])
        expect(keyOf(order, none)).toBeLessThan(Math.min(small, large));
      // Published tiles carry a `numeric` column as text.
      expect(keyOf(order, { pop: "900" })).toBe(large);
    }
  });

  it("orders fills, lines and circles, never outlines", () => {
    const layers = write("geometry", { order: { attribute: "pop", top: "large" } });
    const keys = layers.map((item) => Object.keys(item.layout ?? {}).filter((k) => /sort/.test(k)));
    expect(keys).toEqual([["fill-sort-key"], [], ["line-sort-key"], ["circle-sort-key"]]);
    expect(validate(layers)).toEqual([]);
  });

  it("takes the place of the order that a size gives circles, and only when chosen", () => {
    const size = { attribute: "mag", min: 0, max: 9, radius: [1, 2], width: [1, 8] } as const;
    const sized = { size: { ...size, radius: [1, 2], width: [1, 8] } } as Partial<Drawing>;
    const key = (order?: OrderSettings) =>
      layerOf(write("point", { ...sized, ...(order && { order }) }), "circle").layout;
    expect(JSON.stringify(key())).toContain("mag");
    expect(JSON.stringify(key({ attribute: "pop", top: "large" }))).not.toContain("mag");
    // As the data has them.
    expect(key({ attribute: "", top: "small" })).toBeUndefined();
  });
});

describe("an order beside the size's field", () => {
  const mag: OrderSettings = { attribute: "mag", top: "small" };
  it("is written for a new size, follows its field, and goes with it", () => {
    expect(orderAlong(undefined, "", "mag")).toEqual(mag);
    expect(orderAlong(mag, "mag", "pop")).toEqual({ attribute: "pop", top: "small" });
    expect(orderAlong(mag, "mag", "")).toBeNull();
  });

  it("leaves a choice of another field, and circles sized before, as they are", () => {
    const pop: OrderSettings = { attribute: "pop", top: "large" };
    expect(orderAlong(pop, "", "mag")).toBe(pop);
    expect(orderAlong(pop, "mag", "")).toBe(pop);
    expect(orderAlong(undefined, "mag", "mag")).toBeUndefined();
    expect(orderAlong(undefined, "mag", "pop")).toBeUndefined();
  });
});

describe("patterns", () => {
  it("look as long with any ends, and are known again", () => {
    for (const pattern of DASH_PATTERNS) {
      for (const cap of ["butt", "round", "square"] as const) {
        const dash = patternDash(pattern, cap);
        expect(patternOf(dash, cap)).toBe(pattern);
        expect(parseDash(dash.join(", "), cap)).toEqual({ ok: true, dash });
        expect(dashFor(dash, cap, "round")).toEqual(patternDash(pattern, "round"));
      }
    }
    // Round ends need a dash of 0 for a dot.
    expect(patternDash("dots", "round")[0]).toBe(0);
    // A person's own dot stays seen with other ends.
    expect(dashFor([0, 3], "round", "butt")).toEqual([1, 3]);
    expect(dashFor([3, 3], "round", "butt")).toEqual([3, 3]);
  });

  it("says what is wrong with typed lengths", () => {
    const error = (text: string, cap: "round" | "butt" = "round") => {
      const read = parseDash(text, cap);
      return read.ok ? null : read.error;
    };
    expect(parseDash(" 4  2; 1.5,.5 ", "butt")).toEqual({ ok: true, dash: [4, 2, 1.5, 0.5] });
    expect(error("")).toMatch(/for example/);
    expect(error("4, x")).toMatch(/Use numbers/);
    expect(error("-4, 2")).toMatch(/Use numbers/);
    expect(error("4")).toMatch(/pairs/);
    expect(error("4, 2, 1")).toMatch(/pairs/);
    expect(error("4, 0")).toMatch(/solid/);
    expect(error("400, 2")).toMatch(/at most 100/);
    expect(error("1,1,1,1,1,1,1,1,1,1")).toMatch(/At most 8/);
    expect(error("0, 2")).toBeNull();
    expect(error("0, 2", "butt")).toMatch(/dot with round ends/);
  });

  it("reads a decimal comma where it is clear, and asks where it isn't", () => {
    const read = (text: string) => {
      const result = parseDash(text, "butt");
      return result.ok ? result.dash : result.error;
    };
    expect(read("1,5 2,5")).toEqual([1.5, 2.5]);
    expect(read("1,5; 2")).toEqual([1.5, 2]);
    expect(read(" 4,2,1,2 ")).toEqual([4, 2, 1, 2]);
    expect(read("4, 2, 1, 2")).toEqual([4, 2, 1, 2]);
    expect(read("1.5,2.5")).toEqual([1.5, 2.5]);
    for (const unclear of ["1,5, 2,5", "6, 3,1", "4,2,1 2", "1,5 2.5"])
      expect(read(unclear), unclear).toMatch(/^Use a point for decimals/);
  });

  it("reach as far as the offset and half the width, where they are largest", () => {
    expect(reachOf(-5, 2, 4)).toBe(24);
    expect(reachOf(6, 5, 1)).toBe(8.5);
    expect(reachOf(6, 2, 0.5)).toBe(7);
  });

  it("keeps only what is not usual", () => {
    expect(tidyLook({ cap: "round", join: "round", blur: 0, offset: 0 }, "line")).toBeNull();
    expect(tidyLook({ cap: "round", join: "round" }, "outline")).toEqual({
      cap: "round",
      join: "round",
    });
  });
});

describe("reading", () => {
  it("gives back from the layers alone what the form wrote", () => {
    let count = 0;
    for (const family of ["line", "polygon", "geometry", "point"] as const) {
      const looks: Partial<Drawing>[] = LOOKS.flatMap((look) => [
        ...(family === "line" || family === "geometry" ? [{ line: look }] : []),
        ...(family === "polygon" || family === "geometry" ? [{ outline: look }] : []),
        ...(family === "geometry" ? [{ line: look, outline: LOOKS[6] as LineLook }] : []),
      ]);
      for (const change of [
        ...looks,
        ...ORDERS.flatMap((order) => [{ order }, { ...looks[0], order }]),
      ]) {
        const drawings = [
          { ...one(family, change), id: "d2", name: "Top" },
          { ...one(family, { color: "#ffffff" }), name: "Under" },
        ];
        const spec = withoutModel(modelToSpec(modelOf(...drawings), family, undefined, layer));
        expect(validate(spec.layers)).toEqual([]);
        const read = inferModel(spec, family, layer);
        expect(read?.drawings, JSON.stringify([family, change])).toEqual(drawings);
        expect(modelToLayers(read as EditorModel, family, { layer })).toEqual(spec.layers);
        count += 1;
      }
    }
    expect(count).toBeGreaterThan(40);
  });

  it("reads a hand-written line's own ends and corners, MapLibre's where it says nothing", () => {
    const paint = { "line-color": "#ff0000", "line-width": 2, "line-dasharray": [2, 2] };
    const model = inferModel({ layers: [{ id: "a", type: "line", paint }] }, "line");
    expect(model?.drawings[0]?.line).toEqual({ dash: [2, 2], cap: "butt", join: "miter" });
  });

  it("reads one line layer for lines and outlines as both", () => {
    const types = (...names: string[]) => [
      "in",
      ["geometry-type"],
      ["literal", names.flatMap((name) => [name, `Multi${name}`])],
    ];
    const layers = (dash: object): StyleLayer[] => [
      { id: "f", type: "fill", filter: types("Polygon"), paint: { "fill-color": "#ff0000" } },
      {
        id: "l",
        type: "line",
        filter: types("Polygon", "LineString"),
        paint: { "line-color": "#ff0000", ...dash },
      },
      { id: "c", type: "circle", filter: types("Point"), paint: { "circle-color": "#ff0000" } },
    ];
    const [plain] = inferModel({ layers: layers({}) }, "geometry")?.drawings ?? [];
    expect(plain).toBeDefined();
    // As it was drawn: a line of the form has round ends and corners where nothing is said.
    expect(plain).toMatchObject({ line: { cap: "butt", join: "miter" } });
    expect(plain).not.toHaveProperty("outline");
    const saved = layerOf(modelToLayers(modelOf(plain as Drawing), "geometry"), "line");
    expect(saved.layout).toEqual({ "line-cap": "butt", "line-join": "miter" });
    const [dashed] =
      inferModel({ layers: layers({ "line-dasharray": [2, 2] }) }, "geometry")?.drawings ?? [];
    expect(dashed).toMatchObject({
      outline: { dash: [2, 2] },
      line: { dash: [2, 2], cap: "butt" },
    });
  });

  it("leaves JSON-only what the form could not have written, and says why", () => {
    const reasons = (more: object) => {
      const layers = [
        { id: "a", type: "line", paint: { "line-color": "#ff0000" }, ...more },
      ] as StyleLayer[];
      expect(inferModel({ layers }, "line", layer)).toBeNull();
      return jsonOnlyReasons({ layers }, "line", layer).join(" ");
    };
    expect(reasons({ paint: { "line-dasharray": [2, 1, 3] } })).toBe(
      "The dash lengths are not in pairs of a dash and a gap.",
    );
    expect(
      reasons({ paint: { "line-dasharray": ["step", ["zoom"], ["literal", [1, 2]]] } }),
    ).toContain("could not have written the expression in “line-dasharray”");
    expect(reasons({ layout: { "line-sort-key": ["get", "pop"] } })).toContain("“line-sort-key”");
    expect(reasons({ layout: { "line-miter-limit": 4 } })).toContain("no setting");
    // Shapes of one drawing in different orders.
    const mixed = write("geometry", { order: ORDERS[0] as OrderSettings }).map((item) =>
      item.type === "line" ? ({ ...item, layout: undefined } as StyleLayer) : item,
    );
    expect(inferModel({ layers: mixed }, "geometry", layer)).toBeNull();
    // What is read back is not blamed for what isn't.
    const [zoomed] = write("line", {
      zoom: { from: 6, to: 14, factor: 3 },
      line: { dash: [4, 2] },
      order: ORDERS[0] as OrderSettings,
    });
    expect(jsonOnlyReasons({ layers: [zoomed as StyleLayer] }, "line", layer)).toHaveLength(1);
  });

  it("refuses stored settings it does not know, so the style is not rewritten", () => {
    const base = one("line", {});
    const read = (more: object) =>
      readModel({ "karta:editor": { version: 2, drawings: [{ ...base, ...more }] } });
    expect(read({ line: null, outline: null, order: null })).toEqual(modelOf(base));
    for (const broken of [
      { line: { dash: [1] } },
      { line: { cap: "pointed" } },
      { outline: { blur: -1 } },
      { outline: "dashed" },
      { order: { attribute: "pop", top: "middle" } },
      { order: { top: "small" } },
    ])
      expect(read(broken)).toBeNull();
  });
});
