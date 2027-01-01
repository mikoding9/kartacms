import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { StyleLayer } from "../api/types.ts";
import type { FieldView } from "../fields/format.ts";
import { legendColours } from "../page/data/values.ts";
import {
  type Drawing,
  defaultDrawing,
  defaultLabel,
  modelOf,
  modelToLayers,
} from "../styles/model.ts";
import { presetStops, RAMP_PRESETS, reliefExpression } from "../styles/relief.ts";
import {
  deriveLegend,
  inlineSymbols,
  isTransparent,
  type LegendInput,
  readLegendSettings,
} from "./derive.ts";
import type { Legend } from "./types.ts";

const derive = (layers: unknown[], rest: Omit<LegendInput, "layers"> = {}) =>
  deriveLegend({ layers: layers as StyleLayer[], locale: "en", ...rest });

const relief = (expression: unknown) => ({
  id: "relief",
  type: "color-relief",
  paint: { "color-relief-color": expression },
});

/** The rows as `key: label`, a gradient as `from-to`, each block after its heading. */
const summary = (legend: Legend | null) =>
  legend?.blocks.map((block) => [
    block.heading,
    ...(block.kind === "rows"
      ? block.rows.map((row) => `${row.key}: ${row.label}`)
      : [`${block.gradient.from}-${block.gradient.to}`]),
  ]);
const symbols = (legend: Legend | null) =>
  legend?.blocks.flatMap((block) =>
    block.kind === "rows" ? block.rows.map((r) => r.symbols) : [],
  );

const circle = (color: unknown, rest: object = {}) => ({
  id: "circle",
  type: "circle",
  paint: { "circle-color": color },
  ...rest,
});
const get = (name: string) => ["get", name];

const STYLES = join(import.meta.dirname, "../../../../../packages/schemas/styles");
const starting = (name: string): StyleLayer[] =>
  JSON.parse(readFileSync(join(STYLES, name), "utf8")).layers;

describe("the starting styles", () => {
  it("covers every file", () => {
    expect(
      readdirSync(STYLES)
        .filter((name) => name.endsWith(".json"))
        .sort(),
    ).toEqual([
      "geometry.json",
      "line.json",
      "point.json",
      "polygon.json",
      "raster-data.json",
      "raster-elevation.json",
      "raster.json",
    ]);
  });

  it("shows one swatch for one colour", () => {
    expect(symbols(derive(starting("polygon.json")))).toEqual([
      [
        {
          kind: "fill",
          color: "#2563eb",
          opacity: 0.25,
          outline: { color: "#1d4ed8", width: 1, opacity: 1 },
        },
      ],
    ]);
    expect(symbols(derive(starting("line.json")))).toEqual([
      [{ kind: "line", strokes: [{ color: "#2563eb", width: 2, opacity: 1 }] }],
    ]);
    expect(symbols(derive(starting("point.json")))?.[0]?.[0]).toMatchObject({
      kind: "circle",
      color: "#2563eb",
      opacity: 0.85,
      radius: 5,
      outline: { color: "#ffffff" },
    });
    const mixed = derive(starting("geometry.json"));
    expect(summary(mixed)).toEqual([[null, "single: null"]]);
    expect(symbols(mixed)?.[0]?.map((symbol) => symbol.kind)).toEqual(["fill", "line", "circle"]);
    expect(mixed && inlineSymbols(mixed)).toHaveLength(3);
  });

  it("shows a data raster's ramp, and nothing for a picture", () => {
    expect(summary(derive(starting("raster-data.json")))).toEqual([[null, "0-1"]]);
    expect(summary(derive(starting("raster-elevation.json")))).toEqual([[null, "0-1"]]);
    expect(derive(starting("raster.json"))).toBeNull();
  });
});

