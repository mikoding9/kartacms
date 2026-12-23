import { describe, expect, it } from "vitest";
import type { LayerStyleSpec } from "../registry/starting-styles.js";
import { legendOf, legendProblems, MAX_LEGEND_LABELS } from "./legend.js";
import { MAX_PROBLEMS, validateLayerStyle } from "./validate.js";

const layers = [{ id: "dot", type: "circle" }];
const at = "metadata.karta:legend";
const keyProblem =
  "not a row key: use value:<value>, other, class:<start>, nodata or layer:<style layer id>.";

describe("legend settings (D-161)", () => {
  it("accepts every form of row key, and keeps the settings as sent", () => {
    const legend = {
      hidden: true,
      title: "Road class",
      labels: {
        "value:1": "Primary road",
        "value:": "Not given",
        "value:two\nlines: and a colon": "Odd",
        other: "Other roads",
        "class:": "Few",
        "class:10": "Some",
        "class:-2.5": "Below zero",
        "class:1e-7": "Tiny",
        "class:1e+21": "Huge",
        nodata: "No data",
        "layer:dot": "Stops",
      },
    };
    const spec = { layers, metadata: { "karta:legend": legend } };
    const ctx = { slug: "parks", sprites: [], glyphs: "https://a.test/{fontstack}/{range}.pbf" };
    expect(validateLayerStyle(spec, ctx)).toEqual({ ok: true, spec });
    expect(legendOf(spec)).toEqual(legend);
    expect(legendProblems({})).toEqual([]);
    expect(legendProblems({ labels: {} })).toEqual([]);
  });

  it("names what is wrong", () => {
    expect(legendProblems(null)).toEqual([`${at}: must be an object.`]);
    expect(legendProblems(["a"])).toEqual([`${at}: must be an object.`]);
    expect(legendProblems({ hidden: false })).toEqual([
      `${at}.hidden: only true is allowed; leave it out to show the legend.`,
    ]);
    const title = `${at}.title: the title must be 1 to 100 characters.`;
    for (const bad of ["", "x".repeat(101), 3, null]) {
      expect(legendProblems({ title: bad })).toEqual([title]);
    }
    expect(legendProblems({ colour: 1, size: 2 })).toEqual([
      `${at}.colour: not allowed.`,
      `${at}.size: not allowed.`,
    ]);
    expect(legendProblems({ labels: ["a"] })).toEqual([
      `${at}.labels: must be an object of labels by row key.`,
    ]);
    for (const bad of ["", "x".repeat(101), 3]) {
      expect(legendProblems({ labels: { "value:a": bad } })).toEqual([
        `${at}.labels.value:a: the label must be 1 to 100 characters.`,
      ]);
    }
  });

  it("refuses other row keys, long ones and too many", () => {
    for (const key of ["single", "Value:1", "class:abc", "class: 1", "layer:", "others"]) {
      expect(legendProblems({ labels: { [key]: "A" } }), key).toEqual([
        `${at}.labels.${key}: ${keyProblem}`,
      ]);
    }
    const key = (length: number) => `value:${"k".repeat(length - 6)}`;
    expect(legendProblems({ labels: { [key(300)]: "A" } })).toEqual([]);
    expect(legendProblems({ labels: { [key(301)]: "A" } })).toEqual([
      `${at}.labels.${key(60)}…: the row key must be 1 to 300 characters.`,
    ]);
    const labels = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`value:${i}`, "A"]));
    expect(legendProblems({ labels: labels(MAX_LEGEND_LABELS) })).toEqual([]);
    expect(legendProblems({ labels: labels(MAX_LEGEND_LABELS + 1) })).toEqual([
      `${at}.labels: at most 200 labels.`,
    ]);
  });

  it("is checked with the rest of the style, at most 10 problems in all", () => {
    const ctx = { slug: "parks", sprites: [], glyphs: "https://a.test/{fontstack}/{range}.pbf" };
    const check = (spec: unknown) => {
      const r = validateLayerStyle(spec, ctx);
      return r.ok ? [] : r.problems;
    };
    expect(
      check({
        layers,
        metadata: { "karta:editor": { blob: "x".repeat(70_000) }, "karta:legend": { title: "" } },
      }),
    ).toEqual([
      "metadata.karta:editor: larger than 64 KB.",
      `${at}.title: the title must be 1 to 100 characters.`,
    ]);
    const labels = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`bad${i}`, "A"]));
    expect(check({ layers, metadata: { "karta:legend": { labels } } })).toHaveLength(MAX_PROBLEMS);
  });

  it("reads as none when a stored style has none, or a shape it does not know", () => {
    const of = (metadata?: Record<string, unknown>) =>
      legendOf({ layers, ...(metadata ? { metadata } : {}) } as LayerStyleSpec);
    expect(of()).toBeNull();
    expect(of({ "karta:editor": {} })).toBeNull();
    expect(of({ "karta:legend": { labels: { bad: "A" } } })).toBeNull();
    expect(of({ "karta:legend": "Roads" })).toBeNull();
  });
});
