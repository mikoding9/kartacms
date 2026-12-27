/** Raised polygons and heat maps (D-234): what they write, and that it is read back. */
import type { MapFilterLayer } from "@karta/job-types/map-filter";
import { createPropertyExpression, validateStyleMin } from "karta-test-style-spec";
import { describe, expect, it } from "vitest";
import type { StyleLayer } from "../api/types.ts";
import { deriveLegend } from "../legend/derive.ts";
import { RAMPS, type RampName } from "./colors.ts";
import { startHeat } from "./heatStart.ts";
import { DEFAULT_HEAT, DEFAULT_RAISED, type HeatSettings, type RaisedSettings } from "./marks.ts";
import {
  type Drawing,
  defaultDrawing,
  defaultLabel,
  type EditorModel,
  type GeometryFamily,
  inferModel,
  MAX_DRAWINGS,
  missingFields,
  modelFields,
  modelOf,
  modelToLayers,
  modelToSpec,
  readModel,
  withoutModel,
} from "./model.ts";
import { previewLayers } from "./preview.ts";
import { circlesOf, circlesZoom, showCircles } from "./showCircles.ts";

const layer: MapFilterLayer = {
  kind: "vector",
  sourceType: "upload",
  primaryKey: "id",
  attributes: [
    { name: "id", type: "integer" },
    { name: "floors", type: "integer" },
    { name: "from", type: "numeric(6,2)" },
  ],
};
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const raised = (change: Partial<RaisedSettings> = {}, more: Partial<Drawing> = {}): Drawing => ({
  ...defaultDrawing("polygon"),
  mark: "raised",
  raised: { ...DEFAULT_RAISED, ...change },
  ...more,
});
const heat = (change: Partial<HeatSettings> = {}, more: Partial<Drawing> = {}): Drawing => ({
  ...defaultDrawing("point"),
  mark: "heat",
  heat: { ...DEFAULT_HEAT, ...change },
  ...more,
});
const paintOf = (drawing: Drawing, family: GeometryFamily) =>
  modelToLayers(modelOf(drawing), family)[0]?.paint as Record<string, unknown>;

const NUMBER = {
  type: "number",
  "property-type": "data-driven",
  expression: { interpolated: true, parameters: ["zoom", "feature"] },
};

/** What a number property gives for a feature's properties. */
function value(expression: unknown, properties: Record<string, unknown>): unknown {
  const made = createPropertyExpression(expression, "layers[0].paint.number", NUMBER);
  expect(made.result).toBe("success");
  return made.value.evaluate({ zoom: 10 }, { properties });
}

const RAISED: Drawing[] = [
  raised(),
  raised({ height: 25.5, opacity: 0.6 }),
  raised({ heightAttribute: "floors", factor: 3 }),
  raised({ heightAttribute: "floors" }),
  raised({ height: 40, base: 12 }),
  raised({ heightAttribute: "floors", factor: 3, base: 2 }),
  raised({ heightAttribute: "floors", factor: 3, baseAttribute: "from", baseFactor: 0.5 }),
  raised({ height: 40, baseAttribute: "from" }),
];
const HEAT: Drawing[] = [
  heat(),
  heat({ radius: 12, strength: 2.5, opacity: 1 }),
  heat({ weightAttribute: "floors", min: 1, max: 40 }),
  heat({ strength: 0.7, grow: { from: 3, to: 11.5 } }),
  ...(Object.keys(RAMPS) as RampName[]).map((ramp) => heat({ ramp, reverse: true })),
  ...(Object.keys(RAMPS) as RampName[]).map((ramp) => heat({ ramp })),
];