describe("a style of several drawings (D-229)", () => {
  const dot = (id: string, change: Partial<Drawing> = {}): Drawing => ({
    ...defaultDrawing("point", id, id),
    ...change,
  });
  const layer = {
    kind: "vector",
    sourceType: "upload",
    primaryKey: "id",
    attributes: [
      { name: "id", type: "integer" },
      { name: "capital", type: "boolean" },
    ],
  };
  const capitals = { attr: "capital", op: "eq", value: true } as const;

  it("has a row for each drawing of other features, called by the drawing's name", () => {
    const model = modelOf(
      dot("d2", { name: "Capitals", color: "#dc2626", filter: capitals }),
      dot("main", { name: "Towns" }),
    );
    const legend = derive(modelToLayers(model, "point", { layer }));
    // In the order of the form's list: the drawing on top first.
    expect(summary(legend)).toEqual([[null, "layer:d2-circle: Capitals", "layer:circle: Towns"]]);
    expect(symbols(legend)?.map((row) => row[0])).toMatchObject([
      { kind: "circle", color: "#dc2626" },
      { kind: "circle", color: "#2563eb" },
    ]);
  });

  it("lists the drawings top first for lines and polygons too", () => {
    for (const family of ["point", "line", "polygon"] as const) {
      const one = (id: string, name: string, filter: Drawing["filter"]): Drawing => ({
        ...defaultDrawing(family, id, name),
        filter,
      });
      const model = modelOf(
        one("d3", "Top", capitals),
        one("d2", "Middle", { attr: "id", op: "gt", value: 5 }),
        one("main", "Bottom", null),
      );
      const legend = derive(modelToLayers(model, family, { layer }));
      const [rows] = summary(legend) ?? [];
      expect(
        rows?.slice(1).map((row) => String(row).split(": ")[1]),
        family,
      ).toEqual(["Top", "Middle", "Bottom"]);
    }
  });

  it("keeps the order where a coloured drawing lies between two of one colour", () => {
    const kinds = {
      attribute: "id",
      categories: [{ value: 1, color: "#111111" }],
      otherColor: "#999999",
    };
    const id = (value: number) => ({ attr: "id", op: "gt", value }) as const;
    const model = modelOf(
      dot("d4", { name: "Top", filter: id(4) }),
      dot("d3", { name: "Kinds", kind: "categorized", categorized: kinds, filter: id(3) }),
      dot("d2", { name: "Third", filter: id(2) }),
      dot("main", { name: "Fourth" }),
    );
    const blocks = summary(derive(modelToLayers(model, "point", { layer })));
    expect(blocks).toHaveLength(3);
    expect(blocks?.[0]).toEqual([null, "layer:d4-circle: Top"]);
    expect(blocks?.[1]?.[0]).toBe("id");
    // Two of one colour next to each other share a block.
    expect(blocks?.[2]).toEqual([null, "layer:d2-circle: Third", "layer:circle: Fourth"]);
    // A style without drawings has its one colours together, as before.
    const plain = modelToLayers(model, "point", { layer }).map(({ metadata: _, ...rest }) => rest);
    expect(summary(derive(plain))).toHaveLength(2);
  });

  it("leaves out a drawing that is not in the legend, and then needs no name for the other", () => {
    const model = modelOf(
      dot("d2", { name: "Capitals", color: "#dc2626", filter: capitals, legend: false }),
      dot("main", { name: "Towns" }),
    );
    const legend = derive(modelToLayers(model, "point", { layer }));
    expect(summary(legend)).toEqual([[null, "single: null"]]);
    expect(symbols(legend)).toMatchObject([[{ kind: "circle", color: "#2563eb" }]]);
    const none = modelOf(dot("main", { legend: false }));
    expect(derive(modelToLayers(none, "point"))).toBeNull();
  });

  it("shows two drawings of the same features in one row: a line on its glow, a dot in its ring", () => {
    const line = (id: string, change: Partial<Drawing>): Drawing => ({
      ...defaultDrawing("line", id, id),
      ...change,
    });
    const glow = modelOf(
      line("d2", { name: "Line", color: "#dc2626", lineWidth: 2 }),
      line("main", { name: "Glow", color: "#ffffff", lineWidth: 8 }),
    );
    const legend = derive(modelToLayers(glow, "line"));
    expect(summary(legend)).toEqual([[null, "single: null"]]);
    expect(symbols(legend)).toMatchObject([
      [
        {
          kind: "line",
          strokes: [
            { color: "#ffffff", width: 8 },
            { color: "#dc2626", width: 2 },
          ],
        },
      ],
    ]);
    // Without the glow in the legend, the line alone.
    const plain = modelOf(
      ...glow.drawings.map((d) => (d.id === "main" ? { ...d, legend: false } : d)),
    );
    expect(symbols(derive(modelToLayers(plain, "line")))).toMatchObject([
      [{ kind: "line", strokes: [{ color: "#dc2626", width: 2 }] }],
    ]);
    const ring = modelOf(dot("d2", { radius: 3 }), dot("main", { radius: 9, color: "#ffffff" }));
    expect(symbols(derive(modelToLayers(ring, "point")))?.[0]).toHaveLength(2);
  });

  it("keeps the classes of a drawing, and names the plain one beside them", () => {
    const model = modelOf(
      dot("d2", { name: "Capitals", filter: capitals }),
      dot("main", {
        name: "By kind",
        kind: "categorized",
        categorized: {
          attribute: "kind",
          categories: [{ value: "a", color: "#111111" }],
          otherColor: "#999999",
        },
      }),
    );
    expect(summary(derive(modelToLayers(model, "point", { layer })))).toEqual([
      [null, "layer:d2-circle: Capitals"],
      ["kind", "value:a: a", "other: Other"],
    ]);
  });
});

