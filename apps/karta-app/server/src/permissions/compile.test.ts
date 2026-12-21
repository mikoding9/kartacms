import type { RowRule } from "@karta/job-types/row-rule";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { compileRowRule, RowRuleCompileError, type RuleLayer } from "./compile.js";

const dialect = new PgDialect();
const LAYER: RuleLayer = {
  attributes: [
    { name: "pop", type: "integer" },
    { name: "share", type: "numeric(5,2)" },
    { name: "region", type: "character varying(20)" },
    { name: "open", type: "boolean" },
    { name: "since", type: "date" },
    { name: "seen", type: "timestamp without time zone" },
    { name: "at", type: "timestamp with time zone" },
    { name: "ref", type: "uuid" },
    { name: "tags", type: "text[]" },
    { name: 'a"; drop table x; --', type: "text" },
  ],
  geometryColumn: "geom",
  srid: 3857,
};

const compile = (rule: RowRule, layer: RuleLayer = LAYER) => {
  const { sql, params } = dialect.sqlToQuery(compileRowRule(rule, layer));
  return { sql, params };
};

describe("compileRowRule (D-084)", () => {
  it("compiles each comparison with a bound value and a cast by kind", () => {
    const cases: [RowRule, string, unknown[]][] = [
      [{ attr: "pop", op: "eq", value: 5 }, '(t."pop" = $1::bigint)', [5]],
      [{ attr: "pop", op: "ne", value: 5 }, '(t."pop" <> $1::bigint)', [5]],
      [{ attr: "share", op: "lt", value: 1.5 }, '(t."share" < $1::numeric)', [1.5]],
      [{ attr: "pop", op: "le", value: 5 }, '(t."pop" <= $1::bigint)', [5]],
      [{ attr: "pop", op: "gt", value: 5 }, '(t."pop" > $1::bigint)', [5]],
      [{ attr: "pop", op: "ge", value: 5 }, '(t."pop" >= $1::bigint)', [5]],
      // A fraction against an integer column keeps numeric, so 5 < 5.5 still holds.
      [{ attr: "pop", op: "lt", value: 5.5 }, '(t."pop" < $1::numeric)', [5.5]],
      [{ attr: "region", op: "eq", value: "West" }, '(t."region" = $1::text)', ["West"]],
      [{ attr: "open", op: "eq", value: true }, '(t."open" = $1::boolean)', [true]],
      [{ attr: "since", op: "ge", value: "2024-01-01" }, '(t."since" >= $1::date)', ["2024-01-01"]],
      [
        { attr: "seen", op: "lt", value: "2024-01-01T00:00:00" },
        '(t."seen" < $1::timestamp)',
        ["2024-01-01T00:00:00"],
      ],
      [
        { attr: "at", op: "lt", value: "2024-01-01T00:00:00Z" },
        '(t."at" < $1::timestamptz)',
        ["2024-01-01T00:00:00Z"],
      ],
      [
        { attr: "ref", op: "eq", value: "00000000-0000-4000-8000-000000000000" },
        '(t."ref" = $1::uuid)',
        ["00000000-0000-4000-8000-000000000000"],
      ],
    ];
    for (const [rule, text, params] of cases) {
      expect(compile(rule)).toEqual({ sql: text, params });
    }
  });

  it("binds in and not_in as one array, leaving nulls out of not_in", () => {
    expect(compile({ attr: "region", op: "in", values: ["West", "East"] })).toEqual({
      sql: '(t."region" = any($1::text[]))',
      params: [["West", "East"]],
    });
    expect(compile({ attr: "pop", op: "not_in", values: [1, 2] })).toEqual({
      sql: '(t."pop" is not null and not (t."pop" = any($1::bigint[])))',
      params: [[1, 2]],
    });
    expect(
      compile({ attr: "ref", op: "in", values: ["00000000-0000-4000-8000-000000000000"] }).sql,
    ).toBe('(t."ref" = any($1::uuid[]))');
  });

  it("compiles null checks and contains", () => {
    expect(compile({ attr: "tags", op: "is_null" })).toEqual({
      sql: '(t."tags" is null)',
      params: [],
    });
    expect(compile({ attr: "region", op: "not_null" }).sql).toBe('(t."region" is not null)');
    expect(compile({ attr: "region", op: "contains", value: "we" })).toEqual({
      sql: '(strpos(lower(t."region"), lower($1::text)) > 0)',
      params: ["we"],
    });
  });

  it("combines with all, any and not", () => {
    const rule: RowRule = {
      all: [
        { attr: "pop", op: "gt", value: 10 },
        {
          any: [{ attr: "region", op: "eq", value: "W" }, { not: { attr: "open", op: "is_null" } }],
        },
      ],
    };
    expect(compile(rule)).toEqual({
      sql: '((t."pop" > $1::bigint) and ((t."region" = $2::text) or (not (t."open" is null))))',
      params: [10, "W"],
    });
  });

  it("builds the intersects polygon once, in the layer's SRID", () => {
    const geometry = {
      type: "Polygon" as const,
      coordinates: [
        [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 0],
        ],
      ] as [[[number, number], [number, number], [number, number], [number, number]]],
    };
    expect(compile({ op: "intersects", geometry })).toEqual({
      sql: 'ST_Intersects(t."geom", (select ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON($1::text), 4326), $2::integer)))',
      params: [JSON.stringify(geometry), 3857],
    });
    expect(compile({ op: "intersects", geometry }, { ...LAYER, srid: 4326 })).toEqual({
      sql: 'ST_Intersects(t."geom", (select ST_SetSRID(ST_GeomFromGeoJSON($1::text), 4326)))',
      params: [JSON.stringify(geometry)],
    });
    expect(() =>
      compileRowRule({ op: "intersects", geometry }, { ...LAYER, geometryColumn: null }),
    ).toThrow(RowRuleCompileError);
  });

  it("quotes hostile attribute names and never interpolates values", () => {
    const evil = 'a"; drop table x; --';
    const q = compile({ attr: evil, op: "eq", value: "'; drop table y; --" });
    expect(q.sql).toBe('(t."a""; drop table x; --" = $1::text)');
    expect(q.params).toEqual(["'; drop table y; --"]);
    expect(q.sql).not.toContain("drop table y");
  });

  it("never writes the stored type text into the SQL", () => {
    const layer: RuleLayer = {
      ...LAYER,
      attributes: [{ name: "n", type: "numeric(5,2)); drop table z; --" }],
    };
    // The kind decides a fixed cast; the type text itself never reaches the SQL.
    expect(compile({ attr: "n", op: "eq", value: 1 }, layer).sql).toBe('(t."n" = $1::numeric)');
    const other: RuleLayer = {
      ...LAYER,
      attributes: [{ name: "n", type: "x); drop table z; --" }],
    };
    // An unknown type is "other": no comparison compiles, null checks do.
    expect(() => compileRowRule({ attr: "n", op: "eq", value: 1 }, other)).toThrow(
      RowRuleCompileError,
    );
    expect(compile({ attr: "n", op: "is_null" }, other).sql).toBe('(t."n" is null)');
  });

  it("refuses unknown attributes, operators and kinds", () => {
    expect(() => compileRowRule({ attr: "nope", op: "eq", value: 1 }, LAYER)).toThrow(
      RowRuleCompileError,
    );
    expect(() => compileRowRule({ attr: "tags", op: "eq", value: "x" }, LAYER)).toThrow(
      RowRuleCompileError,
    );
    expect(() => compileRowRule({ attr: "pop", op: "contains", value: "1" }, LAYER)).toThrow(
      RowRuleCompileError,
    );
    expect(() =>
      compileRowRule({ attr: "pop", op: "constructor" } as unknown as RowRule, LAYER),
    ).toThrow(RowRuleCompileError);
  });
});