describe("raised polygons", () => {
  it("are as high as the field says, times the metres of a unit, and flat without a value", () => {
    const paint = paintOf(raised({ heightAttribute: "floors", factor: 3 }), "polygon");
    const height = (properties: Record<string, unknown>) =>
      value(paint["fill-extrusion-height"], properties);
    expect(height({ floors: 4 })).toBe(12);
    // As a tile holds a numeric column.
    expect(height({ floors: "4.5" })).toBe(13.5);
    for (const none of [{}, { floors: null }, { floors: "tall" }]) expect(height(none)).toBe(0);
    expect(paint).not.toHaveProperty("fill-extrusion-base");
  });

  it("never start above their top, so that a shape without a height lies on the ground", () => {
    const paint = paintOf(raised({ heightAttribute: "floors", factor: 3, base: 5 }), "polygon");
    expect(value(paint["fill-extrusion-base"], { floors: 4 })).toBe(5);
    expect(value(paint["fill-extrusion-base"], {})).toBe(0);
    expect(paintOf(raised({ height: 10, base: 30 }), "polygon")["fill-extrusion-base"]).toBe(10);
  });

  it("have the height that is typed until a field is chosen", () => {
    const paint = paintOf(raised({ heightAttribute: "", height: 7 }), "polygon");
    expect(paint["fill-extrusion-height"]).toBe(7);
  });

  it("take the colours of the drawing, and an opacity of their own", () => {
    const categorized = {
      attribute: "floors",
      categories: [{ value: 1, color: "#ff0000" }],
      otherColor: "#999999",
    };
    const paint = paintOf(raised({}, { kind: "categorized", categorized }), "polygon");
    expect(paint["fill-extrusion-color"]).toEqual(
      paintOf({ ...defaultDrawing("polygon"), kind: "categorized", categorized }, "polygon")[
        "fill-color"
      ],
    );
    expect(paint["fill-extrusion-opacity"]).toBe(1);
  });

  it("have every way of colouring that a flat drawing has, and its legend (D-233)", () => {
    const classes = {
      attribute: "floors",
      method: "own",
      classes: 3,
      ramp: "blues",
      breaks: [2.5, 40],
      // The middle one was changed by hand.
      colors: ["#eff6ff", "#ff00aa", "#1e3a8a"],
      noDataColor: "#d1d5db",
    } as const;
    const graduated = { ...classes, breaks: [...classes.breaks], colors: [...classes.colors] };
    const many = Array.from({ length: 50 }, (_, index) => ({
      value: index,
      color: `#0000${(index + 16).toString(16)}`,
    }));
    const ways: [Partial<Drawing>, number | "gradient"][] = [
      [{ kind: "graduated", graduated }, 4],
      // Uneven values, so that the legend spaces them evenly.
      [{ kind: "graduated", graduated: { ...graduated, smooth: [0, 5, 400] } }, "gradient"],
      [
        {
          kind: "categorized",
          categorized: { attribute: "floors", categories: many, otherColor: "#999999" },
        },
        51,
      ],
    ];
    const legendOf = (drawing: Drawing) =>
      deriveLegend({ layers: modelToLayers(modelOf(drawing), "polygon"), locale: "en" });
    for (const [colours, rows] of ways) {
      const high = raised({ heightAttribute: "floors" }, colours);
      const flat = { ...defaultDrawing("polygon"), ...colours, opacity: 1, strokeWidth: 0 };
      expect(paintOf(high, "polygon")["fill-extrusion-color"]).toEqual(
        paintOf(flat, "polygon")["fill-color"],
      );
      const spec = json(modelToSpec(modelOf(high), "polygon"));
      const sources = { x: { type: "vector", tiles: ["http://localhost/{z}/{x}/{y}"] } };
      const layers = spec.layers.map((one) => ({ ...one, source: "x", "source-layer": "x" }));
      expect(validateStyleMin({ version: 8, sources, layers })).toEqual([]);
      expect(readModel(spec.metadata)).toEqual(modelOf(high));
      const legend = legendOf(high);
      const block = legend?.blocks[0];
      expect(block?.kind === "rows" ? block.rows.length : block?.kind).toBe(rows);
      expect(legend).toEqual(legendOf(flat));
    }
  });
});