describe("the visual editor's styles", () => {
  const families = ["point", "line", "polygon", "geometry"] as const;
  const categorized = (values: (string | number)[]): Partial<Drawing> => ({
    kind: "categorized",
    categorized: {
      attribute: "kind",
      categories: values.map((value, i) => ({ value, color: `#00000${i}` })),
      otherColor: "#999999",
    },
  });
  const graduated: Partial<Drawing> = {
    kind: "graduated",
    graduated: {
      attribute: "pop",
      method: "quantile",
      classes: 3,
      ramp: "blues" as never,
      breaks: [10, 20],
      colors: ["#111111", "#222222", "#333333"],
      noDataColor: "#cccccc",
    },
  };

  it.each(families)("reads a simple %s style as one swatch, with or without labels", (family) => {
    const model = { ...defaultDrawing(family), label: defaultLabel("name", []) };
    expect(summary(derive(modelToLayers(modelOf(model), family)))).toEqual([
      [null, "single: null"],
    ]);
  });

  it.each(families)("reads a categorized %s style", (family) => {
    const model = { ...defaultDrawing(family), ...categorized([1, 2]) };
    const legend = derive(modelToLayers(modelOf(model), family));
    expect(summary(legend)).toEqual([["kind", "value:1: 1", "value:2: 2", "other: Other"]]);
    expect(symbols(legend)?.[0]).toHaveLength(family === "geometry" ? 3 : 1);
    if (family === "polygon") {
      expect(symbols(legend)?.map(([symbol]) => symbol)).toMatchObject([
        { color: "#000000", outline: { color: "#1d4ed8" } },
        { color: "#000001", outline: { color: "#1d4ed8" } },
        { color: "#999999", outline: { color: "#1d4ed8" } },
      ]);
    }
  });

  it.each(families)("reads a graduated %s style with its no-data colour", (family) => {
    const model = { ...defaultDrawing(family), ...graduated };
    expect(summary(derive(modelToLayers(modelOf(model), family)))).toEqual([
      [
        "pop",
        "class:: Less than 10",
        "class:10: 10 to 20",
        "class:20: 20 or more",
        "nodata: No data",
      ],
    ]);
  });

  it("reads text categories, and one class only", () => {
    const model = { ...defaultDrawing("point"), ...categorized(["a", ""]) };
    expect(summary(derive(modelToLayers(modelOf(model), "point")))).toEqual([
      ["kind", "value:a: a", "value:: (empty)", "other: Other"],
    ]);
    const one = { ...defaultDrawing("point"), ...graduated };
    if (one.graduated) one.graduated = { ...one.graduated, breaks: [] };
    expect(summary(derive(modelToLayers(modelOf(one), "point")))).toEqual([
      ["pop", "class:: Any value", "nodata: No data"],
    ]);
  });

  it("shows an icon's picture", () => {
    const model = { ...defaultDrawing("point"), icon: { set: "maki", name: "park", size: 1 } };
    expect(symbols(derive(modelToLayers(modelOf(model), "point")))).toEqual([
      [{ kind: "icon", image: "karta-maki:park", color: "#2563eb", opacity: 0.85 }],
    ]);
  });
});

describe("the relief editor's styles", () => {
  const encoding = (offset: number, scale: number) => ({ offset, scale }) as never;
  const colors = RAMP_PRESETS[0]?.colors ?? [];

  it("leaves nodata out of a continuous ramp", () => {
    const stops = presetStops(colors, "continuous", 100, 200);
    const model = { mode: "continuous" as const, stops, nodataTransparent: true };
    const context = { min: 100, max: 200, encoding: encoding(0, 0.1) };
    const legend = derive([relief(reliefExpression(model, context))], { valueStep: 0.1 });
    expect(summary(legend)).toEqual([[null, "100-200"]]);
    const [block] = legend?.blocks ?? [];
    expect(block?.kind === "gradient" && block.gradient.stops).toHaveLength(5);
  });

  it.each([
    ["fine steps", 0, 100, encoding(-10, 0.001)],
    ["whole numbers in narrow classes", 1, 11, encoding(0, 1)],
    ["steps wider than half a class", 1, 6, encoding(0, 1)],
    ["no encoding", -5, 5, null],
    ["a large offset", 1e6, 1e6 + 10, encoding(0, 0.01)],
  ])("reads classes back: %s", (_name, min, max, enc) => {
    const stops = presetStops(colors, "classes", min, max);
    const model = { mode: "classes" as const, stops, nodataTransparent: true };
    const legend = derive([relief(reliefExpression(model, { min, max, encoding: enc }))], {
      valueStep: (enc as { scale: number } | null)?.scale,
    });
    const [block] = legend?.blocks ?? [];
    if (block?.kind !== "rows") throw new Error("not classes");
    expect(block.rows.map((row) => row.key)).toEqual([
      "class:",
      ...stops.slice(1).map((stop) => `class:${stop.value}`),
    ]);
    expect(block.rows.map((row) => row.symbols[0])).toMatchObject(
      stops.map((stop) => ({ color: stop.color })),
    );
  });

  it("keeps a ramp with flat parts and real slopes a gradient", () => {
    const ramp = [0, "#000000", 40, "#000000", 90, "#ffffff", 100, "#ffffff"];
    expect(summary(derive([relief(["interpolate", ["linear"], ["elevation"], ...ramp])]))).toEqual([
      [null, "0-100"],
    ]);
  });
});

