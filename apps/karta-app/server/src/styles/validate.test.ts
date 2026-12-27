import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startingStyle } from "../registry/starting-styles.js";
import { invalidStyleMessage, MAX_PROBLEMS, validateLayerStyle } from "./validate.js";

const ctx = {
  slug: "parks",
  sprites: [{ id: "karta-default", url: "https://app.example.test/pub/sprites/default/1/sprite" }],
  glyphs: "https://app.example.test/pub/fonts/{fontstack}/{range}.pbf",
};
const problems = (spec: unknown) => {
  const r = validateLayerStyle(spec, ctx);
  return r.ok ? [] : r.problems;
};

describe("validateLayerStyle (D-062)", () => {
  it("accepts every starting style", () => {
    for (const g of ["Point", "LineString", "Polygon", "Geometry"]) {
      expect(problems(startingStyle(g)), g).toEqual([]);
    }
  });

  it("accepts labels, icons, expressions and editor metadata", () => {
    const spec = {
      layers: [
        {
          id: "fill",
          type: "fill",
          paint: {
            "fill-color": ["match", ["get", "kind"], "park", "#0a0", "#aaa"],
            "fill-opacity": ["interpolate", ["linear"], ["zoom"], 5, 0.2, 12, 0.8],
          },
        },
        {
          id: "label",
          type: "symbol",
          layout: {
            "text-field": ["get", "name"],
            "text-font": ["Noto Sans Regular"],
            "icon-image": "karta-default:bench",
          },
          paint: { "text-halo-color": "#fff", "text-halo-width": 1 },
        },
      ],
      metadata: { "karta:editor": { mode: "categorized", attribute: "kind" } },
    };
    expect(validateLayerStyle(spec, ctx)).toEqual({ ok: true, spec });
  });

  it("accepts raised polygons and a heat map as the form writes them (D-234)", () => {
    const { cases } = JSON.parse(
      readFileSync(
        join(
          import.meta.dirname,
          "../../../../../packages/schemas/rules/fixtures/style_fields.json",
        ),
        "utf8",
      ),
    ) as { cases: { name: string; spec: { layers: { type: string }[] } }[] };
    const spec = cases.find((item) => item.name.startsWith("several drawings"))?.spec;
    const types = new Set(spec?.layers.map((layer) => layer.type));
    expect(types.has("fill-extrusion") && types.has("heatmap")).toBe(true);
    // Its icon is of a set that this map doesn't have.
    expect(problems(spec).filter((problem) => !problem.includes("icon-image"))).toEqual([]);
  });

  it("refuses source and source-layer, extra keys and a missing layers array", () => {
    expect(problems({ layers: [{ id: "a", type: "fill", source: "x" }] })).toContain(
      "layers[0].source: not allowed; Karta adds the layer's own source.",
    );
    expect(problems({ layers: [{ id: "a", type: "fill", "source-layer": "x" }] })).toContain(
      "layers[0].source-layer: not allowed; Karta adds the layer's own source.",
    );
    expect(problems({ layers: [{ id: "a", type: "fill" }], version: 8 })).toEqual([
      'version: not allowed; a layer style has only "layers" and "metadata".',
    ]);
    expect(problems({})).toEqual(["layers: must be an array."]);
    expect(problems({ layers: [] })).toEqual(["layers: a style needs at least one layer."]);
    expect(problems("nope")).toEqual(['The style must be an object: { "layers": [...] }.']);
    expect(problems({ layers: [{ type: "fill" }, 3] })).toEqual([
      "layers[0].id: a non-empty string is required.",
      "layers[1]: must be an object.",
    ]);
  });

  it("reports MapLibre's problems by path, with local ids", () => {
    const list = problems({
      layers: [
        { id: "ok", type: "fill" },
        { id: "bad", type: "fill", paint: { "fill-color": 42 } },
        { id: "ok", type: "line" },
        { id: "what", type: "teapot" },
      ],
    });
    expect(list.some((p) => p.startsWith("layers[1].paint.fill-color: "))).toBe(true);
    expect(list).toContain('layers[2]: duplicate layer id "ok"');
    expect(list.some((p) => p.startsWith("layers[3].type: "))).toBe(true);
    expect(list.join("\n")).not.toContain("karta:parks:");
  });

  it("lists at most 10 problems", () => {
    const layers = Array.from({ length: 30 }, (_, i) => ({
      id: `l${i}`,
      type: "fill",
      paint: { "fill-color": i },
    }));
    expect(problems({ layers })).toHaveLength(MAX_PROBLEMS);
  });

  it("caps the editor settings at 64 KB", () => {
    const spec = {
      layers: [{ id: "a", type: "fill" }],
      metadata: { "karta:editor": { blob: "x".repeat(70_000) } },
    };
    expect(problems(spec)).toEqual(["metadata.karta:editor: larger than 64 KB."]);
    expect(problems({ ...spec, metadata: [] })).toEqual(["metadata: must be an object."]);
  });

  it("formats the 422 message one problem per line", () => {
    expect(invalidStyleMessage(["a: x", "b: y"])).toBe("The style is not valid:\n- a: x\n- b: y");
  });
});