describe("a heat map", () => {
  it("has a legend that runs as its ramp does, also turned round", () => {
    const stops = (reverse: boolean) => {
      const layers = modelToLayers(modelOf(heat({ ramp: "viridis", reverse })), "point");
      const block = deriveLegend({ layers, locale: "en" })?.blocks[0];
      return block?.kind === "gradient" ? block.gradient.stops : [];
    };
    const seen = (reverse: boolean) =>
      stops(reverse)
        .map(({ color }) => color)
        // Before them the first one comes up from nothing, as on the map.
        .filter((color) => color.startsWith("#"));
    expect(seen(false)).toEqual(RAMPS.viridis);
    expect(seen(true)).toEqual([...RAMPS.viridis].reverse());
    expect(stops(true).map(({ at }) => at)).toEqual(stops(false).map(({ at }) => at));
  });

  it("counts the least a tenth of the most, and a feature without a value nothing", () => {
    const paint = paintOf(heat({ weightAttribute: "floors", min: 1, max: 11 }), "point");
    const weight = (properties: Record<string, unknown>) =>
      value(paint["heatmap-weight"], properties);
    expect(weight({ floors: 1 })).toBeCloseTo(0.1);
    expect(weight({ floors: 6 })).toBeCloseTo(0.55);
    expect(weight({ floors: "11" })).toBeCloseTo(1);
    expect(weight({ floors: 99 })).toBeCloseTo(1);
    expect(weight({})).toBe(0);
    expect(weight({ floors: null })).toBe(0);
  });

  it("counts all alike until the range has two ends", () => {
    expect(paintOf(heat({ weightAttribute: "floors" }), "point")).not.toHaveProperty(
      "heatmap-weight",
    );
  });

  it("starts at nothing, so that the map shows through", () => {
    const ramp = paintOf(heat(), "point")["heatmap-color"] as unknown[];
    expect(ramp.slice(3, 5)).toEqual([0, "rgba(255, 255, 204, 0)"]);
    expect(ramp.slice(-2)).toEqual([1, "#800026"]);
  });
});

describe("the strength of a heat map", () => {
  const strengthAt = (drawing: Drawing, zoom: number) => {
    const intensity = paintOf(drawing, "point")["heatmap-intensity"];
    if (typeof intensity === "number") return intensity;
    const made = createPropertyExpression(intensity, "layers[0].paint.number", {
      ...NUMBER,
      "property-type": "data-constant",
      expression: { interpolated: true, parameters: ["zoom"] },
    });
    expect(made.result).toBe("success");
    return made.value.evaluate({ zoom }, { properties: {} }) as number;
  };
  const town: [number, number, number, number] = [106.77, -6.25, 106.87, -6.15];

  it("grows four times with each zoom, as points move apart, up to the one that is set", () => {
    const drawing = heat({ strength: 2, grow: { from: 6, to: 10 } });
    for (const [zoom, strength] of [
      [11, 2],
      [10, 2],
      [9, 0.5],
      [8, 0.125],
      [2, 2 / 256],
    ] as const) {
      expect(strengthAt(drawing, zoom)).toBeCloseTo(strength, 2);
    }
    // Two ends that are none.
    expect(strengthAt(heat({ strength: 2, grow: { from: 6, to: 6 } }), 3)).toBe(2);
  });

  it("starts by how many points the layer has, where that is known", () => {
    const start = (features: number | null, extent: typeof town | null = town) =>
      startHeat({ extent, dataSize: features === null ? null : { features, bytes: 0 } }).grow;
    expect(start(null)).toBeNull();
    expect(start(150)).toBeNull();
    expect(start(5000, null)).toBeNull();
    // All of the town is in view at 11.8: the more points, the further in until they are apart.
    expect(start(800)).toEqual({ from: 9, to: 13 });
    expect(start(12800)).toEqual({ from: 11, to: 15 });
    expect(start(1e12)).toEqual({ from: 18, to: 22 });
  });
});