describe("JSON styles", () => {
  it("joins values of one category and formats with the field", () => {
    const fields: FieldView[] = [
      { name: "n", kind: "number", label: "Size", format: { thousands: true, suffix: " m" } },
    ];
    expect(
      summary(
        derive([circle(["match", get("n"), [1000, 2000], "red", 3, "blue", "grey"])], { fields }),
      ),
    ).toEqual([["Size", "value:1000: 1,000 m, 2,000 m", "value:3: 3 m", "other: Other"]]);
    expect(
      summary(
        derive([circle(["step", ["to-number", get("n"), 0], "red", 1500, "blue"])], { fields }),
      ),
    ).toEqual([["Size", "class:: Less than 1,500 m", "class:1500: 1,500 m or more"]]);
  });

  it("writes limits that were worked out as the style form does, and keeps their classes", () => {
    const steps = (...edges: number[]) =>
      circle(["step", ["to-number", get("n")], "red", ...edges.flatMap((edge) => [edge, "blue"])]);
    // As the earthquakes' depths have them.
    expect(summary(derive([steps(8.6099996566772, 10, 35.2560005187988)]))).toEqual([
      [
        "n",
        "class:: Less than 8.61",
        "class:8.6099996566772: 8.61 to 10",
        "class:10: 10 to 35.256",
        "class:35.2560005187988: 35.256 or more",
      ],
    ]);
    // Never two limits that read the same, nor fewer digits than the whole part has.
    const close = summary(derive([steps(1.00000012345, 1.00000098765, 12345678.901234)]));
    expect(close?.[0]).toContain("class:1.00000012345: 1 to 1.000001");
    expect(close?.[0]).toContain("class:12345678.901234: 12345679 or more");
    // What a person typed stays, and a field with its own decimals decides itself.
    expect(summary(derive([steps(52.370216, 1234567.5)]))?.[0]).toContain(
      "class:52.370216: 52.370216 to 1234567.5",
    );
    const fields: FieldView[] = [{ name: "n", kind: "number", format: { decimals: 1 } }];
    expect(summary(derive([steps(8.6499996566772)], { fields }))?.[0]).toContain(
      "class:: Less than 8.6",
    );
    const ramp = ["interpolate", ["linear"], get("n"), 0.1000000014901, "red", 9.6999998, "blue"];
    expect(summary(derive([circle(ramp)]))).toEqual([["n", "0.1-9.6999998"]]);
  });

  it("reads a gradient, near-vertical classes and wrappers", () => {
    const ramp = (...stops: unknown[]) =>
      circle(["interpolate", ["linear"], ["coalesce", get("n"), 0], ...stops]);
    expect(summary(derive([ramp(0, "red", 10, ["rgb", 0, 0, 255])]))).toEqual([["n", "0-10"]]);
    expect(summary(derive([ramp(0, "red", 9.99, "red", 10, "blue")]))).toEqual([
      ["n", "class:: Less than 10", "class:10: 10 or more"],
    ]);
    expect(symbols(derive([circle(["to-color", ["literal", "red"]])]))?.[0]).toMatchObject([
      { color: "red" },
    ]);
  });

  it.each([
    ["a colour from the data", ["get", "color"]],
    ["another case", ["case", ["==", ["get", "a"], 1], "red", "blue"]],
    ["a legacy function", { stops: [[0, "red"]] }],
    ["by zoom", ["interpolate", ["linear"], ["zoom"], 0, "red", 10, "blue"]],
    ["feature state", ["match", ["feature-state", "s"], "a", "red", "blue"]],
    ["a category without a fixed colour", ["match", ["get", "a"], 1, ["get", "c"], "blue"]],
    ["stops that fall", ["step", ["get", "a"], "red", 5, "blue", 4, "green"]],
    ["CSS that is no colour", "url(https://example.com/x.png)"],
    ["a CSS variable", "var(--x)"],
  ])("shows a neutral swatch for %s", (_name, color) => {
    expect(symbols(derive([circle(color)]))).toEqual([[{ kind: "unknown" }]]);
  });

  it("joins a casing and a line, and names layers with other filters", () => {
    const line = (id: string, color: unknown, width: unknown, filter?: unknown) => ({
      id: `karta:roads:${id}`,
      type: "line",
      ...(filter ? { filter } : {}),
      paint: { "line-color": color, "line-width": width },
    });
    const byKind = ["match", get("kind"), "a", "red", "blue"];
    const zoomed = ["interpolate", ["linear"], ["zoom"], 5, 1, 12, 6];
    const legend = derive([line("casing", "white", 8), line("line", byKind, zoomed)]);
    expect(summary(legend)).toEqual([["kind", "value:a: a", "other: Other"]]);
    expect(symbols(legend)?.[0]).toEqual([
      {
        kind: "line",
        strokes: [
          { color: "white", width: 8, opacity: 1 },
          { color: "red", width: 6, opacity: 1 },
        ],
      },
    ]);
    expect(
      summary(
        derive(
          [
            line("main", "red", 2, ["==", get("k"), 1]),
            line("side", "blue", 1, ["==", get("k"), 2]),
          ],
          {
            idPrefix: "karta:roads:",
            settings: { labels: { "layer:main": "Main road", "layer:gone": "x" } },
          },
        ),
      ),
    ).toEqual([[null, "layer:main: Main road", "layer:side: side"]]);
  });

  it("draws an outline alone, and leaves out what is not drawn", () => {
    const outline = { id: "o", type: "line", paint: { "line-color": "red" } };
    const fill = (paint: object) => ({ id: "f", type: "fill", paint });
    for (const paint of [{ "fill-opacity": 0 }, { "fill-color": "transparent" }]) {
      expect(symbols(derive([fill(paint), outline]))?.[0]).toMatchObject([
        { kind: "fill", color: null, outline: { color: "red" } },
      ]);
    }
    expect(derive([fill({ "fill-color": "#ff000000" })])).toBeNull();
    const some = ["match", get("k"), "a", "red", "rgba(0, 0, 0, 0)"];
    expect(summary(derive([circle(some)]))).toEqual([["k", "value:a: a"]]);
    expect(derive([{ id: "t", type: "symbol", layout: { "text-field": "x" } }])).toBeNull();
    expect(
      derive([
        { id: "b", type: "background" },
        { id: "h", type: "hillshade" },
      ]),
    ).toBeNull();
  });

  it("classifies by icon, and reads a heatmap", () => {
    const icons = ["match", get("k"), "a", "s:a", ""];
    const legend = derive([{ id: "i", type: "symbol", layout: { "icon-image": icons } }]);
    expect(symbols(legend)).toEqual([
      [{ kind: "icon", image: "s:a", color: "#000000", opacity: 1 }],
    ]);
    const named = { "icon-image": ["concat", "s:", get("k")] };
    expect(symbols(derive([{ id: "i", type: "symbol", layout: named }]))).toEqual([
      [{ kind: "unknown" }],
    ]);
    expect(summary(derive([{ id: "h", type: "heatmap" }]))).toEqual([[null, "Low-High"]]);
  });

  it("names a heat map among a style's drawings, and lists raised shapes as areas (D-234)", () => {
    const named = (name: string) => ({ metadata: { "karta:drawing": name } });
    const heat = { id: "heat", type: "heatmap", ...named("Heat") };
    expect(summary(derive([heat]))).toEqual([[null, "Low-High"]]);
    const legend = derive([heat, { ...circle("red"), ...named("Circles") }]);
    expect(summary(legend)?.map(([heading]) => heading)).toEqual([null, "Heat"]);
    const raised = {
      id: "raised",
      type: "fill-extrusion",
      paint: {
        "fill-extrusion-color": ["match", ["to-string", get("k")], "a", "#ff0000", "#999999"],
        "fill-extrusion-height": ["*", ["to-number", get("floors"), 0], 3],
        "fill-extrusion-opacity": 0.9,
      },
    };
    expect(symbols(derive([raised]))).toEqual([
      [{ kind: "fill", color: "#ff0000", opacity: 0.9 }],
      [{ kind: "fill", color: "#999999", opacity: 0.9 }],
    ]);
    // A chart takes its colours from the same rows.
    expect(legendColours(derive([raised])).named.get("a")).toBe("#ff0000");
  });

  it("leaves out hidden layers, unless the map layer is switched off", () => {
    const hidden = circle("red", { layout: { visibility: "none" } });
    expect(derive([hidden])).toBeNull();
    expect(symbols(derive([hidden], { switchedOff: true }))).toHaveLength(1);
    expect(symbols(derive([hidden, { ...circle("blue"), id: "b" }]))?.[0]).toMatchObject([
      { color: "blue" },
    ]);
  });

  it("applies opacity once, with a floor", () => {
    const at = (paint: object, opacity?: number) =>
      symbols(
        derive([{ id: "c", type: "circle", paint }], opacity === undefined ? {} : { opacity }),
      )?.[0]?.[0];
    expect(at({ "circle-opacity": 0.8 }, 0.5)).toMatchObject({ opacity: 0.4 });
    expect(at({ "circle-opacity": ["*", get("o"), 0.5] })).toMatchObject({ opacity: 0.5 });
    expect(at({ "circle-opacity": 0.01 })).toMatchObject({ opacity: 0.2 });
    // Never drawn, so not explained.
    expect(at({ "circle-opacity": 0 })).toBeUndefined();
    expect(at({ "circle-opacity": ["*", get("o"), 0] })).toBeUndefined();
    const curve = (a: number, b: number) => ["interpolate", ["linear"], ["zoom"], 5, a, 10, b];
    expect(at({ "circle-opacity": curve(0, 0) })).toBeUndefined();
    expect(at({ "circle-opacity": curve(0, 1) })).toMatchObject({ opacity: 1 });
    expect(at({ "circle-opacity": ["step", ["zoom"], 0, 8, 0] })).toBeUndefined();
    expect(at({ "circle-opacity": ["step", ["zoom"], 0, 8, 1] })).toMatchObject({ opacity: 1 });
    expect(at({}, 0)).toBeUndefined();
    expect(at({ "circle-opacity": 0, "circle-stroke-width": 2 })).toMatchObject({
      kind: "circle",
      color: null,
      outline: { width: 2 },
    });
    const line = (id: string, paint: object) => ({ id, type: "line", paint });
    expect(
      summary(derive([line("off", { "line-opacity": 0 }), line("on", { "line-color": "red" })])),
    ).toEqual([[null, "single: null"]]);
  });

  it("follows the style's settings", () => {
    const byKind = circle(["match", get("k"), 1, "red", "blue"]);
    const settings = { title: "Road", labels: { "value:1": "Primary", other: "Rest" } };
    const legend = derive([byKind], { settings });
    expect(summary(legend)).toEqual([["Road", "value:1: Primary", "other: Rest"]]);
    const [block] = legend?.blocks ?? [];
    expect(block?.kind === "rows" && block.rows[0]?.defaultLabel).toBe("1");
    expect(derive([byKind], { settings: { hidden: true } })).toBeNull();
    const single = derive([circle("red")], { settings: { title: "Tree" } });
    expect(summary(single)).toEqual([[null, "single: Tree"]]);
    expect(single && inlineSymbols(single)).toBeNull();
  });

  it("caps the rows and never throws", () => {
    const pairs = Array.from({ length: 1000 }, (_, i) => [i, "red"]).flat();
    const legend = derive([circle(["match", get("k"), ...pairs, "blue"])]);
    expect(symbols(legend)).toHaveLength(200);
    expect(legend?.more).toBe(801);
    // More shapes of one feature than a row has room for.
    const many = Array.from({ length: 30 }, (_, i) => ({
      ...circle(`#0000${i + 10}`),
      id: `${i}`,
    }));
    expect(symbols(derive(many))?.[0]).toHaveLength(4);
    let deep: unknown = "red";
    for (let i = 0; i < 100_000; i += 1) deep = ["to-color", deep];
    const odd = [
      null,
      1,
      "x",
      [],
      {},
      [[]],
      ["match"],
      ["step", null],
      ["case", [], 1],
      ["get"],
      deep,
    ];
    for (const value of odd) {
      expect(() =>
        derive([circle(value), { id: "a", type: "line", filter: value, paint: value }]),
      ).not.toThrow();
      expect(() => derive([value])).not.toThrow();
      expect(() =>
        derive([{ id: "s", type: "symbol", layout: { "icon-image": value }, minzoom: value }]),
      ).not.toThrow();
    }
    expect(derive([])).toBeNull();
  });
});

