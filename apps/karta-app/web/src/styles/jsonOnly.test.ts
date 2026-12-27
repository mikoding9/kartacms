import type { MapFilterLayer } from "@karta/job-types/map-filter";
import { describe, expect, it } from "vitest";
import type { StyleLayer } from "../api/types.ts";
import { jsonOnlyReasons } from "./jsonOnly.ts";
import { DEFAULT_RAISED } from "./marks.ts";
import {
  type Drawing,
  defaultDrawing,
  defaultLabel,
  type GeometryFamily,
  inferModel,
  modelOf,
  modelToLayers,
} from "./model.ts";

const layer: MapFilterLayer = {
  kind: "vector",
  sourceType: "upload",
  primaryKey: "id",
  attributes: [
    { name: "kind", type: "text" },
    { name: "floors", type: "integer" },
  ],
};

describe("why a style is JSON-only (D-229)", () => {
  const reasons = (layers: StyleLayer[], family: GeometryFamily = "point") => {
    // Only ever asked of a style that the form can't read.
    expect(inferModel({ layers }, family, layer)).toBeNull();
    return jsonOnlyReasons({ layers }, family, layer);
  };
  const written = (change: Partial<Drawing>) =>
    modelToLayers(modelOf({ ...defaultDrawing("point"), ...change }), "point", { layer });
  const circle = (more: object) => ({ id: "a", type: "circle", ...more }) as StyleLayer;

  it("names what the form only keeps in its own settings", () => {
    const only = (what: string) => [
      `This style has ${what}, which the visual editor can't read back from JSON.`,
    ];
    const categorized = {
      attribute: "kind",
      categories: [{ value: "a", color: "#ff0000" }],
      otherColor: "#999999",
    };
    expect(reasons(written({ kind: "categorized", categorized }))).toEqual(
      only("colours by category"),
    );
    const graduated = {
      attribute: "floors",
      method: "quantile",
      classes: 2,
      ramp: "blues",
      breaks: [3],
      colors: ["#ffffff", "#000000"],
      noDataColor: "#999999",
    } as const;
    expect(
      reasons(
        written({
          kind: "graduated",
          graduated: { ...graduated, breaks: [3], colors: ["#ffffff", "#000000"] },
        }),
      ),
    ).toEqual(only("colours by class"));
    const size = {
      attribute: "floors",
      min: 0,
      max: 9,
      radius: [3, 16],
      width: [1, 8],
    } satisfies Drawing["size"];
    expect(reasons(written({ size }))).toEqual(only("sizes from a field"));
    expect(reasons(written({ zoom: { from: 6, to: 14, factor: 3 } }))).toEqual(
      only("sizes that grow with the zoom"),
    );
    expect(reasons(written({ icon: { set: "default", name: "pin", size: 1 } }))).toEqual(
      only("an icon"),
    );
    expect(reasons(written({ size, kind: "categorized", categorized }))[0]).toMatch(
      /sizes from a field and colours by category|colours by category and sizes from a field/,
    );
  });

  it("names a property the form has no setting for, and an expression it doesn't write", () => {
    expect(reasons([circle({ paint: { "circle-blur": 1, "circle-color": "#ff0000" } })])).toEqual([
      "The visual editor has no setting for “circle-blur”.",
    ]);
    expect(reasons([circle({ paint: { "circle-color": ["get", "colour"] } })])).toEqual([
      "The visual editor could not have written the expression in “circle-color”.",
    ]);
  });

  it("names a colour written another way", () => {
    expect(reasons([circle({ paint: { "circle-color": "red" } })])).toEqual([
      "The visual editor reads colours written as #rrggbb only, not “red”.",
    ]);
  });

  it("says what of a raised shape or a heat map it can't read, and nothing of what it can", () => {
    const raised = (paint: object) =>
      [{ id: "a", type: "fill-extrusion", paint }] as unknown as StyleLayer[];
    const ours = modelToLayers(
      modelOf({
        ...defaultDrawing("polygon"),
        mark: "raised",
        raised: { ...DEFAULT_RAISED, heightAttribute: "floors", factor: 3, base: 2 },
        kind: "categorized",
        categorized: {
          attribute: "kind",
          categories: [{ value: "a", color: "#ff0000" }],
          otherColor: "#999999",
        },
      }),
      "polygon",
    );
    // The heights are read back; the colours are not.
    expect(reasons(ours, "polygon")).toHaveLength(1);
    expect(reasons(ours, "polygon")[0]).toMatch(/^This style has colours by category, which/);
    expect(reasons(raised({ "fill-extrusion-height": ["get", "floors"] }), "polygon")).toEqual([
      "The visual editor could not have written the expression in “fill-extrusion-height”.",
    ]);
    expect(reasons(raised({ "fill-extrusion-vertical-gradient": false }), "polygon")).toEqual([
      "The visual editor has no setting for “fill-extrusion-vertical-gradient”.",
    ]);
    const heat = (paint: object) =>
      reasons([{ id: "a", type: "heatmap", paint }] as unknown as StyleLayer[]);
    expect(heat({ "heatmap-radius": 20 })[0]).toMatch(
      /^This style has a heat map in MapLibre's own colours, which/,
    );
    const color = ["interpolate", ["linear"], ["heatmap-density"], 0, "#ffffff", 1, "#000000"];
    expect(heat({ "heatmap-color": color, "heatmap-radius": 20 })).toEqual([
      "The visual editor could not have written the expression in “heatmap-color”.",
    ]);
  });

  it("says so of a filter and a label the form could not have written", () => {
    expect(reasons([circle({ filter: ["==", ["get", "kind"], "a"] })])).toEqual([
      "A filter here is one that the visual editor could not have written.",
    ]);
    const [, label] = written({ label: defaultLabel("kind", ["A"]) });
    expect(
      reasons([
        {
          ...label,
          layout: { ...(label?.layout as object), "text-field": "No. {kind}" },
        } as StyleLayer,
      ]),
    ).toEqual(["A label here is more than the values of one or two fields."]);
  });

  it("blames no filter that the form can read, and says nothing when it does not know", () => {
    const filtered = written({
      filter: { attr: "kind", op: "eq", value: "a" },
      icon: { set: "default", name: "pin", size: 1 },
    });
    expect(reasons(filtered)).toHaveLength(1);
    expect(reasons([circle({ metadata: { mine: 1 } })])).toEqual([]);
  });
});