describe("both", () => {
  it("draw only the geometry they are for", () => {
    expect(modelToLayers(modelOf(raised()), "point")).toEqual([]);
    expect(modelToLayers(modelOf(heat()), "polygon")).toEqual([]);
    const mixed = modelToLayers(modelOf(raised(), { ...heat(), id: "d2" }), "geometry");
    expect(mixed.map(({ id, type, filter }) => [id, type, filter])).toEqual([
      ["d2-heat", "heatmap", ["in", ["geometry-type"], ["literal", ["Point", "MultiPoint"]]]],
      [
        "raised",
        "fill-extrusion",
        ["in", ["geometry-type"], ["literal", ["Polygon", "MultiPolygon"]]],
      ],
    ]);
  });

  it("are valid MapLibre, are stored as they are, and are read back from the layers alone", () => {
    for (const [family, drawings] of [
      ["polygon", RAISED],
      ["point", HEAT],
      ["geometry", [...RAISED, ...HEAT]],
    ] as const) {
      for (const one of drawings) {
        const drawing = { ...one, id: "d2", name: "Top", minZoom: 3, maxZoom: 9, legend: false };
        const filter = { attr: "floors", op: "gt", value: 2 } as const;
        const label = defaultLabel("floors", []);
        const under = { ...defaultDrawing(family, "main", "Under") };
        const model = modelOf({ ...drawing, filter, label }, under);
        const spec = json(modelToSpec(model, family, undefined, layer));
        const style = {
          version: 8,
          sources: { "karta:x": { type: "vector", tiles: ["http://localhost/{z}/{x}/{y}"] } },
          glyphs: "http://localhost/{fontstack}/{range}.pbf",
          layers: previewLayers("x", spec.layers),
        };
        expect(validateStyleMin(style).map((error) => error.message)).toEqual([]);
        expect(readModel(spec.metadata)).toEqual(model);

        const read = inferModel(withoutModel(spec), family, layer);
        expect(read?.drawings[0]).toMatchObject({
          id: "d2",
          name: "Top",
          mark: drawing.mark,
          filter,
          minZoom: 3,
          maxZoom: 9,
          legend: false,
          label,
          [drawing.mark]: drawing.mark === "raised" ? drawing.raised : drawing.heat,
        });
        expect(modelToSpec(read as EditorModel, family, undefined, layer).layers).toEqual(
          spec.layers,
        );
      }
    }
  });

  it("are not read where a layer has more than the form writes, or draws other features", () => {
    const [building] = modelToLayers(modelOf(raised()), "polygon");
    const [glow] = modelToLayers(modelOf(heat()), "point");
    const withPaint = (one: StyleLayer | undefined, paint: object) =>
      ({ ...one, paint: { ...(one?.paint as object), ...paint } }) as StyleLayer;
    for (const [family, one] of [
      ["polygon", withPaint(building, { "fill-extrusion-color": "red" })],
      ["polygon", withPaint(building, { "fill-extrusion-height": ["get", "floors"] })],
      ["polygon", withPaint(building, { "fill-extrusion-vertical-gradient": false })],
      ["polygon", withPaint(building, { "fill-extrusion-base": ["min", 3, 99] })],
      ["point", withPaint(glow, { "heatmap-radius": ["get", "floors"] })],
      ["point", withPaint(glow, { "heatmap-weight": ["get", "floors"] })],
      ["point", withPaint(glow, { "heatmap-color": undefined })],
      [
        "point",
        withPaint(glow, {
          "heatmap-intensity": ["interpolate", ["linear"], ["zoom"], 0, 1, 9, 3],
        }),
      ],
      ["point", building],
      ["polygon", glow],
      ["geometry", building],
    ] as [GeometryFamily, StyleLayer][]) {
      expect(inferModel({ layers: [json(one)] }, family)).toBeNull();
    }
    // MapLibre's own values where a property is absent.
    const bare: StyleLayer = { id: "x", type: "fill-extrusion", paint: {} };
    expect(inferModel({ layers: [bare] }, "polygon")?.drawings[0]).toMatchObject({
      mark: "raised",
      color: "#000000",
      raised: { height: 0, base: 0, opacity: 1 },
    });
    const zero = withPaint(building, { "fill-extrusion-base": 0 });
    expect(inferModel({ layers: [zero] }, "polygon")).not.toBeNull();
  });

  it("keep the settings of the ordinary shape, and are kept beside it", () => {
    const shape = { ...raised({ height: 30 }), mark: "shape" as const, strokeWidth: 4 };
    const plain = modelToLayers(modelOf({ ...shape, raised: null }), "polygon");
    expect(modelToLayers(modelOf(shape), "polygon")).toEqual(plain);
    const stored = readModel(json(modelToSpec(modelOf(shape), "polygon")).metadata);
    expect(stored?.drawings[0]).toMatchObject({ strokeWidth: 4, raised: { height: 30 } });
  });

  it("name their fields, for a rename and a removal", () => {
    const building = raised({ heightAttribute: "floors", baseAttribute: "from" });
    expect(modelFields(modelOf(building)).sort()).toEqual(["floors", "from"]);
    const glow = heat({ weightAttribute: "gone", min: 0, max: 1 });
    expect(missingFields(glow, layer.attributes)).toEqual(["gone"]);
    expect(modelFields(modelOf(raised({ heightAttribute: "" })))).toEqual([]);
  });
});