describe("what the map really draws", () => {
  const ramp = (type: unknown[], ...stops: unknown[]) =>
    circle([type[0], type[1], get("v"), ...stops]);
  const bar = (legend: Legend | null) => {
    const [block] = legend?.blocks ?? [];
    if (block?.kind !== "gradient") throw new Error("not a gradient");
    return block.gradient;
  };
  const near = (legend: Legend | null, at: number) =>
    bar(legend).stops.reduce((a, b) => (Math.abs(b.at - at) < Math.abs(a.at - at) ? b : a));

  it("spaces the colours evenly where the values are very uneven, and says them", () => {
    const skewed = [-10, "red", 1, "lime", 3, "blue", 6, "aqua", 1000, "black"];
    const { stops, marks } = bar(derive([ramp(["interpolate", ["linear"]], ...skewed)]));
    expect(stops.map((stop) => stop.at)).toEqual([0, 0.25, 0.5, 0.75, 1]);
    expect(marks?.map((mark) => mark.text)).toEqual(["-10", "1", "3", "6", "1000"]);
    expect(marks?.map((mark) => mark.at)).toEqual(stops.map((stop) => stop.at));
    // True to the values where those can be seen.
    const even = bar(
      derive([ramp(["interpolate", ["linear"]], 0, "red", 20, "lime", 100, "blue")]),
    );
    expect(even).not.toHaveProperty("marks");
    expect(even.stops[1]?.at).toBe(0.2);
    // A bent ramp has more stops than values: each stands between its own two.
    const bent = bar(
      derive([
        ramp(["interpolate", ["exponential", 2]], 0, "red", 1, "lime", 2, "blue", 90, "cyan"),
      ]),
    );
    expect(bent.marks).toHaveLength(4);
    const at = bent.stops.map((stop) => stop.at);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(at.at(-1)).toBe(1);
    // A picture's bar stays as it was.
    const picture = ["interpolate", ["linear"], ["elevation"], 0, "red", 1, "lime", 900, "blue"];
    expect(bar(derive([relief(picture)]))).not.toHaveProperty("marks");
  });

  it("takes a relief edge for a class only when no value lies inside it", () => {
    const flat = relief([
      "interpolate",
      ["linear"],
      ["elevation"],
      ...[0, "#ff0000", 60, "#ff0000", 100, "#0000ff"],
    ]);
    for (const valueStep of [undefined, 0.1, 1]) {
      expect(summary(derive([flat], { valueStep }))).toEqual([[null, "0-100"]]);
    }
    const narrow = ["interpolate", ["linear"], ["elevation"], 0, "red", 9, "red", 10, "blue"];
    expect(summary(derive([relief(narrow)]))).toEqual([[null, "0-10"]]);
    expect(summary(derive([relief(narrow)], { valueStep: 1 }))).toEqual([
      [null, "class:: Less than 10", "class:10: 10 or more"],
    ]);
    // One value apart, each its own colour: a ramp, not classes.
    const each = ["interpolate", ["linear"], ["elevation"], 1, "red", 2, "lime", 3, "blue"];
    expect(summary(derive([relief(each)], { valueStep: 1 }))).toEqual([[null, "1-3"]]);
  });

  it("reads classes that start above the band's minimum, with nodata (D-104)", () => {
    const stops = [
      { value: 20, color: "#FF0000" },
      { value: 50, color: "#00ff00" },
    ];
    const context = { min: 0, max: 100, encoding: { offset: -1, scale: 0.1 } as never };
    const model = { mode: "classes" as const, stops, nodataTransparent: true };
    expect(summary(derive([relief(reliefExpression(model, context))], { valueStep: 0.1 }))).toEqual(
      [[null, "class:: Less than 50", "class:50: 50 or more"]],
    );
  });

  it("never colours an icon it cannot read the colour of", () => {
    const icon = (color: unknown) =>
      symbols(
        derive([
          {
            id: "i",
            type: "symbol",
            layout: { "icon-image": ["match", get("k"), "a", "s:a", "s:b"] },
            paint: { "icon-color": color },
          },
        ]),
      )?.[0]?.[0];
    expect(icon(["get", "color"])).toMatchObject({ kind: "icon", image: "s:a", color: null });
    expect(icon(["match", get("other"), "a", "red", "blue"])).toMatchObject({ color: null });
    expect(icon("red")).toMatchObject({ color: "red" });
  });

  // The colours halfway are what MapLibre's own expression gives, within a swatch's width.
  it.each([
    [["interpolate", ["exponential", 4]], "rgba(255,0,0,1)"],
    [["interpolate-hcl", ["linear"]], "rgba(245,0,134,1)"],
    [["interpolate-lab", ["linear"]], "rgba(193,0,136,1)"],
  ])("bends the ramp of %j", (type, halfway) => {
    const legend = derive([ramp(type as unknown[], 0, "#ff0000", 100, "#0000ff")]);
    expect(bar(legend)).toMatchObject({ from: "0", to: "100" });
    expect(near(legend, 0.5).at).toBeCloseTo(0.5, 5);
    expect(near(legend, 0.5).color).toBe(halfway);
    expect(bar(legend).stops.map((stop) => stop.at)).toEqual(
      bar(legend)
        .stops.map((stop) => stop.at)
        .sort((a, b) => a - b),
    );
  });

  it("mixes unequal alphas as the map does, and gives up on what it cannot mix", () => {
    const fade = derive([ramp(["interpolate", ["linear"]], 0, "rgba(0,0,0,0)", 10, "#ff0000")]);
    expect(near(fade, 0.5).color).toBe("rgba(128,0,0,0.5)");
    expect(
      bar(derive([ramp(["interpolate", ["linear"]], 0, "tomato", 10, "red")])).stops,
    ).toHaveLength(2);
    for (const type of [["exponential", 2], ["exponential", "x"], "linear", ["other"]]) {
      expect(symbols(derive([ramp(["interpolate", type], 0, "tomato", 10, "red")]))).toEqual([
        [{ kind: "unknown" }],
      ]);
    }
  });

  it("shows two ramps over the same values, but one for a fill and its outline", () => {
    const over = (...colors: string[]) => [
      "interpolate",
      ["linear"],
      get("v"),
      ...[0, colors[0], 10, colors[1]],
    ];
    const both = [circle(over("red", "blue")), { ...circle(over("white", "black")), id: "b" }];
    expect(derive(both)?.blocks).toHaveLength(2);
    const outlined = [
      { id: "f", type: "fill", paint: { "fill-color": over("red", "blue") } },
      { id: "o", type: "line", paint: { "line-color": over("maroon", "navy") } },
    ];
    expect(bar(derive(outlined)).stops[0]?.color).toBe("red");
    expect(derive(outlined)?.blocks).toHaveLength(1);
  });

  it("stays fast on long texts", () => {
    const start = performance.now();
    const spaces = " ".repeat(60_000);
    const digits = `${"0".repeat(60_000)}1x`;
    const fields: FieldView[] = [{ name: "k", kind: "number", format: { decimals: 1 } }];
    derive([circle(`rgb(${spaces}`), circle(`rgba(0,0,0,${"0".repeat(60_000)}x`)]);
    derive(
      [circle(["match", get("k"), digits, "red", `1${"1".repeat(60_000)}x`, "blue", "grey"])],
      {
        fields,
      },
    );
    expect(performance.now() - start).toBeLessThan(300);
  });
});

