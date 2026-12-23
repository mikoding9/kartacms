/**
 * What the display filter's translation refuses, and how it joins a style
 * layer's own filter (D-175). The answers themselves are compared with SQL in
 * map-filter.integration.test.ts.
 */
import { joinFilters, type MapFilterLayer, mapFilterExpression } from "@karta/job-types/map-filter";
import {
  type FilterSpecification,
  featureFilter,
  type StyleSpecification,
  validateStyleMin,
} from "@maplibre/maplibre-gl-style-spec";
import { describe, expect, it } from "vitest";

const layer: MapFilterLayer = {
  kind: "vector",
  sourceType: "upload",
  primaryKey: "fid",
  attributes: [
    { name: "fid", type: "integer" },
    { name: "big", type: "bigint" },
    { name: "name", type: "text" },
    { name: "code", type: "character(3)" },
    { name: "seen", type: "timestamp with time zone" },
    { name: "n", type: "integer" },
    { name: "price", type: "numeric" },
  ],
};
const refusal = (rule: unknown, over: Partial<MapFilterLayer> = {}) => {
  const result = mapFilterExpression(rule, { ...layer, ...over });
  return result.ok ? "ok" : `${result.error} at ${result.path || "the top"}`;
};
const AREA = {
  op: "intersects",
  geometry: {
    type: "Polygon",
    coordinates: [
      [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 0],
      ],
    ],
  },
};

describe("what a map can't filter by", () => {
  it.each([
    ["an area", { all: [{ attr: "n", op: "is_null" }, AREA] }, "filter_not_supported at all[1]"],
    [
      "a big integer constant",
      { attr: "big", op: "eq", value: 2 ** 52 },
      "filter_not_supported at value",
    ],
    [
      "one in a list",
      { attr: "big", op: "in", values: [1, -(2 ** 60)] },
      "filter_not_supported at values[1]",
    ],
    [
      "a negative feature id",
      { attr: "fid", op: "gt", value: -1 },
      "filter_not_supported at value",
    ],
    ["an empty feature id", { attr: "fid", op: "is_null" }, "filter_not_supported at the top"],
    [
      "a Greek sigma",
      { attr: "name", op: "contains", value: "ΟΔΟΣ" },
      "filter_not_supported at value",
    ],
    [
      "a letter that becomes two",
      { attr: "name", op: "contains", value: "İzmir" },
      "filter_not_supported at value",
    ],
    [
      "a space at the end of padded text",
      { attr: "code", op: "contains", value: "a " },
      "filter_not_supported at value",
    ],
    [
      "a time outside four-digit years",
      { attr: "seen", op: "lt", value: "9999-12-31T23:00:00-05:00" },
      "filter_not_supported at value",
    ],
    [
      "an unknown attribute",
      { any: [{ attr: "gone", op: "is_null" }] },
      "invalid_filter at any[0].attr",
    ],
    ["something else", "n > 1", "invalid_filter at the top"],
  ])("%s", (_, rule, expected) => {
    expect(refusal(rule)).toBe(expected);
  });

  it("more than fits in a style, but a full list on a numeric column does", () => {
    const list = (from: number) => ({
      attr: "price",
      op: "in",
      values: Array.from({ length: 200 }, (_, i) => from + i + 0.25),
    });
    expect(refusal(list(1000))).toBe("ok");
    expect(refusal({ any: [list(1000), list(2000), list(3000)] })).toBe(
      "filter_not_supported at the top",
    );
  });

  it("any row of a raster or a remote layer", () => {
    const rule = { attr: "n", op: "eq", value: 1 };
    expect(refusal(rule)).toBe("ok");
    expect(refusal(rule, { kind: "raster" })).toBe("filter_not_supported at the top");
    expect(refusal(rule, { sourceType: "remote" })).toBe("filter_not_supported at the top");
  });
});

describe("joining a style layer's own filter", () => {
  const result = mapFilterExpression({ attr: "n", op: "ge", value: 2 }, layer);
  if (!result.ok) throw new Error(result.reason);
  const { expression } = result;

  const FEATURES = [
    { type: 1, id: 1, properties: { n: 1, kind: "a" } },
    { type: 1, id: 2, properties: { n: 2, kind: "a" } },
    { type: 2, id: 3, properties: { n: 3, kind: "b", rank: 5 } },
    { type: 3, id: 4, properties: { n: 4, rank: "5" } },
    { type: 3, properties: { n: 5, kind: "c", rank: 1, flag: false } },
  ];
  const matching = (filter: unknown) => {
    const compiled = featureFilter(filter as FilterSpecification, "filter");
    return FEATURES.filter((f) =>
      compiled.filter({ zoom: 5 }, f as unknown as Parameters<typeof compiled.filter>[1]),
    );
  };

  it.each([
    // Deprecated syntax: MapLibre would not read it beside an expression.
    ["==", ["==", "kind", "a"]],
    ["a boolean's order", ["<", "flag", true]],
    ["a boolean's order, the other way", [">=", "flag", true]],
    ["!=", ["!=", "kind", "a"]],
    ["<", ["<", "rank", 3]],
    [">= on text", [">=", "rank", "3"]],
    ["in", ["in", "kind", "a", "b"]],
    ["in nothing", ["in", "kind"]],
    ["!in", ["!in", "kind", "a", "b"]],
    ["has", ["has", "rank"]],
    ["!has", ["!has", "rank"]],
    ["$type", ["==", "$type", "Polygon"]],
    ["$type in", ["in", "$type", "Point", "LineString"]],
    ["$id", [">", "$id", 2]],
    ["!has $id", ["!in", "$id", 2, 3]],
    ["none", ["none", ["==", "kind", "a"], ["has", "flag"]]],
    ["all", ["all", ["has", "kind"], ["any", ["==", "flag", false], ["==", "rank", 5]]]],
    ["empty any", ["any"]],
    ["empty all", ["all"]],
    // Expressions.
    ["an expression", ["in", ["geometry-type"], ["literal", ["Point", "Polygon"]]]],
    ["an expression's all", ["all", ["has", "kind"], ["==", ["get", "kind"], "a"]]],
    ["false", false],
    ["true", true],
    ["none at all", undefined],
  ])("keeps what it meant: %s", (_, own) => {
    const joined = joinFilters(own, expression);
    const both = matching(expression).filter((f) => matching(own).includes(f));
    expect(matching(joined)).toEqual(both);
    const style = {
      version: 8,
      sources: { s: { type: "vector", tiles: ["https://t.example/{z}/{x}/{y}"] } },
      layers: [{ id: "l", type: "circle", source: "s", "source-layer": "s", filter: joined }],
    } as unknown as StyleSpecification;
    expect(validateStyleMin(style)).toEqual([]);
  });
});
