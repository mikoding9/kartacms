import type { RowRule } from "@karta/job-types/row-rule";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { ParamError } from "../data/params.js";
import { compileRowRule, RowRuleCompileError, type RuleLayer } from "../permissions/compile.js";
import { compileFilter } from "./compile.js";
import { filterQueryError } from "./errors.js";
import type { FilterNode } from "./types.js";

const dialect = new PgDialect();
const LAYER: RuleLayer = {
  attributes: [
    { name: "pop", type: "integer" },
    { name: "name", type: "text" },
    { name: 'a"; drop table x; --', type: "text" },
  ],
  geometryColumn: "geom",
  srid: 3857,
};
const CRS84 = { srid: 4326, latLon: false };
const LATLON = { srid: 4326, latLon: true };
const compile = (node: FilterNode, layer = LAYER) => {
  const { sql, params } = dialect.sqlToQuery(compileFilter(node, layer));
  return { sql, params };
};
const point = (coordinates: number[], crs = CRS84): FilterNode => ({
  op: "meets",
  geometry: { type: "Point", coordinates },
  crs,
});

describe("compileFilter (D-162)", () => {
  it("compiles the conditions a request adds, inside the row rules' groups", () => {
    expect(
      compile({
        any: [
          { op: "constant", value: true },
          { not: { op: "like", attr: "name", pattern: "a%" } },
          { op: "compare", attr: "name", operator: "lt", value: "m" },
          { op: "compare", attr: "pop", operator: "eq", value: "9007199254740993" },
          { op: "geometry_is_null" },
        ],
      }),
    ).toEqual({
      sql: '(true or (not (t."name"::text like $1::text)) or (t."name" < $2::text) or (t."pop" = $3::bigint) or (t."geom" is null))',
      params: ["a%", "m", "9007199254740993"],
    });
  });

  it("compiles row rules exactly as the row-rule compiler does", () => {
    const rule: RowRule = {
      all: [
        { attr: "pop", op: "in", values: [1, 2] },
        { not: { attr: "name", op: "contains", value: "x" } },
      ],
    };
    expect(compile(rule)).toEqual(
      (({ sql, params }) => ({ sql, params }))(dialect.sqlToQuery(compileRowRule(rule, LAYER))),
    );
  });

  it("quotes names and binds values", () => {
    const evil = 'a"; drop table x; --';
    const q = compile({ op: "like", attr: evil, pattern: "'; drop table x; --" });
    expect(q.sql).toBe('(t."a""; drop table x; --"::text like $1::text)');
    expect(q.params).toEqual(["'; drop table x; --"]);
    expect(() => compile({ op: "like", attr: "nope", pattern: "a" })).toThrow(RowRuleCompileError);
  });

  it("builds a geometry in x, y order, cut at Web Mercator's limit", () => {
    const geojson = (node: FilterNode) => JSON.parse(String(compile(node).params[0]));
    expect(geojson(point([10, 20])).coordinates).toEqual([10, 20]);
    expect(geojson(point([20, 10], LATLON)).coordinates).toEqual([10, 20]);
    expect(geojson(point([10, 90])).coordinates[1]).toBeCloseTo(85.05, 2);
    const { sql } = compile(point([10, 20]));
    expect(sql).toMatch(
      /^\(t\."geom" && \(select ST_Transform\(.*and ST_Intersects\(t\."geom", \(select /,
    );
    expect(compile(point([10, 20]), { ...LAYER, srid: 4326 }).sql).not.toContain("ST_Transform");
  });

  it("densifies long edges for a CRS in which they curve", () => {
    const line: FilterNode = {
      op: "meets",
      geometry: {
        type: "LineString",
        coordinates: [
          [0, 0],
          [32, 0],
        ],
      },
      crs: CRS84,
    };
    // Also between degrees and Web Mercator, where only a rectangle keeps its shape.
    expect(compile(line).sql).toContain("ST_Segmentize");
    const box: FilterNode = { op: "meets_box", box: [0, 0, 32, 10], crs: CRS84 };
    expect(compile(box).sql).not.toContain("ST_Segmentize");
    const utm = compile(line, { ...LAYER, srid: 32632 });
    expect(utm.sql).toContain("ST_Segmentize");
    expect(utm.sql).toContain("postgis_srs");
  });
});

describe("stored row rules gain nothing (D-162)", () => {
  it("refuses every condition only a request may use", () => {
    const nodes: FilterNode[] = [
      { op: "constant", value: true },
      { op: "compare", attr: "name", operator: "lt", value: "m" },
      { op: "like", attr: "name", pattern: "a%" },
      { op: "geometry_is_null" },
      point([1, 2]),
      { op: "meets_box", box: [0, 0, 1, 1], crs: CRS84 },
    ];
    for (const node of nodes) {
      expect(() => compileRowRule(node as RowRule, LAYER)).toThrow(RowRuleCompileError);
      expect(() => compileRowRule({ not: node } as RowRule, LAYER)).toThrow(RowRuleCompileError);
    }
  });
});

describe("filterQueryError", () => {
  const error = (code: string, message: string) =>
    new Error("Failed query", { cause: Object.assign(new Error(message), { code }) });
  it("blames the filter only for PostGIS errors, when it holds a geometry", () => {
    const e = error("XX000", "transform: Point outside of projection domain (2050)");
    expect(filterQueryError(e, { filters: [{ not: point([1, 2]) }] })).toBeInstanceOf(ParamError);
    expect(filterQueryError(e, { filters: [{ op: "geometry_is_null" }] })).toBe(e);
    expect(filterQueryError(e, { filters: [], bbox: {} })).toBeInstanceOf(ParamError);
    const timeout = error("57014", "canceling statement due to statement timeout");
    expect(filterQueryError(timeout, { filters: [point([1, 2])] })).toBe(timeout);
  });
});