describe("legend settings and colours", () => {
  it("reads settings, leaving out what does not fit", () => {
    expect(
      readLegendSettings({ hidden: true, title: "T", labels: { a: "A", b: 1, c: "" } }),
    ).toEqual({
      hidden: true,
      title: "T",
      labels: { a: "A" },
    });
    for (const value of [null, [], "x", {}, { hidden: false, title: "", labels: {} }]) {
      expect(readLegendSettings(value)).toBeNull();
    }
  });

  it("knows a transparent colour", () => {
    for (const color of [
      "transparent",
      "#0000",
      "#ffffff00",
      "rgba(1, 2, 3, 0.0)",
      "rgb(0 0 0 / 0)",
    ]) {
      expect(isTransparent(color)).toBe(true);
    }
    for (const color of ["#000", "#000000", "#0001", "rgb(0,0,0)", "rgba(0,0,0,0.5)", "red"]) {
      expect(isTransparent(color)).toBe(false);
    }
  });
});

describe("the labels of choices (D-180)", () => {
  it("name the values of a category, not the ends of a class", () => {
    const fields: FieldView[] = [
      { name: "n", kind: "number", rules: { choices: [{ value: 1, label: "Low" }] } },
    ];
    const rowsOf = (color: unknown[]) => {
      const block = derive([circle(color)], { fields })?.blocks[0];
      return block?.kind === "rows" ? block.rows.map((row) => row.label) : null;
    };
    expect(rowsOf(["match", get("n"), 1, "red", 2, "blue", "grey"])).toEqual(["Low", "2", "Other"]);
    expect(rowsOf(["step", get("n"), "red", 1, "blue"])?.join()).not.toContain("Low");
  });
});