describe("circles where the heat map ends", () => {
  it("adds a drawing of the same features from that zoom on, in a colour of the ramp", () => {
    const filter = { attr: "floors", op: "gt", value: 2 } as const;
    const start = modelOf({ ...heat({ ramp: "blues" }), filter });
    const { model, id } = showCircles(start, "main", "point");
    expect(id).toBe("d2");
    expect(model.drawings).toMatchObject([
      { id: "d2", name: "Circles", mark: "shape", minZoom: 9, filter, color: "#2563eb" },
      { id: "main", name: "Heat map", mark: "heat", maxZoom: 9 },
    ]);
    const [top, under] = model.drawings as [Drawing, Drawing];
    expect(circlesOf(model, under)).toBe(top);
    expect(circlesOf(start, start.drawings[0] as Drawing)).toBeNull();
  });

  it("keeps the zoom and the name that were given", () => {
    const start = modelOf(heat({}, { maxZoom: 12, name: "Finds" }));
    const { model } = showCircles(start, "main", "geometry");
    expect(model.drawings).toMatchObject([
      { name: "Shapes", minZoom: 12 },
      { name: "Finds", maxZoom: 12 },
    ]);
  });

  it("knows the drawing again when one of the two zooms was changed", () => {
    const { model, id } = showCircles(modelOf(heat()), "main", "point");
    const [circles, under] = model.drawings as [Drawing, Drawing];
    for (const maxZoom of [6, 9, 11, null]) {
      expect(circlesOf(model, { ...under, maxZoom })?.id).toBe(id);
    }
    const none = (change: Partial<Drawing>) =>
      circlesOf(modelOf({ ...circles, ...change }, under), under);
    // Other features, from the start, only labels, or gone before the heat map ends.
    expect(none({ filter: { attr: "floors", op: "gt", value: 2 } })).toBeNull();
    expect(none({ minZoom: null })).toBeNull();
    expect(none({ mark: "none" })).toBeNull();
    expect(none({ minZoom: 3, maxZoom: 5 })).toBeNull();
    // Of two, the one that starts nearer to the end.
    const far = { ...circles, id: "d7", minZoom: 14 };
    expect(circlesOf(modelOf(far, circles, under), under)?.id).toBe("d2");
  });

  it("knows where there is no room for it", () => {
    expect(circlesZoom({ minZoom: 11.5 })).toBe(12);
    // A country, a town, one point: as far as it is still seen as heat.
    expect(circlesZoom({}, [95, -11, 141, 6])).toBe(9);
    expect(circlesZoom({}, [106.77, -6.25, 106.87, -6.15])).toBe(14);
    expect(circlesZoom({}, [106.8, -6.2, 106.8, -6.2])).toBe(9);
    expect(circlesZoom({ maxZoom: 7 }, [106.77, -6.25, 106.87, -6.15])).toBe(7);
    expect(circlesZoom({ minZoom: 24 })).toBeNull();
    expect(circlesZoom({ minZoom: 9, maxZoom: 5 })).toBeNull();
    const full = modelOf(
      ...Array.from({ length: MAX_DRAWINGS }, (_, index) => ({ ...heat(), id: `d${index + 2}` })),
    );
    expect(showCircles(full, "d2", "point")).toEqual({ model: full, id: null });
    const shape = modelOf(defaultDrawing("point"));
    expect(showCircles(shape, "main", "point")).toEqual({ model: shape, id: null });
  });
});