describe("sizes that follow a number", () => {
  const SIZE = { attribute: "mag", min: 4, max: 9, radius: [3, 16], width: [1, 8] } as const;
  const sized = (family: "point" | "line" | "geometry", rest: Partial<Drawing> = {}) =>
    modelToLayers(
      modelOf({
        ...defaultDrawing(family),
        size: { ...SIZE, radius: [3, 16], width: [1, 8] },
        ...rest,
      }),
      family,
    );
  const radii = (legend: Legend | null) =>
    symbols(legend)?.map(([symbol]) => (symbol?.kind === "circle" ? symbol.radius : null));
  const widths = (legend: Legend | null) =>
    symbols(legend)?.map(([symbol]) => (symbol?.kind === "line" ? symbol.strokes[0]?.width : null));

  it("shows three graded circles with their values, in the style's colour", () => {
    const legend = derive(sized("point"));
    expect(summary(legend)).toEqual([
      ["mag", "size:4: 4 or less", "size:6.5: 6.5", "size:9: 9 or more"],
    ]);
    const [small, middle, large] = radii(legend) as number[];
    // Drawn to fit a swatch, in proportion: 3, 12.2 and 16 px on the map.
    expect(large).toBeCloseTo(6.5);
    expect(middle).toBeCloseTo((3 + 13 * Math.sqrt(0.5)) * (6.5 / 16));
    expect(small).toBe(2);
    expect(symbols(legend)?.[0]?.[0]).toMatchObject({
      kind: "circle",
      color: "#2563eb",
      opacity: 0.85,
      outline: { color: "#ffffff", width: 1 },
    });
    // The title is not a lone swatch any more.
    expect(inlineSymbols(legend as Legend)).toBeNull();
  });

  it("shows three graded lines", () => {
    const legend = derive(sized("line"));
    expect(summary(legend)).toEqual([
      ["mag", "size:4: 4 or less", "size:6.5: 6.5", "size:9: 9 or more"],
    ]);
    expect(widths(legend)).toEqual([1, 4.5, 8]);
    expect(symbols(legend)?.[2]?.[0]).toMatchObject({ strokes: [{ color: "#2563eb" }] });
  });

  it("names the field by its label and formats the values", () => {
    const fields: FieldView[] = [{ name: "mag", label: "Magnitude" } as FieldView];
    expect(summary(derive(sized("point"), { fields }))?.[0]?.[0]).toBe("Magnitude");
  });

  it("reads the size at the highest zoom of a zoom curve", () => {
    const legend = derive(sized("line", { zoom: { from: 6, to: 14, factor: 2 } }));
    expect(summary(legend)).toEqual([
      ["mag", "size:4: 4 or less", "size:6.5: 6.5", "size:9: 9 or more"],
    ]);
    // 2, 9 and 16 px, drawn to fit.
    expect(widths(legend)).toEqual([(2 * 9) / 16, (9 * 9) / 16, 9]);
  });

  it("keeps the colour rows and adds grey size rows when the colour varies too", () => {
    const legend = derive(
      sized("point", {
        kind: "graduated",
        graduated: {
          attribute: "depth",
          method: "quantile",
          classes: 2,
          ramp: "blues",
          breaks: [70],
          colors: ["#111111", "#222222"],
          noDataColor: "#cccccc",
        },
      }),
    );
    expect(summary(legend)).toEqual([
      ["depth", "class:: Less than 70", "class:70: 70 or more", "nodata: No data"],
      ["mag", "size:4: 4 or less", "size:6.5: 6.5", "size:9: 9 or more"],
    ]);
    expect(symbols(legend)?.[3]?.[0]).toMatchObject({ kind: "circle", color: "#6b7280" });
  });

  it("tells colour from size when both follow the same field", () => {
    const graduated = {
      attribute: "mag",
      method: "quantile" as const,
      classes: 2,
      ramp: "blues" as const,
      breaks: [6],
      colors: ["#111111", "#222222"],
      noDataColor: "#cccccc",
    };
    const layers = sized("point", { kind: "graduated", graduated });
    const fields: FieldView[] = [{ name: "mag", label: "Magnitude" } as FieldView];
    expect(derive(layers, { fields })?.blocks.map((block) => block.heading)).toEqual([
      "Magnitude, by colour",
      "Magnitude, by size",
    ]);
    // A size block shared by a line and a circle renames the colours once.
    const both = sized("geometry", { kind: "graduated", graduated });
    expect(derive(both)?.blocks.map((block) => block.heading)).toEqual([
      "mag, by colour",
      "mag, by size",
    ]);
  });

  it("shares the rows between the circles and the lines of a mixed layer", () => {
    const legend = derive(sized("geometry"));
    const [areas, sizes] = legend?.blocks ?? [];
    // The polygons have one look; what is graded is in the size rows only.
    expect(areas).toMatchObject({ kind: "rows", heading: null });
    expect(areas?.kind === "rows" && areas.rows[0]?.symbols.map((symbol) => symbol.kind)).toEqual([
      "fill",
    ]);
    expect(
      sizes?.kind === "rows" && sizes.rows.map((row) => row.symbols.map((s) => s.kind)),
    ).toEqual([
      ["line", "circle"],
      ["line", "circle"],
      ["line", "circle"],
    ]);
  });

  it("reads a hand-written curve over an attribute by its stops", () => {
    const width = ["interpolate", ["linear"], ["get", "lanes"], 1, 1, 2, 3, 4, 6, 8, 12];
    const legend = derive([{ id: "roads", type: "line", paint: { "line-width": width } }]);
    expect(summary(legend)).toEqual([
      ["lanes", "size:1: 1 or less", "size:2: 2", "size:4: 4", "size:8: 8 or more"],
    ]);
  });

  it("shows no size rows for one size, a size by zoom alone, or a rule it does not read", () => {
    for (const radius of [
      7,
      ["interpolate", ["linear"], ["zoom"], 4, 2, 12, 9],
      ["interpolate", ["exponential", 2], ["get", "mag"], 4, 2, 9, 20],
      ["*", 2, ["get", "mag"]],
      ["interpolate", ["linear"], ["get", "mag"], 4, "big", 9, 20],
    ]) {
      const legend = derive([
        circle("#ff0000", { paint: { "circle-color": "#ff0000", "circle-radius": radius } }),
      ]);
      expect(summary(legend)).toEqual([[null, "single: null"]]);
    }
  });
});
